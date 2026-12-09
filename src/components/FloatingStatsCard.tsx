// ─── Top-right status card ─────────────────────────────────────────────
// Phase 4+5: live station count (filtered/total), GPS accuracy.
// Phase 22: live Tesla battery indicator with source label + tap-to-refresh.

import { useSyncExternalStore, useState, useEffect, useCallback } from 'react'
import { meetupStore } from '@/features/meetups/meetupStore'
import { evStore } from '@/features/ev/evStore'
import { filterStore } from '@/features/ev/filterStore'
import { gpsStore } from '@/features/gps/gpsStore'
import { eventStore } from '@/features/events/eventStore'
import { audioManager } from '@/features/audio/audioManager'
import { batteryStore } from '@/features/planning/batteryStore'
import { teslaStore } from '@/features/tesla/teslaStore'
import { teslaVehicleStore } from '@/features/tesla/teslaVehicleStore'
import { teslaPoller } from '@/features/tesla/teslaPoller'
import { t, langStore } from '@/lib/locale'
import { isPhone } from '@/lib/browser'
import { getMap } from '@/components/MapShell'
import type { RoadEvent } from '@/features/events/types'

export function FloatingStatsCard() {
  useSyncExternalStore(langStore.subscribe, langStore.getLang, langStore.getLang)

  const { muted } = useSyncExternalStore(
    audioManager.subscribe.bind(audioManager),
    () => audioManager.getState(),
    () => audioManager.getState(),
  )

  // batteryStore — for manual/estimated fallback
  const [batteryState, setBatteryState] = useState(() => batteryStore.getState())
  useEffect(() => batteryStore.subscribe(() => setBatteryState(batteryStore.getState())), [])

  // teslaVehicleStore — direct Tesla snapshot (priority source when connected)
  const [teslaSnap, setTeslaSnap] = useState(() => teslaVehicleStore.getSnapshot())
  useEffect(() => teslaVehicleStore.subscribe(() => setTeslaSnap(teslaVehicleStore.getSnapshot())), [])

  // teslaPoller status (polling / sleeping / error / idle)
  const [pollStatus, setPollStatus] = useState(() => teslaPoller.getStatus())
  useEffect(() => teslaPoller.subscribeStatus(() => setPollStatus(teslaPoller.getStatus())), [])

  const teslaConnected = useSyncExternalStore(
    teslaStore.subscribe,
    () => teslaStore.getState().connected,
    () => false,
  )

  const evState = useSyncExternalStore(
    evStore.subscribe.bind(evStore),
    () => evStore.getState(),
    () => evStore.getState(),
  )
  const filtersActive = useSyncExternalStore(
    filterStore.subscribe.bind(filterStore),
    () => filterStore.isActive(),
    () => false,
  )
  const filteredCount = useSyncExternalStore(
    filterStore.subscribe.bind(filterStore),
    () => filterStore.getFilteredStations().length,
    () => 0,
  )
  const allEvents = useSyncExternalStore(
    eventStore.subscribe.bind(eventStore),
    () => eventStore.getState().events,
    () => [] as RoadEvent[],
  )

  // Track map viewport so the counter shows events visible on screen, not all GPS-guard fetched ones
  const [bounds, setBounds] = useState<{ s: number; n: number; w: number; e: number } | null>(null)
  useEffect(() => {
    let raf: number
    let cleanup: (() => void) | undefined
    function tryAttach() {
      const map = getMap()
      if (!map) { raf = requestAnimationFrame(tryAttach); return }
      function update() {
        const b = map.getBounds()
        setBounds({ s: b.getSouth(), n: b.getNorth(), w: b.getWest(), e: b.getEast() })
      }
      update()
      map.on('moveend', update)
      map.on('zoomend', update)
      cleanup = () => { map.off('moveend', update); map.off('zoomend', update) }
    }
    tryAttach()
    return () => { cancelAnimationFrame(raf); cleanup?.() }
  }, [])

  const eventCount = bounds
    ? allEvents.filter(e => e.lat >= bounds.s && e.lat <= bounds.n && e.lng >= bounds.w && e.lng <= bounds.e).length
    : allEvents.length
  const gpsPos = useSyncExternalStore(
    gpsStore.onPosition.bind(gpsStore),
    () => gpsStore.getPosition(),
    () => null,
  )

  const totalCount = evState.stations.length
  const stationValue =
    evState.status === 'loading' && totalCount === 0 ? '…'
    : evState.status === 'error'                      ? '!'
    : totalCount === 0                                ? '—'
    : filtersActive                                   ? `${filteredCount}/${totalCount}`
    :                                                   String(totalCount)

  const gpsValue =
    gpsPos == null ? '—' : `${Math.round(gpsPos.accuracy)}${t('routePanel.m')}`

  const gpsAccent =
    gpsPos == null          ? undefined
    : gpsPos.accuracy < 20  ? '#22c55e'
    : gpsPos.accuracy < 50  ? '#eab308'
    : gpsPos.accuracy < 100 ? '#f97316'
    :                          '#ef4444'

  // ── Battery display logic ─────────────────────────────────────────────
  // Priority: 1. Tesla live/cached (non-null) → 2. manual / estimated fallback
  // teslaSnap.batteryPercent is null when car is sleeping with no Redis cache —
  // in that case we must fall through to the manual battery, not show 0%.
  const teslaBattery: number | null =
    teslaConnected && teslaSnap !== null && teslaSnap.batteryPercent !== null
      ? teslaSnap.batteryPercent
      : null
  const manualBattery = batteryState?.currentBatteryPercent ?? null
  const displayLevel: number | null = teslaBattery ?? manualBattery


  const isSleeping   = teslaConnected && teslaSnap?.sleeping === true && pollStatus === 'sleeping'
  const isPolling    = pollStatus === 'polling'
  const isWaking     = pollStatus === 'waking'
  const isAuthError  = pollStatus === 'auth_error'
  const hasTeslaData = teslaConnected && teslaBattery !== null && !teslaSnap?.sleeping

  const handleBatteryTap = useCallback(() => {
    if (teslaConnected) void teslaPoller.refresh()
  }, [teslaConnected])


  // ── Mobile (phone): compact vertical pills ───────────────────────────
  if (isPhone) {
    return (
      <div style={{
        position:      'absolute',
        top:           60,   // below the banner (up to 2 lines ~58px)
        right:         8,
        zIndex:        400,
        display:       'flex',
        flexDirection: 'column',
        gap:           5,
        alignItems:    'flex-end',
        userSelect:    'none',
        WebkitUserSelect: 'none',
      }}>
        <MiniStat icon="⚡" value={stationValue} accent={evState.status === 'error' ? '#ef4444' : filtersActive ? '#e31937' : undefined} />
        <MiniStat icon="🚔" value={eventCount > 0 ? String(eventCount) : '—'} />
        <MiniStat icon="📍" value={gpsValue} accent={gpsAccent} />
      </div>
    )
  }

  return (
    <div
      className="floating-stats-card"
      style={{
      position:      'absolute',
      top:           12,
      right:         12,
      zIndex:        400,
      display:       'flex',
      flexDirection: 'column',
      alignItems:    'flex-end',
      gap:           8,
    }}>
    <div
      className="glass"
      style={{
        padding: 'clamp(5px, 0.9vh, 8px) clamp(8px, 1.5vh, 16px)',
        display: 'flex',
        alignItems: 'center',
        gap: 'clamp(7px, 1.8vh, 18px)',
        userSelect: 'none',
        WebkitUserSelect: 'none',
      }}
    >
      <button
        onClick={() => audioManager.toggleMute()}
        aria-label={muted ? t('stats.muteOn') : t('stats.muteOff')}
        title={muted ? t('stats.muteOn') : t('stats.muteOff')}
        style={{
          background: 'none',
          border: 'none',
          padding: 4,
          cursor: 'pointer',
          color: muted ? '#ef4444' : 'var(--text-secondary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          touchAction: 'manipulation',
          borderRadius: 6,
          marginRight: 2,
        }}
      >
        {muted
          ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
          : <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
        }
      </button>

      {/* Battery widget — shown when level is known OR Tesla is connected (shows polling state) */}
      {(displayLevel !== null || teslaConnected) && (
        <BatteryStat
          level={displayLevel}
          isPolling={isPolling}
          isWaking={isWaking}
          isSleeping={isSleeping}
          isAuthError={isAuthError}
          hasTeslaData={hasTeslaData}
          teslaConnected={teslaConnected}
          fallbackSource={batteryState?.source ?? null}
          onTap={teslaConnected ? handleBatteryTap : undefined}
        />
      )}

      <Stat
        label={t('stats.stations')}
        value={stationValue}
        accent={evState.status === 'error' ? '#ef4444' : filtersActive ? '#e31937' : undefined}
        title={evState.error ?? undefined}
      />
      <Stat label={t('stats.events')} value={eventCount > 0 ? String(eventCount) : '—'} />
      <Stat label={t('stats.gps')} value={gpsValue} accent={gpsAccent} />
    </div>

    {/* СЪБИТИЯ button — opens meetups (social events) list */}
    <button
      onClick={() => { void meetupStore.fetch(); meetupStore.openList() }}
      style={{
        background:   '#6366f1',
        border:       'none',
        borderRadius: 'clamp(8px, 1.4vh, 14px)',
        color:        '#fff',
        fontSize:     'clamp(9px, 1.3vh, 13px)',
        fontWeight:   700,
        letterSpacing: '0.06em',
        padding:      'clamp(4px, 0.7vh, 6px) clamp(10px, 1.8vh, 22px)',
        cursor:       'pointer',
        boxShadow:    '0 4px 16px rgba(99,102,241,0.4)',
        touchAction:  'manipulation',
        userSelect:   'none',
        WebkitUserSelect: 'none',
        textTransform: 'uppercase',
      }}
      onPointerDown={e  => { (e.currentTarget as HTMLButtonElement).style.opacity = '0.8' }}
      onPointerUp={e    => { (e.currentTarget as HTMLButtonElement).style.opacity = '' }}
      onPointerLeave={e => { (e.currentTarget as HTMLButtonElement).style.opacity = '' }}
    >
      {t('dock.meetupsBtn')}
    </button>
    </div>
  )
}

