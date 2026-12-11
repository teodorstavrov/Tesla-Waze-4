// ─── Road Event Store (module-level) ──────────────────────────────────
// Mirrors evStore pattern: fetch on bbox change, pub/sub, stale-while-revalidate.
// Events have short TTLs (~1-4h) so stale threshold is 60s (much shorter than EV).

import type { RoadEvent, EventType } from './types.js'
import { haversineMeters } from '@/lib/geo'
import { logger } from '@/lib/logger'

const WAZE_DEDUP_M = 100  // skip Waze alert if same-type user event exists within 100 m

const STALE_MS = 30 * 1000  // 30 s — fast enough to show newly added markers

interface EventState {
  events: RoadEvent[]
  status: 'idle' | 'loading' | 'ok' | 'error'
  error: string | null
  fetchedAt: number | null
  bboxKey: string | null
  selectedEvent:   RoadEvent | null
  showVoting:      boolean           // true only when opened by proximity engine
  reportModalOpen: boolean
  /** Pre-set location for the report modal (e.g. station coords). null = use GPS/map center. */
  reportLocation: { lat: number; lng: number } | null
}

let _state: EventState = {
  events:          [],
  status:          'idle',
  error:           null,
  fetchedAt:       null,
  bboxKey:         null,
  selectedEvent:   null,
  showVoting:      false,
  reportModalOpen: false,
  reportLocation:  null,
}

type Listener = () => void
const _listeners = new Set<Listener>()
let _abortController: AbortController | null = null
let _fetchVersion = 0

// Suppress alerts/voting panel for events the user just reported themselves.
// Window = full event TTL so they never get notified about their own marker.
const _selfReportedIds = new Map<string, number>()  // id → expiresAt timestamp

// IDs the user denied this session — kept hidden even if the server still has them
// (permanent admin markers, DENY_THRESHOLD > 1 scenarios) or a periodic refetch returns them.
const _deniedIds = new Set<string>()

function _isSelfReported(id: string): boolean {
  const exp = _selfReportedIds.get(id)
  if (!exp) return false
  if (Date.now() > exp) { _selfReportedIds.delete(id); return false }
  return true
}

function _emit(): void { _listeners.forEach((fn) => fn()) }

function _bboxKey(b: { minLat: number; minLng: number; maxLat: number; maxLng: number }): string {
  const r = (n: number) => Math.round(n * 100) / 100
  return `${r(b.minLat)},${r(b.minLng)},${r(b.maxLat)},${r(b.maxLng)}`
}

