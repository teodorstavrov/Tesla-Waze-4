// ─── GET /api/waze — live Waze alerts proxy (Serverless Function) ───────
//
// Routes through teslanav.com which proxies Waze from a non-datacenter IP.
// Waze blocks AWS/Cloudflare IPs; teslanav.com does not get blocked.
// Same response format: {alerts:[...]} → normalized RoadEvent[].
//
// IMPORTANT: Must NOT use edge runtime — Vercel edge nodes run on Cloudflare,
// which teslanav.com (or Waze through it) blocks with HTTP 400/403.
// Serverless (Node.js / AWS Lambda) uses a stable non-Cloudflare IP.
//
// Flow:
//   1. CDN cache hit → 0 upstream calls
//   2. fetch teslanav.com/api/waze → normalize → respond
//   3. upstream unavailable → return empty []

interface WazeAlert {
  uuid:        string
  type:        string
  subtype?:    string
  location:    { x: number; y: number }  // x = lng, y = lat
  pubMillis:   number
  street?:     string
  nThumbsUp?:  number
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

  // Clamp to max 2° span — pitched MapLibre views can produce huge bboxes that
  // teslanav.com / Waze rejects with HTTP 400.
  const MAX_SPAN = 2.0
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

  // Single AbortController + shared timeoutPromise covers BOTH:
  //   1. fetch() hanging (server unreachable / no headers)
  //   2. wazeRes.json() hanging (headers received but body stream stalls)
  // AbortSignal.timeout() was insufficient — it fires the signal but undici
  // doesn't always reject the fetch; Promise.race alone doesn't cover body reads.
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { ctrl.abort(); reject(new Error('timeout 8s')) }, 8_000)
  })

  try {
    const wazeRes = await Promise.race([
      fetch(proxyUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Accept':     'application/json',
          'Referer':    'https://teslanav.com/',
          'Origin':     'https://teslanav.com',
        },
        signal: ctrl.signal,
      }),
      timeoutPromise,
    ])

    if (!wazeRes.ok) {
      clearTimeout(timer)
      console.error(`[waze] teslanav HTTP ${wazeRes.status}`)
      return new Response(JSON.stringify({ events: [], _status: wazeRes.status }), {
        status: 200,
        headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    // timeoutPromise is still pending if fetch was fast — reuse it to guard body read
    const data   = await Promise.race([
      wazeRes.json() as Promise<{ alerts?: WazeAlert[] }>,
      timeoutPromise,
    ])
    clearTimeout(timer)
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
    clearTimeout(timer)
    console.error(`[waze] teslanav error:`, err)
    return new Response(JSON.stringify({ events: [], _error: String(err) }), {
      status: 200,
      headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }
}