// ── Battery stat widget ─────────────────────────────────────────────────────

function BatteryStat({
  level,
  isPolling,
  isWaking,
  isSleeping,
  isAuthError,
  hasTeslaData,
  teslaConnected,
  fallbackSource,
  onTap,
}: {
  level:          number | null
  isPolling:      boolean
  isWaking:       boolean
  isSleeping:     boolean
  isAuthError:    boolean
  hasTeslaData:   boolean
  teslaConnected: boolean
  fallbackSource: string | null
  onTap?:         () => void
}) {
  const hasLevel  = level !== null
  const battColor = !hasLevel ? 'var(--text-secondary)'
    : level > 60 ? '#22c55e'
    : level > 20 ? '#eab308'
    :              '#ef4444'

  const label =
    isAuthError ? t('stats.reconnect')
    : isWaking    ? t('stats.waking')
    : isPolling   ? 'Tesla…'
    : isSleeping  ? t('stats.sleeping')
    : hasTeslaData ? 'Tesla'
    : teslaConnected
      ? (fallbackSource === 'user_entered' ? t('stats.manual') : '~')
      : (fallbackSource === 'user_entered' ? t('stats.manual')
         : fallbackSource === 'estimated'  ? '~'
         :                                   '—')

  const dimmed    = isPolling || isWaking || !hasLevel
  const labelColor =
    isAuthError              ? '#ef4444'
    : hasTeslaData && !dimmed ? '#22c55e'
    : isSleeping              ? '#6b7280'
    : isWaking                ? '#eab308'
    :                           'var(--text-secondary)'

  // Tesla live data gets a larger, more prominent display
  const isTeslaLive = hasTeslaData && !dimmed
  const numSize     = isTeslaLive ? 'clamp(13px, 2vh, 20px)' : 'clamp(11px, 1.7vh, 16px)'

  const inner = (
    <div style={{ textAlign: 'center', minWidth: isTeslaLive ? 'clamp(36px, 5.5vh, 52px)' : 'clamp(28px, 4.5vh, 40px)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 3, justifyContent: 'center' }}>
        {hasLevel && (
          <BatteryIcon level={level} color={dimmed ? 'var(--text-secondary)' : battColor} />
        )}
        <span style={{
          fontSize: numSize, fontWeight: 700,
          color: dimmed ? 'var(--text-secondary)' : battColor,
          lineHeight: 1.2,
        }}>
          {hasLevel ? `${Math.round(level)}%` : '—'}
        </span>
      </div>
      {/* Tesla live: show label with green dot indicator */}
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3,
        fontSize: isTeslaLive ? 'clamp(8px, 1.1vh, 10px)' : 'clamp(7px, 1vh, 9px)',
        color: labelColor,
        letterSpacing: '0.07em',
        textTransform: 'uppercase',
        marginTop: 1,
        fontWeight: isTeslaLive ? 700 : 400,
      }}>
        {isTeslaLive && (
          <span style={{
            width: 5, height: 5, borderRadius: '50%',
            background: '#22c55e',
            display: 'inline-block', flexShrink: 0,
          }} />
        )}
        {label}
      </div>
    </div>
  )

  if (!onTap) return inner

  return (
    <button
      onClick={onTap}
      title={isSleeping ? 'Tap to refresh (will try to wake car)' : 'Tap to refresh'}
      style={{
        background:   'none',
        border:       'none',
        padding:      0,
        cursor:       'pointer',
        touchAction:  'manipulation',
        borderRadius: 6,
      }}
    >
      {inner}
    </button>
  )
}