export const eventStore = {
  getState(): Readonly<EventState> { return _state },

  subscribe(listener: Listener): () => void {
    _listeners.add(listener)
    return () => { _listeners.delete(listener) }
  },

  selectEvent(event: RoadEvent | null, showVoting = false): void {
    // Don't open the voting panel for events the user just reported themselves
    if (showVoting && event && _isSelfReported(event.id)) return
    if (_state.selectedEvent?.id === event?.id && _state.showVoting === showVoting) return
    _state = { ..._state, selectedEvent: event, showVoting }
    _emit()
  },

  openReportModal(location?: { lat: number; lng: number }): void {
    _state = { ..._state, reportModalOpen: true, selectedEvent: null, reportLocation: location ?? null }
    _emit()
  },

  closeReportModal(): void {
    _state = { ..._state, reportModalOpen: false, reportLocation: null }
    _emit()
  },

  /** True while the 90s self-report suppression window is active for this id */
  isSelfReported(id: string): boolean { return _isSelfReported(id) },

  /** Optimistically add a just-reported event without waiting for re-fetch */
  addEvent(event: RoadEvent): void {
    _state = { ..._state, events: [event, ..._state.events] }
    _emit()
  },

  /** Update event after confirm/deny */
  updateEvent(updated: RoadEvent): void {
    _state = {
      ..._state,
      events: _state.events.map((e) => e.id === updated.id ? updated : e),
      selectedEvent: _state.selectedEvent?.id === updated.id ? updated : _state.selectedEvent,
    }
    _emit()
  },

  /** Remove event after it was auto-deleted by deny votes */
  removeEvent(id: string): void {
    _state = {
      ..._state,
      events: _state.events.filter((e) => e.id !== id),
      selectedEvent: _state.selectedEvent?.id === id ? null : _state.selectedEvent,
    }
    _emit()
  },

  async fetch(bbox: { minLat: number; minLng: number; maxLat: number; maxLng: number }): Promise<void> {
    // Skip fetch when tab/app is hidden — saves backend calls when not actively driving
    if (typeof document !== 'undefined' && document.hidden) return

    const key = _bboxKey(bbox)
    const isStale = _state.fetchedAt == null || Date.now() - _state.fetchedAt >= STALE_MS

    if (_state.bboxKey === key && !isStale && _state.status !== 'error') return

    _abortController?.abort()
    _abortController = new AbortController()
    const version = ++_fetchVersion

    _state = { ..._state, status: 'loading', bboxKey: key, error: null }
    _emit()

    const url = `/api/events?bbox=${bbox.minLat},${bbox.minLng},${bbox.maxLat},${bbox.maxLng}`

    try {
      const res = await fetch(url, { signal: _abortController.signal })
      if (version !== _fetchVersion) return
      if (!res.ok) throw new Error(`HTTP ${res.status}`)

      const data = (await res.json()) as { events: RoadEvent[] }
      if (version !== _fetchVersion) return

      // Preserve live waze: events already in memory — they may have been added
      // by a concurrent fetchWaze() that completed before this fetch, and we
      // must not wipe them. They will be replaced on the next 20 s waze interval.
      const serverEvents = data.events.filter((e) => !_deniedIds.has(e.id))
      const preservedWaze = _state.events.filter(
        (e) => e.id.startsWith('waze:') && !_deniedIds.has(e.id),
      )
      _state = {
        ..._state,
        events: [...serverEvents, ...preservedWaze],
        status: 'ok',
        error: null,
        fetchedAt: Date.now(),
      }

      logger.events.debug('Events loaded', { count: data.events.length })
      _emit()
    } catch (err) {
      if (version !== _fetchVersion) return
      if ((err as Error).name === 'AbortError') return
      _state = { ..._state, status: 'error', error: String(err) }
      _emit()
    }
  },

  async report(type: EventType, lat: number, lng: number): Promise<RoadEvent | null> {
    try {
      const res = await fetch('/api/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, lat, lng }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as { event: RoadEvent; duplicate?: boolean }
      // Mark as self-reported — suppress all alerts until the event itself expires
      const suppressUntil = new Date(data.event.expiresAt).getTime()
      _selfReportedIds.set(data.event.id, suppressUntil)
      // duplicate: server found a nearby same-type event — update it in state if already there, else add
      if (_state.events.some(e => e.id === data.event.id)) {
        eventStore.updateEvent(data.event)
      } else {
        eventStore.addEvent(data.event)
      }
      logger.events.info('Event reported', { type, lat, lng, duplicate: data.duplicate ?? false })
      return data.event
    } catch (err) {
      logger.events.warn('Report failed', { err: String(err) })
      return null
    }
  },

  async confirm(id: string): Promise<void> {
    try {
      const res = await fetch('/api/events/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) return
      const data = (await res.json()) as { event: RoadEvent }
      eventStore.updateEvent(data.event)
    } catch {
      // silent — confirms are best-effort
    }
  },

  /** Replace all Waze-sourced events with a fresh batch from /api/waze.
   *  True user-reported events (source != 'waze-api') are never touched.
   *  Cron-synced events (source == 'waze-api') at the same location as a live
   *  Waze event are replaced by the live one — prevents hiding live markers. */
  mergeWazeEvents(incoming: RoadEvent[]): void {
    const nonWaze = _state.events.filter((e) => !e.id.startsWith('waze:'))
    // Separate true user reports from admin-cron-synced Waze events
    const trueUserEvents = nonWaze.filter((e) => e.source !== 'waze-api')
    const cronWazeEvents = nonWaze.filter((e) => e.source === 'waze-api')

    // Dedup live Waze events only against true user reports, NOT cron-synced
    const fresh = incoming.filter((w) =>
      !_deniedIds.has(w.id) &&
      !trueUserEvents.some(
        (u) => u.type === w.type && haversineMeters([u.lat, u.lng], [w.lat, w.lng]) < WAZE_DEDUP_M
      )
    )

    // Remove cron-synced events that have a live Waze equivalent nearby
    // (live event takes precedence — it's real-time vs. synced hours ago)
    const cleanCron = cronWazeEvents.filter((c) =>
      !fresh.some(
        (w) => w.type === c.type && haversineMeters([w.lat, w.lng], [c.lat, c.lng]) < WAZE_DEDUP_M
      )
    )

    _state = { ..._state, events: [...trueUserEvents, ...cleanCron, ...fresh] }
    _emit()
  },

  async deny(id: string): Promise<void> {
    // Mark as denied — keeps the marker hidden even if a periodic refetch returns it
    // (permanent admin markers, DENY_THRESHOLD > 1) or the server restores it.
    _deniedIds.add(id)
    eventStore.removeEvent(id)

    try {
      await fetch('/api/events/deny', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      // Server response ignored — optimistic remove is permanent for this session.
    } catch {
      // keep the optimistic remove — marker stays gone on network error
    }
  },
}
