// ─── GET /api/waze — live Waze alerts proxy (Serverless Function) ───────
//
// Uses node:https with socket-level timeout instead of fetch() / AbortSignal.
// fetch() + AbortSignal / Promise.race do NOT reliably interrupt TCP-level
// hangs in Vercel's Node.js runtime (undici holds the socket open, setTimeout
// callbacks are deferred → 300s Vercel timeout → HTML error page instead of JSON).
// node:https req.setTimeout() fires at the libuv level, guaranteed within 8s.
//
// IMPORTANT: Must NOT use edge runtime — Vercel edge nodes run on Cloudflare,
// which teslanav.com (or Waze through it) blocks with HTTP 400/403.
// Serverless (Node.js / AWS Lambda) uses a stable non-Cloudflare IP.

import https from 'node:https'

interface WazeAlert {
  uuid:       string
  type:       string
  subtype?:   string
  location:   { x: number; y: number }  // x = lng, y = lat
  pubMillis:  number
  street?:    string
  nThumbsUp?: number
}

type EventType = 'police' | 'accident' | 'hazard' | 'traffic' | 'construction'

function _mapType(type: string): EventType | null {
  switch (type) {
    case 'POLICE':      return 'police'
    case 'ACCIDENT':    return 'accident'
    case 'HAZARD':      return 'hazard'
    case 'JAM':         return null
    case 'ROAD_CLOSED': return 'construction'
    default:            return null
  }
}

function _parseBBox(s: string | null) {
  if (!s) return null
  const p = s.split(',').map(Number)
  if (p.length !== 4 || p.some(isNaN)) return null
  return { minLat: p[0]!, minLng: p[1]!, maxLat: p[2]!, maxLng: p[3]! }
}

// Two-layer timeout — wall-clock setTimeout + socket-level req.setTimeout.
// req.destroy(error) does not reliably trigger 'error' in all Node.js 24 builds;
// explicit reject() in the wall-clock callback guarantees the promise settles.
// done flag prevents double-resolve/reject from concurrent paths.
function _get(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let done = false
    const once = <T>(fn: (v: T) => void) => (v: T) => { if (!done) { done = true; fn(v) } }
    const fail = once(reject)
    const ok   = once(resolve)

    // Layer 1: wall-clock timeout — always fires regardless of socket state
    const wall = setTimeout(() => {
      req.destroy()
      fail(new Error(`timeout ${timeoutMs}ms`))
    }, timeoutMs)

    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
        'Accept':     'application/json',
        'Referer':    'https://teslanav.com/',
        'Origin':     'https://teslanav.com',
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        clearTimeout(wall)
        ok({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
      })
      res.on('error', (e) => { clearTimeout(wall); fail(e) })
    })

    req.on('error', (e) => { clearTimeout(wall); fail(e) })
    // Layer 2: socket idle timeout — additional libuv-level guard
    req.setTimeout(timeoutMs, () => { req.destroy(); fail(new Error(`socket timeout ${timeoutMs}ms`)) })
  })
}

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS })
  }

  const url  = new URL(req.url, 'http://localhost')
  let bbox = _parseBBox(url.searchParams.get('bbox'))
          ?? { minLat: 41.2, minLng: 22.4, maxLat: 44.2, maxLng: 28.6 }

  const MAX_SPAN      = 2.0
  const MIN_HALF_SPAN = 0.025  // ≈ 2.5 km — avoids degenerate near-zero bboxes
  const latSpan = bbox.maxLat - bbox.minLat
  const lngSpan = bbox.maxLng - bbox.minLng
  if (latSpan > MAX_SPAN || lngSpan > MAX_SPAN) {
    const cLat = (bbox.minLat + bbox.maxLat) / 2
    const cLng = (bbox.minLng + bbox.maxLng) / 2
    bbox = { minLat: cLat - 1, maxLat: cLat + 1, minLng: cLng - 1, maxLng: cLng + 1 }
  } else if (latSpan < MIN_HALF_SPAN * 2 || lngSpan < MIN_HALF_SPAN * 2) {
    const cLat = (bbox.minLat + bbox.maxLat) / 2
    const cLng = (bbox.minLng + bbox.maxLng) / 2
    bbox = {
      minLat: cLat - MIN_HALF_SPAN, maxLat: cLat + MIN_HALF_SPAN,
      minLng: cLng - MIN_HALF_SPAN, maxLng: cLng + MIN_HALF_SPAN,
    }
  }

  const proxyUrl =
    `https://teslanav.com/api/waze` +
    `?left=${bbox.minLng}&right=${bbox.maxLng}&bottom=${bbox.minLat}&top=${bbox.maxLat}`

  console.log(`[waze] proxy ${proxyUrl}`)

  try {
    const { status, body } = await _get(proxyUrl, 8_000)

    if (status !== 200) {
      console.error(`[waze] teslanav HTTP ${status}`)
      return new Response(JSON.stringify({ events: [], _status: status }), {
        status: 200,
        headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    const data   = JSON.parse(body) as { alerts?: WazeAlert[] }
    const alerts = data.alerts ?? []
    console.log(`[waze] teslanav alerts=${alerts.length}`)

    const events = []
    for (const a of alerts) {
      const type = _mapType(a.type)
      if (!type) continue
      events.push({
        id:          `waze:${a.uuid}`,
        type,
        lat:         a.location.y,
        lng:         a.location.x,
        description: a.street ? `wazesync:${a.street}` : null,
        reportedAt:  new Date(a.pubMillis).toISOString(),
        expiresAt:   new Date(a.pubMillis + 2 * 60 * 60 * 1000).toISOString(),
        confirms:    a.nThumbsUp ?? 0,
        denies:      0,
        source:      'waze-api',
      })
    }

    return new Response(JSON.stringify({ events }), {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type':  'application/json',
        'Cache-Control': 'public, s-maxage=20, stale-while-revalidate=40',
      },
    })
  } catch (err) {
    console.error(`[waze] error:`, err)
    return new Response(JSON.stringify({ events: [], _error: String(err) }), {
      status: 200,
      headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }
}