// ── Battery icon ─────────────────────────────────────────────────────────

function BatteryIcon({ level, color }: { level: number; color: string }) {
  const fillW = Math.round((level / 100) * 10)
  return (
    <svg width="16" height="9" viewBox="0 0 16 9" fill="none" aria-hidden="true">
      <rect x="0.5" y="0.5" width="13" height="8" rx="1.5" stroke={color} strokeWidth="1" />
      <rect x="14" y="3" width="1.5" height="3" rx="0.5" fill={color} />
      <rect x="2" y="2" width={fillW} height="5" rx="0.5" fill={color} />
    </svg>
  )
}

// ── Mobile mini-stat pill ─────────────────────────────────────────────────

function MiniStat({ icon, value, accent }: { icon: string; value: string; accent?: string }) {
  return (
    <div className="glass" style={{
      display:    'flex',
      alignItems: 'center',
      gap:        6,
      padding:    '5px 10px',
      borderRadius: 8,
      fontSize:   13,
      fontWeight: 700,
      userSelect: 'none',
    }}>
      <span style={{ fontSize: 14, lineHeight: 1 }}>{icon}</span>
      <span style={{ color: accent ?? 'var(--text-primary)' }}>{value}</span>
    </div>
  )
}

// ── Generic stat ─────────────────────────────────────────────────────────

function Stat({
  label, value, accent, title,
}: {
  label: string
  value: string
  accent?: string
  title?: string
}) {
  return (
    <div style={{ textAlign: 'center', minWidth: 34 }} title={title}>
      <div style={{
        fontSize: 'clamp(11px, 1.7vh, 16px)', fontWeight: 700,
        color: accent ?? 'var(--text-primary)',
        lineHeight: 1.2,
      }}>
        {value}
      </div>
      <div style={{
        fontSize: 'clamp(7px, 1vh, 9px)', color: 'var(--text-secondary)',
        letterSpacing: '0.07em', textTransform: 'uppercase', marginTop: 1,
      }}>
        {label}
      </div>
    </div>
  )
}

