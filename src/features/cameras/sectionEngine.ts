// ─── Average Speed Section Engine ─────────────────────────────────────
//
// Runs outside React — subscribes directly to gpsStore.onPosition.
// Per GPS tick:
//   1. Pre-filter sections to those within 10km (cheap bbox check first).
//   2. For each candidate: check if within ENTRY_M of start or EXIT_M of end.
//   3. On zone entry: record timestamp, start accumulating GPS distance.
//   4. On zone exit: compute final avg speed, fire exit toast.
//   5. During section: update avgKmh and fire warning if exceeded.
//
// State is exposed via sectionStore (pub/sub, no React).
// React components subscribe with useSyncExternalStore.

import { gpsStore } from '@/features/gps/gpsStore'
import { haversineMeters, bearingDeg } from '@/lib/geo'
import { isTeslaBrowser } from '@/lib/browser'
import { audioManager } from '@/features/audio/audioManager'
import { getSectionsForCountry } from './sections'
import { countryStore } from '@/lib/countryStore'
import type { SpeedSection, SectionSession, SectionExit } from './sectionTypes'
import type { GpsPosition } from '@/features/gps/types'

// ── Constants ─────────────────────────────────────────────────────────

const ENTRY_M         = 350   // enter section when within 350m of start camera
const EXIT_M          = 200   // exit section when within 200m of end camera
const PREWARN_M       = 2000  // show approach warning when 2km from start
const NEARBY_KM       = 10    // only process sections within 10km (pre-filter)
const WARN_COOLDOWN_S = 30    // re-warn at most every 30s if still over limit
const MIN_SPEED_KMH   = 5     // ignore GPS noise below 5 km/h
// Curved motorways regularly deviate 100-200m from the straight camera-to-camera
// line. The original 50m was causing frequent false abandons on bends.
const DEVIATION_M     = 150   // abandon if car deviates >150m from section centerline
const DEVIATION_MIN_ENTRY_M = 300 // only check deviation once 300m inside (avoids on-ramp false positives)
// Max allowed lateral (cross-track) offset from the section axis at entry.
// Prevents triggering on parallel city roads near a section camera.
// Motorways have ~12m lanes; 150m = ~6 lanes — enough for highway shoulders
// and slight GPS offset, but excludes a parallel boulevard 200m+ away.
const ENTRY_CROSS_TRACK_M = 150

// ── Geometry helpers ──────────────────────────────────────────────────

// Cross-track distance (metres): perpendicular distance from point to the
// INFINITE LINE through segStart → segEnd (not clamped to the segment).
// Used at entry to ensure the car is physically on the highway corridor,
// not on a parallel city road whose cameras happen to be nearby.
function _crossTrackM(
  point:    [number, number],
  segStart: [number, number],
  segEnd:   [number, number],
): number {
  const toRad  = (d: number) => d * Math.PI / 180
  const R      = 6_371_000
  const cosLat = Math.cos(toRad(segStart[0]))
  const dx = (segEnd[1]  - segStart[1]) * cosLat * R * toRad(1)
  const dy = (segEnd[0]  - segStart[0])             * R * toRad(1)
  const px = (point[1]   - segStart[1]) * cosLat * R * toRad(1)
  const py = (point[0]   - segStart[0])             * R * toRad(1)
  const len = Math.sqrt(dx * dx + dy * dy)
  if (len === 0) return Math.sqrt(px * px + py * py)
  return Math.abs(dx * py - dy * px) / len
}

// Perpendicular distance (meters) from [lat, lng] point to the straight-line
// segment between segStart and segEnd. Projects to a local Cartesian plane —
// accurate enough for road segments up to ~100 km.
function _pointToSegmentDistanceM(
  point:    [number, number],
  segStart: [number, number],
  segEnd:   [number, number],
): number {
  const toRad = (d: number) => d * Math.PI / 180
  const R = 6_371_000   // Earth radius in metres
  const cosLat = Math.cos(toRad(segStart[0]))

  // Project to local XY (metres) relative to segStart
  const ax = 0
  const ay = 0
  const bx = (segEnd[1]   - segStart[1]) * cosLat * R * toRad(1)
  const by = (segEnd[0]   - segStart[0])             * R * toRad(1)
  const px = (point[1]    - segStart[1]) * cosLat * R * toRad(1)
  const py = (point[0]    - segStart[0])             * R * toRad(1)

  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.sqrt(px * px + py * py)

  const t  = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq))
  const cx = ax + t * dx
  const cy = ay + t * dy
  return Math.sqrt((px - cx) ** 2 + (py - cy) ** 2)
}

