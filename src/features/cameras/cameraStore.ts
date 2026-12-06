// ─── Camera Store (module-level, NOT React state) ──────────────────────
//
// Fetches static speed cameras by viewport bbox — NOT full-country at once.
// France has ~11k cameras; full-country fetch overwhelms the Tesla browser.
// Pattern mirrors evStore: fetch by viewport, merge by id, accumulate as user
// pans, stale-while-revalidate 1h per bbox, 24h localStorage per country.
//
// Country switch: immediately serves localStorage cache, then fetches new
// viewport on the next CameraMarkerLayer.fetch() call (triggered by moveend).

import type { SpeedCamera } from './types'
import { countryStore } from '@/lib/countryStore'

const LS_PREFIX      = 'speed-cameras-cache'
const LS_TTL         = 24 * 60 * 60 * 1000  // 24h — cameras rarely change
const STALE_MS       =  1 * 60 * 60 * 1000  // 1h — refetch stale bbox
const LS_MAX_CAMERAS = 4_000                 // cap stored cameras to prevent Tesla browser OOM

// ── localStorage (per-country) ────────────────────────────────────

function _lsKey(country: string): string {
  return `${LS_PREFIX}:${country}`
}

function _save(country: string, cameras: SpeedCamera[]): void {
  const toStore = cameras.length > LS_MAX_CAMERAS ? cameras.slice(0, LS_MAX_CAMERAS) : cameras
  try { localStorage.setItem(_lsKey(country), JSON.stringify({ cameras: toStore, savedAt: Date.now() })) }
  catch { /* quota — non-fatal */ }
}

function _load(country: string): SpeedCamera[] {
  try {
    const raw = localStorage.getItem(_lsKey(country))
    if (!raw) return []
    const { cameras, savedAt } = JSON.parse(raw) as { cameras: SpeedCamera[]; savedAt: number }
    if (!Array.isArray(cameras)) return []
    if (Date.now() - savedAt > LS_TTL) return []
    return cameras
  } catch { return [] }
}

// ── State ─────────────────────────────────────────────────────────

type Listener = () => void
const _listeners = new Set<Listener>()

interface CameraState {
  cameras:   SpeedCamera[]
  status:    'idle' | 'loading' | 'ok' | 'error'
  fetchedAt: number | null
  country:   string
  bboxKey:   string | null
}

let _lastCountry = countryStore.getCode() ?? 'BG'
const _cached    = _load(_lastCountry)

let _state: CameraState = {
  cameras:   _cached,
  status:    _cached.length > 0 ? 'ok' : 'idle',
  fetchedAt: null,
  country:   _lastCountry,
  bboxKey:   null,
}

let _fetchVersion = 0

function _emit(): void { _listeners.forEach((fn) => fn()) }

function _bboxKey(b: { minLat: number; minLng: number; maxLat: number; maxLng: number }): string {
  const r = (n: number) => Math.round(n * 20) / 20  // snap to 0.05° grid
  return `${r(b.minLat)},${r(b.minLng)},${r(b.maxLat)},${r(b.maxLng)}`
}

function _merge(incoming: SpeedCamera[]): SpeedCamera[] {
  if (incoming.length === 0) return _state.cameras
  const map = new Map(_state.cameras.map((c) => [c.id, c]))
  for (const c of incoming) map.set(c.id, c)
  return [...map.values()]
}

function _isStale(): boolean {
  return _state.fetchedAt == null || Date.now() - _state.fetchedAt >= STALE_MS
}

// ── Country switch — reset immediately, serve cache ───────────────

countryStore.subscribe(() => {
  const newCountry = countryStore.getCode()
  if (!newCountry || newCountry === _lastCountry) return
  _lastCountry = newCountry
  const cached = _load(newCountry)
  _state = {
    cameras:   cached,
    status:    cached.length > 0 ? 'ok' : 'idle',
    fetchedAt: null,
    country:   newCountry,
    bboxKey:   null,
  }
  _emit()
  // CameraMarkerLayer.fetch() will be triggered by the map's moveend
})

// ── Fetch ─────────────────────────────────────────────────────────

async function _fetch(bbox: { minLat: number; minLng: number; maxLat: number; maxLng: number }): Promise<void> {
  const country = countryStore.getCode() ?? 'BG'

  // Country changed between fetch calls (edge case)
  if (country !== _lastCountry) {
    _lastCountry = country
    const cached = _load(country)
    _state = {
      cameras:   cached,
      status:    cached.length > 0 ? 'ok' : 'idle',
      fetchedAt: null,
      country,
      bboxKey:   null,
    }
    if (cached.length > 0) _emit()
  }

  const key = _bboxKey(bbox)

  if (_state.bboxKey === key && !_isStale() && _state.status !== 'error') return

  const hadData = _state.cameras.length > 0
  _state = { ..._state, status: 'loading', bboxKey: key }
  if (!hadData) _emit()

  const version = ++_fetchVersion
  const sq  = (n: number) => Math.round(n * 20) / 20
  const url = `/api/cameras?country=${country}&bbox=${sq(bbox.minLat)},${sq(bbox.minLng)},${sq(bbox.maxLat)},${sq(bbox.maxLng)}`

  try {
    const res = await fetch(url)
    if (version !== _fetchVersion) return
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json() as { cameras: SpeedCamera[] }
    if (version !== _fetchVersion) return

    const merged = _merge(data.cameras)
    _state = { ..._state, cameras: merged, status: 'ok', fetchedAt: Date.now(), bboxKey: key }
    _save(country, merged)
    _emit()
  } catch {
    if (version !== _fetchVersion) return
    _state = { ..._state, status: _state.cameras.length > 0 ? 'ok' : 'error' }
    _emit()
  }
}

// ── Public API ────────────────────────────────────────────────────

export const cameraStore = {
  getState(): Readonly<CameraState> { return _state },

  subscribe(fn: Listener): () => void {
    _listeners.add(fn)
    return () => { _listeners.delete(fn) }
  },

  /** Fetch cameras for the given viewport bbox.
   *  Called by CameraMarkerLayer on mount and moveend/zoomend when zoom >= MIN_ZOOM. */
  fetch(bbox: { minLat: number; minLng: number; maxLat: number; maxLng: number }): void {
    void _fetch(bbox)
  },
}
