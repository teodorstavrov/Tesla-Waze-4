// ─── Proximity Alert Engine ────────────────────────────────────────────
//
// Runs entirely outside React. Subscribes to gpsStore position updates
// and checks distances to all active road events. When the driver enters
// the alert zone for an event, it fires a beep + Bulgarian voice alert.
//
// COOLDOWN: each event is alerted at most once per 5 minutes so the
// driver isn't spammed if they drive slowly past it.
//
// THRESHOLDS: police 500m, traffic 800m, camera/accident 600m, hazard/construction 300-500m.

import { gpsStore } from '@/features/gps/gpsStore'
import { eventStore } from '@/features/events/eventStore'
import { audioManager } from './audioManager'
import { haversineMeters } from '@/lib/geo'
import { logger } from '@/lib/logger'
import { isTeslaBrowser } from '@/lib/browser'
import { t, getLang } from '@/lib/locale'
import { settingsStore } from '@/features/settings/settingsStore'
import type { EventType } from '@/features/events/types'

// Map lang code → BCP 47 speech synthesis locale
const LANG_TO_TTS: Record<string, string> = {
  bg: 'bg-BG', en: 'en-US', sv: 'sv-SE', fi: 'fi-FI', fr: 'fr-FR',
}
function _ttsLang(): string { return LANG_TO_TTS[getLang()] ?? 'en-US' }

// ── Config ────────────────────────────────────────────────────────

// Max angular difference (degrees) for police alerts to fire.
// ±75° covers a wide forward cone — police beside/behind the user is ignored.
const POLICE_HEADING_TOLERANCE_DEG = 75

/**
 * Calculate bearing (degrees 0–360) from point A to point B.
 * Used to check if an event is in the driver's direction of travel.
 */
function _bearingTo(fromLat: number, fromLng: number, toLat: number, toLng: number): number {
  const toRad = (d: number) => d * Math.PI / 180
  const dLng  = toRad(toLng - fromLng)
  const fLat  = toRad(fromLat)
  const tLat  = toRad(toLat)
  const y = Math.sin(dLng) * Math.cos(tLat)
  const x = Math.cos(fLat) * Math.sin(tLat) - Math.sin(fLat) * Math.cos(tLat) * Math.cos(dLng)
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360
}

/**
 * Returns true if the event bearing is within tolerance degrees of the driver's heading.
 * Always returns true when heading is unknown (< 5 km/h or GPS heading unavailable).
 */
function _isInDirectionOfTravel(
  pos:   { lat: number; lng: number; heading: number | null },
  event: { lat: number; lng: number },
): boolean {
  if (pos.heading == null) return true   // heading unknown — don't suppress
  const bearing = _bearingTo(pos.lat, pos.lng, event.lat, event.lng)
  const diff    = Math.abs(((bearing - pos.heading + 540) % 360) - 180)
  return diff <= POLICE_HEADING_TOLERANCE_DEG
}

const THRESHOLDS_M: Record<EventType, number> = {
  police:        500,
  accident:      600,
  hazard:        300,
  traffic:       800,
  camera:        600,
  mobile_camera: 600,
  construction:  500,
}

// Second (close) threshold — only for police
const POLICE_CLOSE_M = 300

// Alert texts are looked up via t() at alert time — automatically use
// the current language without any re-render or reactivity overhead.
function _alertText(type: EventType): string {
  return t(`alerts.${type}`)
}

// ── Toast store (tiny — only used by AlertToast component) ────────

interface ToastState {
  type:    EventType | null
  eventId: string | null
  text:    string
  distM:   number | null
  visible: boolean
}

let _toast: ToastState = { type: null, eventId: null, text: '', distM: null, visible: false }
let _toastTimer: ReturnType<typeof setTimeout> | null = null
type ToastListener = () => void
const _toastListeners = new Set<ToastListener>()

export const toastStore = {
  getState: (): Readonly<ToastState> => _toast,
  subscribe(fn: ToastListener): () => void {
    _toastListeners.add(fn)
    return () => { _toastListeners.delete(fn) }
  },
  dismiss(): void {
    if (_toastTimer) clearTimeout(_toastTimer)
    _toast = { ..._toast, visible: false }
    _toastListeners.forEach((fn) => fn())
  },
}

function _showToast(type: EventType, eventId: string, text: string, distM: number): void {
  if (_toastTimer) clearTimeout(_toastTimer)
  _toast = { type, eventId, text, distM, visible: true }
  _toastListeners.forEach((fn) => fn())
  // 12s — enough time to read + tap Потвърждавам / Вече го няма
  _toastTimer = setTimeout(() => {
    _toast = { ..._toast, visible: false }
    _toastListeners.forEach((fn) => fn())
  }, 12000)
}

// ── Engine ────────────────────────────────────────────────────────

// eventId → distance at previous scan (for zone-entry detection on ALL types)
const _prevDistances = new Map<string, number>()
// eventId → timestamp of last alert fired (prevents GPS-jitter re-triggers)
const _alertCooldowns = new Map<string, number>()
// eventId → timestamp of last EventPanel open (separate, shorter cooldown)
const _panelCooldowns = new Map<string, number>()

