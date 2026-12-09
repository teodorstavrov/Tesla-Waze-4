// ─── GET /api/waze — live Waze alerts proxy ────────────────────────────
//
// Proxies the unofficial Waze georss endpoint. No Redis — in-memory only.
// 60 s cache per bbox keeps costs at zero even with many concurrent users.
//
// Flow:
//   1. in-memory cache hit (60 s) → serve immediately, 0 Waze calls
//   2. fetch Waze georss → normalize to RoadEvent[] → cache → serve
//   3. Waze unavailable → return stale cache or empty []

import type { VercelRequest, VercelResponse } from '@vercel/node'
import { parseBBox, BULGARIA_BBOX } from './_lib/utils/bbox.js'
import { setCacheHeaders } from './_lib/cache/headers.js'
import type { RoadEvent, EventType } from './_lib/events/types.js'

interface WazeAlert {
  uuid:      string
  type:      string
  subtype?:  string
  location:  { x: number; y: number }  // x = lng, y = lat
  pubMillis: number
  street?:   string
}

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

// Round to 0.1° grid so nearby viewports share the same cache slot
function _cacheKey(bbox: { minLat: number; minLng: number; maxLat: number; maxLng: number }): string {
  const r = (n: number) => Math.round(n * 10) / 10
  return `${r(bbox.minLat)},${r(bbox.minLng)},${r(bbox.maxLat)},${r(bbox.maxLng)}`
}

const _cache = new Map<string, { events: RoadEvent[]; expiresAt: number }>()
const CACHE_TTL_MS = 60_000

const _rl = new Map<string, { count: number; resetAt: number }>()
function _rateLimit(ip: string): boolean {
  const now = Date.now()
  const e = _rl.get(ip)
  if (!e || now > e.resetAt) { _rl.set(ip, { count: 1, resetAt: now + 60_000 }); return true }
  if (e.count >= 60) return false
  e.count++
  return true
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')

  if (req.method === 'OPTIONS') { res.status(204).end(); return }
  if (req.method !== 'GET')    { res.status(405).json({ error: 'Method not allowed' }); return }

  const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ?? 'unknown'
  if (!_rateLimit(ip)) { res.status(429).json({ error: 'Too many requests' }); return }

  const bbox = parseBBox(req.query['bbox'] as string | undefined) ?? BULGARIA_BBOX
  const key  = _cacheKey(bbox)
  const now  = Date.now()

  const cached = _cache.get(key)
  if (cached && cached.expiresAt > now) {
    setCacheHeaders(res, 60, 120)
    res.status(200).json({ events: cached.events })
    return
  }

  // Waze uses env=na for North America, env=row for the rest of the world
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
      console.error(`[waze] HTTP ${wazeRes.status} for bbox ${key}`)
      throw new Error(`Waze HTTP ${wazeRes.status}`)
    }

    const data = await wazeRes.json() as { alerts?: WazeAlert[] }
    const alerts = data.alerts ?? []
    console.log(`[waze] bbox=${key} alerts=${alerts.length}`)

    const events: RoadEvent[] = []
    for (const a of alerts) {
      const type = _mapType(a.type)
      if (!type) continue
      events.push({
        id:          `waze:${a.uuid}`,
        type,
        lat:         a.location.y,
        lng:         a.location.x,
        // wazesync: prefix tells EventPanel to hide this as a description
        description: a.street ? `wazesync:${a.street}` : null,
        reportedAt:  new Date(a.pubMillis).toISOString(),
        expiresAt:   new Date(a.pubMillis + 2 * 60 * 60 * 1000).toISOString(),
        confirms:    0,
        denies:      0,
        source:      'waze-api',
      })
    }

    _cache.set(key, { events, expiresAt: now + CACHE_TTL_MS })
    setCacheHeaders(res, 60, 120)
    res.status(200).json({ events })
  } catch {
    // Stale fallback — keep old Waze data visible if fetch fails
    const stale = _cache.get(key)
    if (stale) {
      setCacheHeaders(res, 30, 60)
      res.status(200).json({ events: stale.events })
      return
    }
    setCacheHeaders(res, 0)
    res.status(200).json({ events: [] })
  }
}