// ── State ─────────────────────────────────────────────────────────────

export interface SectionState {
  session:  SectionSession | null   // active section, or null if none
  lastExit: SectionExit | null      // most recent exit — auto-clears after AUTO_CLOSE_MS
  preWarn: {                        // approaching a section (within PREWARN_M)
    section: SpeedSection
    distM:   number
  } | null
  history:  SectionExit[]           // all completed sections this session (never auto-cleared)
}

let _state: SectionState = { session: null, lastExit: null, preWarn: null, history: [] }

type Listener = () => void
const _listeners = new Set<Listener>()

function _emit(): void {
  _listeners.forEach((fn) => fn())
}

// ── Auto-close timer for exit summary panel ────────────────────────────
const AUTO_CLOSE_MS = 3 * 60 * 1000   // 3 min — then panel disappears automatically

let _autoCloseTimer: ReturnType<typeof setTimeout> | null = null

function _clearAutoClose(): void {
  if (_autoCloseTimer) { clearTimeout(_autoCloseTimer); _autoCloseTimer = null }
}

function _scheduleAutoClose(): void {
  _clearAutoClose()
  _autoCloseTimer = setTimeout(() => {
    _autoCloseTimer = null
    _state = { ..._state, lastExit: null }
    _emit()
  }, AUTO_CLOSE_MS)
}

export const sectionStore = {
  getState: (): Readonly<SectionState> => _state,
  subscribe(fn: Listener): () => void {
    _listeners.add(fn)
    return () => { _listeners.delete(fn) }
  },
  /** Manually dismiss the active session panel (X button during traversal). */
  dismissSession(): void {
    _emaAvg = null
    _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
    _state = { ..._state, session: null }
    _emit()
  },
  /** Manually dismiss the exit summary card (X button). */
  clearLastExit(): void {
    _clearAutoClose()
    _state = { ..._state, lastExit: null }
    _emit()
  },
  clearHistory(): void {
    _clearAutoClose()
    _state = { ..._state, history: [], lastExit: null }
    _emit()
  },
}

// ── Prev position (for GPS distance accumulation) ─────────────────────

let _prevPos: GpsPosition | null = null
let _lastWarnAt = 0
// sectionId → true once pre-warn fired; reset when driver exits PREWARN_M zone
const _preWarnedIds = new Set<string>()

// ── Jitter-reduction helpers ───────────────────────────────────────────
// Track last emitted values so we skip pointless re-renders
let _lastEmittedAvg      = -1
let _lastEmittedDistBkt  = -1  // Math.floor(distM / 30) — bucket per 30m
let _lastEmittedWarned   = false

// Exponential moving average for avgKmh (α=0.35) — smooths GPS noise
let _emaAvg: number | null = null
const EMA_ALPHA = 0.35

// After exiting a section, block re-entry of the REVERSE direction for this
// many ms. Prevents the opposite-direction section (identical camera
// coordinates) from triggering immediately and wiping out the exit banner.
// A blanket time-block is intentionally NOT used because A1/A2 have
// back-to-back sections sharing one intermediate camera — a global cooldown
// would incorrectly suppress entry into the legitimate next section.
const REVERSE_BLOCK_MS = 120_000   // 2 min — covers any realistic turnaround time
let _lastExitedSection: SpeedSection | null = null
let _lastExitAt = 0

function _isReverseOf(candidate: SpeedSection, exited: SpeedSection): boolean {
  const startMatchesEnd =
    haversineMeters([candidate.startLat, candidate.startLng], [exited.endLat, exited.endLng]) < 500
  const endMatchesStart =
    haversineMeters([candidate.endLat, candidate.endLng], [exited.startLat, exited.startLng]) < 500
  return startMatchesEnd && endMatchesStart
}