const ALERT_COOLDOWN_MS = 4 * 60 * 1000  // re-alert same event at most once per 4 min
const PANEL_COOLDOWN_MS = 3 * 60 * 1000  // don't re-open panel within 3 min
const PANEL_TRIGGER_M   = 80             // open panel when first entering 80m zone

let _unsub: (() => void) | null = null
let _lastScanAt = 0
// Match GPS frequency (1 Hz) so zone-entry is detected within 1 GPS tick, not 2.
// At 100 km/h, a 2s throttle could miss the threshold crossing by up to 28m.
const SCAN_THROTTLE_MS = 1000

function _onPosition(): void {
  const now = Date.now()
  if (now - _lastScanAt < SCAN_THROTTLE_MS) return
  _lastScanAt = now

  const pos = gpsStore.getPosition()
  if (!pos) return

  const { events } = eventStore.getState()

  for (const event of events) {
    const threshold = THRESHOLDS_M[event.type] ?? 500

    const distM = haversineMeters(
      [pos.lat, pos.lng],
      [event.lat, event.lng],
    )

    const prevDist = _prevDistances.get(event.id) ?? Infinity
    _prevDistances.set(event.id, distM)

    // ── Advance warning toast (zone-entry for ALL types) ─────────────────
    // Fires exactly once when crossing inward. Auto-resets when driver
    // moves back beyond the threshold — no time-based cooldown needed.
    // Skip for events the user just reported themselves (90s window).
    // Police: additionally skip if the marker is NOT in the direction of travel.
    if (prevDist > threshold && distM <= threshold && !eventStore.isSelfReported(event.id)) {
      const lastAlert = _alertCooldowns.get(event.id) ?? 0
      const cooldownOk = now - lastAlert >= ALERT_COOLDOWN_MS
      if (event.type === 'police' && !_isInDirectionOfTravel(pos, event)) {
        // Police marker is behind or beside the driver — suppress alert
      } else if (cooldownOk) {
        _alertCooldowns.set(event.id, now)
        const text = _alertText(event.type)
        logger.audio.info('Proximity alert (zone entry)', { type: event.type, distM: Math.round(distM) })
        audioManager.beep(event.type === 'police' ? 600 : 880, event.type === 'police' ? 200 : 100)
        if (!isTeslaBrowser) setTimeout(() => audioManager.speak(text, _ttsLang()), 200)
        _showToast(event.type, event.id, text, Math.round(distM))
      }
    }

    // ── Police siren at 200m — zone-entry only ────────────────────
    // Fires exactly once when crossing into 200m zone. Resets automatically
    // when driver moves back beyond 200m (prevDist will be > POLICE_CLOSE_M again).
    // Skip for events the user just reported themselves.
    // Skip if police marker is not in direction of travel.
    if (event.type === 'police' && prevDist > POLICE_CLOSE_M && distM <= POLICE_CLOSE_M
        && !eventStore.isSelfReported(event.id) && _isInDirectionOfTravel(pos, event)) {
      const text = t('alerts.policeClose')
      logger.audio.info('Police close warning (zone entry)', { distM: Math.round(distM) })
      if (settingsStore.get().policeAlertSound === 'radar') {
        audioManager.radarBeep()
        // Play a second burst 400 ms later for the close-range alert
        setTimeout(() => audioManager.radarBeep(), 400)
      } else {
        audioManager.policeChime()
      }
      if (!isTeslaBrowser) setTimeout(() => audioManager.speak(text, _ttsLang()), 600)
      _showToast(event.type, event.id, text, Math.round(distM))
    }

    // ── EventPanel — first entry into 80m zone (approaching) ─────
    // "prevDist > PANEL_TRIGGER_M && distM <= PANEL_TRIGGER_M" = just crossed the threshold
    if (prevDist > PANEL_TRIGGER_M && distM <= PANEL_TRIGGER_M) {
      const lastPanel = _panelCooldowns.get(event.id) ?? 0
      if (now - lastPanel >= PANEL_COOLDOWN_MS) {
        _panelCooldowns.set(event.id, now)
        logger.audio.info('EventPanel auto-open (5m zone entry)', { id: event.id, distM: Math.round(distM) })
        eventStore.selectEvent(event, true)
      }
    }
  }

  // ── Prune stale entries from _prevDistances ────────────────────
  // Events can expire/be deleted; without cleanup the Map grows forever.
  if (_prevDistances.size > events.length) {
    const activeIds = new Set(events.map((e) => e.id))
    for (const id of _prevDistances.keys()) {
      if (!activeIds.has(id)) {
        _prevDistances.delete(id)
        _alertCooldowns.delete(id)
        _panelCooldowns.delete(id)
      }
    }
  }
}

export const alertEngine = {
  start(): void {
    if (_unsub) return  // already running
    _unsub = gpsStore.onPosition(_onPosition)
    logger.audio.debug('Alert engine started')
  },

  stop(): void {
    _unsub?.()
    _unsub = null
  },
}
