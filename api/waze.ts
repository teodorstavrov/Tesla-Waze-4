// ─── GET /api/waze — live Waze alerts proxy (Edge Function) ─────────────
//
// Edge runtime → runs on Vercel's edge network (not AWS), different IPs.
// CDN caches the response for 60s via Cache-Control s-maxage.
//
// Flow:
//   1. CDN cache hit → 0 Waze calls
//   2. fetch Waze georss → normalize → respond
//   3. Waze unavailable → return empty []

export const config = { runtime: 'edge' }

interface WazeAlert {
  uuid:      string
  type:      string
  subtype?:  string
  location:  { x: number; y: number }  // x = lng, y = lat
  pubMillis: number
  street?:   string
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

  const url  = new URL(req.url)
  const bbox = _parseBBox(url.searchParams.get('bbox'))
            ?? { minLat: 41.2, minLng: 22.4, maxLat: 44.2, maxLng: 28.6 }

  const centerLng = (bbox.minLng + bbox.maxLng) / 2
  const env = centerLng >= -170 && centerLng <= -30 ? 'na' : 'row'

  const wazeUrl =
    `https://www.waze.com/live-map/api/georss` +
    `?bottom=${bbox.minLat}&top=${bbox.maxLat}&left=${bbox.minLng}&right=${bbox.maxLng}` +
    `&env=${env}&types=alerts`

  try {
    const wazeRes = await fetch(wazeUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
        'Accept':     'application/json',
        'Referer':    'https://www.waze.com/',
      },
      signal: AbortSignal.timeout(8_000),
    })

    if (!wazeRes.ok) {
      console.error(`[waze] HTTP ${wazeRes.status}`)
      return new Response(JSON.stringify({ events: [], _status: wazeRes.status }), {
        status: 200,
        headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    }

    const data   = await wazeRes.json() as { alerts?: WazeAlert[] }
    const alerts = data.alerts ?? []
    console.log(`[waze] alerts=${alerts.length}`)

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
        confirms:    0,
        denies:      0,
        source:      'waze-api',
      })
    }

    return new Response(JSON.stringify({ events }), {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type':  'application/json',
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120',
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