// ── Exit sound ────────────────────────────────────────────────────────
// Double-beep: ascending for OK, descending for violation.
function _playExitSound(ok: boolean): void {
  if (ok) {
    audioManager.beep(780, 140)
    setTimeout(() => audioManager.beep(1040, 180), 200)
  } else {
    audioManager.beep(480, 220)
    setTimeout(() => audioManager.beep(320, 300), 270)
  }
}

// ── Shared exit finaliser ─────────────────────────────────────────────
// Called by normal exit, reversed exit, AND the periodic off-section check.
function _doExit(sess: SectionSession, finalAvg: number, now: number): void {
  const exitOk = finalAvg <= sess.section.limitKmh
  _playExitSound(exitOk)
  _emaAvg = null
  _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
  _lastExitedSection = sess.section
  _lastExitAt        = now
  const exitEntry: SectionExit = {
    section:   sess.section,
    avgKmh:    finalAvg,
    limitKmh:  sess.section.limitKmh,
    timestamp: now,
  }
  _state = { session: null, preWarn: null, lastExit: exitEntry, history: [..._state.history, exitEntry] }
  _emit()
  _scheduleAutoClose()
}

// ── Periodic off-section check (every 60 s) ───────────────────────────
// Catches exits the per-tick deviation/length checks miss (parallel roads,
// GPS jumps, early offramp stays close to centreline for several ticks).
function _checkPeriodicExit(): void {
  if (!_state.session) return
  const pos = gpsStore.getPosition()
  if (!pos) return

  const sess = _state.session
  const now  = Date.now()

  // Give GPS at least 10 s to settle before forcing an exit
  if (now - sess.enteredAt < 10_000) return

  const distToStart = haversineMeters([pos.lat, pos.lng], [sess.section.startLat, sess.section.startLng])
  const distToEnd   = haversineMeters([pos.lat, pos.lng], [sess.section.endLat,   sess.section.endLng])
  const deviationM  = _pointToSegmentDistanceM(
    [pos.lat, pos.lng],
    [sess.section.startLat, sess.section.startLng],
    [sess.section.endLat,   sess.section.endLng],
  )

  // Clearly off the section: far sideways from the centreline (and not at end camera)
  const offSide  = deviationM > 200 && distToEnd > EXIT_M
  // Or: total dist from both cameras exceeds section length significantly
  const offRoute = distToStart + distToEnd > sess.section.lengthM * 1.5

  if (offSide || offRoute) {
    const elapsedS = (now - sess.enteredAt) / 1000
    const finalAvg = elapsedS > 0 ? Math.round((sess.distM / elapsedS) * 3.6) : sess.avgKmh
    _doExit(sess, finalAvg, now)
  }
}

// ── Engine ────────────────────────────────────────────────────────────

function _onPosition(pos: GpsPosition): void {
  // Use wall-clock time, not pos.timestamp — GPS timestamps can be in seconds
  // on some WebKit builds (Tesla browser), making elapsedS always ~0.001 and
  // breaking the avgKmh calculation entirely.
  const now = Date.now()

  // ── Active session: update distance + avg speed ──────────────────
  if (_state.session) {
    const sess = _state.session

    // Accumulate GPS distance (metres driven since entry)
    if (_prevPos) {
      const step = haversineMeters(
        [_prevPos.lat, _prevPos.lng],
        [pos.lat, pos.lng],
      )
      // Only add if it looks like actual movement (< 200m per tick avoids teleport)
      if (step > 0 && step < 200) {
        sess.distM += step
      }
    }

    // Rolling avg speed: distance accumulated / elapsed time
    const elapsedS = (now - sess.enteredAt) / 1000
    if (elapsedS > 2 && sess.distM > 0) {
      const rawAvg = (sess.distM / elapsedS) * 3.6
      // EMA smoothing to reduce GPS noise oscillation
      _emaAvg = _emaAvg === null ? rawAvg : _emaAvg + EMA_ALPHA * (rawAvg - _emaAvg)
      sess.avgKmh = Math.round(_emaAvg)
    } else if (sess.avgKmh === 0 && pos.speedKmh !== null && pos.speedKmh > 0) {
      // Fallback for first few seconds: GPS instantaneous speed until
      // distance-based average stabilises (avoids showing 0 on entry)
      _emaAvg = _emaAvg === null ? pos.speedKmh : _emaAvg + EMA_ALPHA * (pos.speedKmh - _emaAvg)
      sess.avgKmh = Math.round(_emaAvg)
    }

    // Over-limit warning (throttled)
    if (
      sess.avgKmh > sess.section.limitKmh &&
      !isTeslaBrowser &&
      now - _lastWarnAt > WARN_COOLDOWN_S * 1000
    ) {
      _lastWarnAt = now
      sess.warned = true
      audioManager.beep(1000, 120)
    }

    // ── Check exit / abandon ─────────────────────────────────────────
    const distToEnd     = haversineMeters([pos.lat, pos.lng], [sess.section.endLat,   sess.section.endLng])
    const distToStart_s = haversineMeters([pos.lat, pos.lng], [sess.section.startLat, sess.section.startLng])

    // ── Deviation check: >50m perpendicular from section centerline ──
    // Only active once the car has moved DEVIATION_MIN_ENTRY_M inside the section
    // (avoids false positives on on-ramps and near the cameras themselves).
    // Does NOT trigger near the end camera (within EXIT_M * 3) so motorway
    // interchanges at the exit don't falsely abort a legitimate traversal.
    if (sess.distM > DEVIATION_MIN_ENTRY_M && distToEnd > EXIT_M * 3) {
      const deviationM = _pointToSegmentDistanceM(
        [pos.lat, pos.lng],
        [sess.section.startLat, sess.section.startLng],
        [sess.section.endLat,   sess.section.endLng],
      )
      if (deviationM > DEVIATION_M) {
        // Car left the section corridor — abandon silently, no summary
        _emaAvg = null
        _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
        _state = { ..._state, session: null }
        _prevPos = pos
        _emit()
        return
      }
    }

    // Abandon: car has left the section corridor without passing either camera
    // (secondary catch-all: turned around, GPS jump, extreme off-road).
    // Silent close — no exit result, no sound.
    if (distToStart_s + distToEnd > sess.section.lengthM * 1.6) {
      _emaAvg = null
      _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
      _state = { ..._state, session: null }
      _prevPos = pos
      _emit()
      return
    }

    // Reversed session: exit fires at the START camera (they entered from the END).
    if (sess.reversed && distToStart_s <= EXIT_M) {
      const elapsedFinalS = (now - sess.enteredAt) / 1000
      const finalAvg = elapsedFinalS > 0
        ? Math.round((sess.distM / elapsedFinalS) * 3.6)
        : sess.avgKmh
      _doExit(sess, finalAvg, now)
      _prevPos = pos
      return
    }

    // Normal exit at END camera (forward or mid-section traversal).
    if (!sess.reversed && distToEnd <= EXIT_M) {
      // Project elapsed time to the moment the car actually crosses the end camera
      // (we're still distToEnd metres away when this fires — without the projection
      // the final avg is under-read by ~2-5 km/h on the last 200m of the section).
      const speedMs2    = Math.max((pos.speedKmh ?? 60) / 3.6, 2)
      const timeToEndMs = Math.round((distToEnd / speedMs2) * 1000)
      const elapsedFinalS = (now + timeToEndMs - sess.enteredAt) / 1000
      // For mid-section entries include the remaining distance in the numerator too
      const distForAvg = sess.offsetM > 0 ? sess.distM + distToEnd : sess.section.lengthM
      const finalAvg = elapsedFinalS > 0
        ? Math.round((distForAvg / elapsedFinalS) * 3.6)
        : sess.avgKmh
      _doExit(sess, finalAvg, now)
      _prevPos = pos
      return
    }

    // Only emit when something visually meaningful changed (reduces re-renders)
    const distBkt = Math.floor(sess.distM / 30)
    if (
      sess.avgKmh !== _lastEmittedAvg ||
      distBkt     !== _lastEmittedDistBkt ||
      sess.warned  !== _lastEmittedWarned
    ) {
      _lastEmittedAvg     = sess.avgKmh
      _lastEmittedDistBkt = distBkt
      _lastEmittedWarned  = sess.warned
      _state = { ..._state }
      _emit()
    }

    _prevPos = pos
    return
  }

  // ── No active session: check for entry or approach ──────────────────

  // Skip if moving too slowly (parked, GPS drift)
  if ((pos.speedKmh ?? 0) < MIN_SPEED_KMH) {
    _prevPos = pos
    return
  }

  // Pre-filter: keep sections whose bounding box (start↔end + NEARBY_KM margin) contains the car.
  // Using the full bbox instead of proximity-to-start ensures mid-section and end-approach
  // detection works for long sections (20-30 km) where the car may be > NEARBY_KM from start.
  const LAT_DEG_PER_KM = 1 / 111
  const LNG_DEG_PER_KM = 1 / (111 * Math.cos((pos.lat * Math.PI) / 180))
  const latMargin = NEARBY_KM * LAT_DEG_PER_KM
  const lngMargin = NEARBY_KM * LNG_DEG_PER_KM

  const SPEED_SECTIONS = getSectionsForCountry(countryStore.getCode() ?? 'BG')
  const nearby = SPEED_SECTIONS.filter(s => {
    const minLat = Math.min(s.startLat, s.endLat) - latMargin
    const maxLat = Math.max(s.startLat, s.endLat) + latMargin
    const minLng = Math.min(s.startLng, s.endLng) - lngMargin
    const maxLng = Math.max(s.startLng, s.endLng) + lngMargin
    return pos.lat >= minLat && pos.lat <= maxLat &&
           pos.lng >= minLng && pos.lng <= maxLng
  })

  let closestPreWarn: { section: SpeedSection; distM: number } | null = null

  for (const section of nearby) {
    const distToStart = haversineMeters(
      [pos.lat, pos.lng],
      [section.startLat, section.startLng],
    )
    const distToEnd = haversineMeters(
      [pos.lat, pos.lng],
      [section.endLat, section.endLng],
    )

    const isReverseBlocked =
      _lastExitedSection !== null &&
      now - _lastExitAt < REVERSE_BLOCK_MS &&
      _isReverseOf(section, _lastExitedSection)

    // Cross-track distance: how far sideways the car is from the section axis.
    // Computed once here and shared by all three entry paths below.
    const crossTrackM = _crossTrackM(
      [pos.lat, pos.lng],
      [section.startLat, section.startLng],
      [section.endLat,   section.endLng],
    )
    const onSectionCorridor = crossTrackM <= ENTRY_CROSS_TRACK_M

    // ── Zone entry at start camera ──────────────────────────────────
    if (distToStart <= ENTRY_M && !isReverseBlocked && onSectionCorridor) {
      _preWarnedIds.delete(section.id)
      _emaAvg = null
      _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
      // Adjust enteredAt so the logical start aligns with the entry camera,
      // not 350m before it. Without this correction the timer starts early and
      // avg speed is under-reported by ~3-8 km/h on short sections (5-6km).
      const speedMs  = Math.max((pos.speedKmh ?? 60) / 3.6, 2)
      const enteredAt = Date.now() + Math.round((distToStart / speedMs) * 1000)
      _state = {
        session: {
          section,
          enteredAt,
          distM:     0,
          offsetM:   0,
          reversed:  false,
          avgKmh:    0,
          warned:    false,
        },
        lastExit: null,
        preWarn:  null,
        history:  _state.history,
      }
      _prevPos = pos
      _emit()
      audioManager.beep(660, 100)
      return
    }

    // ── Mid-section detection ───────────────────────────────────────
    // Car is between cameras: distToStart+distToEnd ≈ section length.
    // Catches: app loaded mid-section, joined via on-ramp, GPS fix
    // acquired after passing the start camera.
    //
    // Heading check guards against bidirectional sections sharing the same
    // coordinates: if the car is mid-section going westward we must not
    // enter the EASTBOUND section whose distToStart + distToEnd also
    // satisfies the proximity test. When GPS heading is unavailable (null)
    // the check is skipped — direction will be corrected on next tick once
    // heading is acquired.
    const sectionBearing = bearingDeg(
      [section.startLat, section.startLng],
      [section.endLat,   section.endLng],
    )
    const headingAligned = pos.heading === null ||
      Math.abs(((sectionBearing - pos.heading + 540) % 360) - 180) < 100

    const isMidSection =
      distToStart > ENTRY_M &&
      distToEnd   > EXIT_M  &&
      distToStart + distToEnd <= section.lengthM * 1.6 &&
      headingAligned &&
      onSectionCorridor &&
      !isReverseBlocked
    if (isMidSection) {
      _preWarnedIds.delete(section.id)
      _emaAvg = null
      _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
      const offsetM = Math.max(0, section.lengthM - distToEnd)
      _state = {
        session: {
          section,
          enteredAt: Date.now(),
          distM:     0,
          offsetM,     // already driven before detection
          reversed:  false,
          avgKmh:    pos.speedKmh ?? 0,
          warned:    false,
        },
        lastExit: null,
        preWarn:  null,
        history:  _state.history,
      }
      _prevPos = pos
      _emit()
      // No beep — we don't know when they entered
      return
    }

    // ── Zone entry from END camera (reverse-direction traversal) ───
    // Fires when approaching from the end side with heading that doesn't
    // align with the forward section direction (already excluded by the
    // mid-section heading check above). Treats the section normally but
    // marks it reversed so exit fires at the START camera instead.
    if (distToEnd <= ENTRY_M && distToEnd > EXIT_M && !isReverseBlocked && onSectionCorridor) {
      const reverseBearing = bearingDeg(
        [section.endLat,   section.endLng],
        [section.startLat, section.startLng],
      )
      const headingOkReverse = pos.heading === null ||
        Math.abs(((reverseBearing - pos.heading + 540) % 360) - 180) < 100
      if (headingOkReverse) {
        _preWarnedIds.delete(section.id)
        _emaAvg = null
        _lastEmittedAvg = -1; _lastEmittedDistBkt = -1; _lastEmittedWarned = false
        _state = {
          session: {
            section,
            enteredAt: Date.now(),
            distM:     0,
            offsetM:   0,
            reversed:  true,
            avgKmh:    pos.speedKmh ?? 0,
            warned:    false,
          },
          lastExit: null,
          preWarn:  null,
          history:  _state.history,
        }
        _prevPos = pos
        _emit()
        audioManager.beep(660, 100)
        return
      }
    }

    // ── Approach warning (2km) ──────────────────────────────────────
    if (distToStart <= PREWARN_M && !isReverseBlocked) {
      if (!_preWarnedIds.has(section.id)) {
        _preWarnedIds.add(section.id)
        audioManager.beep(550, 80)
      }

      // Track closest section for the card (update every tick)
      if (!closestPreWarn || distToStart < closestPreWarn.distM) {
        closestPreWarn = { section, distM: Math.round(distToStart) }
      }
    } else {
      // Driver is beyond PREWARN_M for this section — reset so it warns again next time
      _preWarnedIds.delete(section.id)
    }
  }

  // Remove sections that left the nearby list from the preWarn set
  // (handles the case where driver drives past without entering)
  const nearbyIds = new Set(nearby.map((s) => s.id))
  for (const id of _preWarnedIds) {
    if (!nearbyIds.has(id)) _preWarnedIds.delete(id)
  }

  // Update preWarn state (null if no section in approach range)
  const newPreWarn = closestPreWarn ?? null
  const changed =
    newPreWarn?.section.id !== _state.preWarn?.section.id ||
    Math.abs((newPreWarn?.distM ?? 0) - (_state.preWarn?.distM ?? 0)) >= 50

  if (changed) {
    _state = { ..._state, preWarn: newPreWarn }
    _emit()
  }

  _prevPos = pos
}

// ── Public API ────────────────────────────────────────────────────────

let _unsub: (() => void) | null = null
let _periodicTimer: ReturnType<typeof setInterval> | null = null

export const sectionEngine = {
  start(): void {
    if (_unsub) return
    _unsub = gpsStore.onPosition(_onPosition)
    _periodicTimer = setInterval(_checkPeriodicExit, 15_000)
  },
  stop(): void {
    _unsub?.()
    _unsub = null
    _prevPos = null
    if (_periodicTimer) { clearInterval(_periodicTimer); _periodicTimer = null }
    _clearAutoClose()
  },
}
