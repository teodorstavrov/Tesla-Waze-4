// ─── GTA VI Mode — HUD overlay ────────────────────────────────────────────
//
// Renders two things:
//   1. The GTA VI Mode toggle button (always visible, bottom-left)
//   2. The Vice City HUD (WantedLevel + City Activity) — only in GTA mode
//
// WantedLevel is computed from existing eventStore + gpsStore.
// No new API calls or polling — purely derived from live data.

// Dispatched by Settings → GTAHud shows the info panel.
export const GTA_INFO_EVENT = 'open-gta-info'

const GTA_ONBOARD_KEY    = 'tesradar:gtaOnboarded'
const GTA_ACTIVATIONS_KEY = 'tesradar:gtaActivations'
const GTA_RATE_AT         = 10  // pop rating modal on this activation count

import { useSyncExternalStore, useState, useEffect } from 'react'
import { gtaModeStore } from './gtaModeStore'
import { eventStore } from '@/features/events/eventStore'
import { gpsStore } from '@/features/gps/gpsStore'
import { uiStore } from '@/features/settings/uiStore'
import type { RoadEvent } from '@/features/events/types'
import type { GpsPosition } from '@/features/gps/types'
import { isTeslaBrowser } from '@/lib/browser'
import { XPBadge, LeaderboardPanel, XPToastStack, RankUpPopup } from '@/features/xp/XPPanel'
import { openRatingModal } from '@/components/RatingModal'
import { openSupportModal } from '@/components/SupportModal'
import { openLockSoundModal } from '@/components/LockSoundModal'

// ── gpsStore adapter for useSyncExternalStore ──────────────────────────────
// gpsStore uses onPosition(cb) subscription; wrap into React-compatible form.
let _gpsSubs    = new Set<() => void>()
let _lastGpsPos = gpsStore.getPosition()
gpsStore.onPosition((pos) => {
  _lastGpsPos = pos
  _gpsSubs.forEach((fn) => fn())
})
function _subGps(fn: () => void) { _gpsSubs.add(fn); return () => _gpsSubs.delete(fn) }
function _getGps() { return _lastGpsPos }

// ── Wanted Level calculation ───────────────────────────────────────────────
// 5-level indicator derived entirely from existing police events + GPS position.
// Levels:
//   0 = no police events within 10 km
//   1 = police reports within 5–10 km (distant)
//   2 = within 2–5 km, or several within 5 km
//   3 = within 2 km, or several in 500 m vicinity
//   4 = multiple within 2 km, or one very close (<500 m)
//   5 = immediate vicinity (<200 m) — maximum alert

function _computeWantedLevel(events: RoadEvent[], pos: GpsPosition | null): number {
  if (!pos) return 0

  const police = events.filter((e) => e.type === 'police')
  if (police.length === 0) return 0

  const cosLat = Math.cos(pos.lat * (Math.PI / 180))

  const dists = police.map((e) => {
    const dLat = (e.lat - pos.lat) * 111_320
    const dLng = (e.lng - pos.lng) * 111_320 * cosLat
    return Math.sqrt(dLat * dLat + dLng * dLng)
  }).sort((a, b) => a - b)

  const nearest     = dists[0]
  const within200m  = dists.filter((d) => d <= 200).length
  const within500m  = dists.filter((d) => d <= 500).length
  const within2km   = dists.filter((d) => d <= 2000).length
  const within5km   = dists.filter((d) => d <= 5000).length

  if (within200m >= 1)                               return 5
  if (within500m >= 3 || (nearest <= 500 && within2km >= 2)) return 4
  if (within2km  >= 3 || nearest <= 500)             return 3
  if (within2km  >= 1 || within5km >= 3)             return 2
  if (within5km  >= 1)                               return 1
  return 0
}

// ── Component ──────────────────────────────────────────────────────────────

export function GTAHud() {
  const gtaActive = useSyncExternalStore(
    gtaModeStore.subscribe.bind(gtaModeStore),
    () => gtaModeStore.isActive(),
    () => false,
  )
  const quality = useSyncExternalStore(
    gtaModeStore.subscribe.bind(gtaModeStore),
    () => gtaModeStore.getQuality(),
    () => 'full' as const,
  )

  const events = useSyncExternalStore(
    eventStore.subscribe.bind(eventStore),
    () => eventStore.getState().events,
    () => [] as RoadEvent[],
  )

  const gpsPos = useSyncExternalStore(_subGps, _getGps, _getGps)

  const wantedLevel = _computeWantedLevel(events, gpsPos)

  // City Activity counts — reused from existing eventStore data
  const policeCount   = events.filter((e) => e.type === 'police').length
  const accidentCount = events.filter((e) => e.type === 'accident').length
  const hazardCount   = events.filter((e) => e.type === 'hazard').length

  // Quality toggle — in GTA mode settings row
  const [showSettings, setShowSettings] = useState(false)
  const [showLeaderboard, setShowLeaderboard] = useState(false)
  const [showOnboarding, setShowOnboarding] = useState(false)

  // On each GTA mode activation: onboarding (first time) + rating nudge (10th time).
  useEffect(() => {
    if (gtaActive) {
      if (!localStorage.getItem(GTA_ONBOARD_KEY)) {
        localStorage.setItem(GTA_ONBOARD_KEY, '1')
        setShowOnboarding(true)
      }
      const prev  = parseInt(localStorage.getItem(GTA_ACTIVATIONS_KEY) ?? '0', 10)
      const next  = prev + 1
      localStorage.setItem(GTA_ACTIVATIONS_KEY, String(next))
      if (next === GTA_RATE_AT) {
        // Small delay so the GTA HUD finishes animating in first
        setTimeout(() => { openRatingModal() }, 1800)
      }
    }
    if (!gtaActive) { setShowSettings(false); setShowLeaderboard(false); setShowOnboarding(false) }
  }, [gtaActive])

  // Settings "GTA VI Mode Info" button → open info panel via custom event.
  useEffect(() => {
    function onOpenInfo() { setShowOnboarding(true) }
    window.addEventListener(GTA_INFO_EVENT, onOpenInfo)
    return () => window.removeEventListener(GTA_INFO_EVENT, onOpenInfo)
  }, [])

  return (
    <>
      {/* ── Vice City sunset vignette — edge glow on the map ── */}
      {gtaActive && (
        <div
          aria-hidden="true"
          style={{
            position:      'fixed',
            inset:         0,
            zIndex:        351,
            pointerEvents: 'none',
            background: [
              'radial-gradient(ellipse at 0% 0%,   rgba(139,66,255,0.42) 0%, transparent 52%)',
              'radial-gradient(ellipse at 100% 0%,  rgba(243,41,167,0.32) 0%, transparent 50%)',
              'radial-gradient(ellipse at 0% 100%,  rgba(255,181,46,0.38) 0%, transparent 50%)',
              'radial-gradient(ellipse at 100% 100%,rgba(139,66,255,0.36) 0%, transparent 52%)',
              'radial-gradient(ellipse at 50% 100%, rgba(255,100,20,0.28) 0%, transparent 42%)',
            ].join(','),
          }}
        />
      )}

      {/* ── Vice City logo + action buttons — top-left row ── */}
      {gtaActive && (
        <div style={{
          position:    'absolute',
          top:         12,
          left:        12,
          zIndex:      402,
          display:     'flex',
          alignItems:  'center',
          gap:         8,
          userSelect:  'none',
          WebkitUserSelect: 'none',
        }}>
          <img
            src="/vice-city-logo.webp"
            alt="TesRadar Vice City Edition"
            style={{ height: 54, width: 'auto', pointerEvents: 'none' }}
          />
          {/* Rating / Support / Lock buttons — same line as logo */}
          <button
            onClick={openRatingModal}
            title="Оцени TesRadar"
            aria-label="Оцени TesRadar"
            style={{
              width: 28, height: 28, borderRadius: 8,
              background: 'rgba(8,13,32,0.88)',
              border: '1px solid rgba(139,66,255,0.40)',
              color: '#fbbf24', fontSize: 12, lineHeight: 1,
              cursor: 'pointer', display: 'flex', alignItems: 'center',
              justifyContent: 'center', touchAction: 'manipulation',
              opacity: 0.80,
            }}
          >★</button>
          <button
            onClick={openSupportModal}
            title="Подкрепи проекта"
            aria-label="Подкрепи проекта"
            style={{
              width: 28, height: 28, borderRadius: 8,
              background: 'rgba(8,13,32,0.88)',
              border: '1px solid rgba(139,66,255,0.40)',
              color: '#f87171', fontSize: 12, lineHeight: 1,
              cursor: 'pointer', display: 'flex', alignItems: 'center',
              justifyContent: 'center', touchAction: 'manipulation',
              opacity: 0.80,
            }}
          >♥</button>
          <button
            onClick={openLockSoundModal}
            title="Tesla Lock Sounds"
            aria-label="Tesla Lock Sounds"
            style={{
              width: 28, height: 28, borderRadius: 8,
              background: 'rgba(8,13,32,0.88)',
              border: '1px solid rgba(139,66,255,0.40)',
              color: 'rgba(255,255,255,0.75)',
              cursor: 'pointer', display: 'flex', alignItems: 'center',
              justifyContent: 'center', touchAction: 'manipulation',
              opacity: 0.80,
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
          </button>

        </div>
      )}

      {/* ── Top-center column: GTA VI label · XP+CityActivity row · Watch Out ── */}
      {gtaActive && (
        <div
          style={{
            position:      'absolute',
            top:           12,
            left:          '50%',
            transform:     'translateX(-50%)',
            zIndex:        405,
            display:       'flex',
            flexDirection: 'column',
            alignItems:    'center',
            gap:           6,
          }}
        >
          {/* Row 1: GTA VI | Vice City label + search button */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <div style={{
              background:    'rgba(8, 13, 32, 0.80)',
              border:        '1px solid rgba(139, 66, 255, 0.35)',
              borderRadius:  8,
              padding:       '2px 10px',
              display:       'flex',
              alignItems:    'center',
              gap:           6,
              pointerEvents: 'none',
            }}>
              <span style={{ fontSize: 9, fontWeight: 900, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#8B42FF' }}>
                GTA VI
              </span>
              <span style={{ width: 1, height: 8, background: 'rgba(139,66,255,0.35)', display: 'inline-block' }} />
              <span style={{ fontSize: 9, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#F329A7' }}>
                Vice City
              </span>
              {quality === 'lite' && (
                <>
                  <span style={{ width: 1, height: 8, background: 'rgba(139,66,255,0.35)', display: 'inline-block' }} />
                  <span style={{ fontSize: 7, fontWeight: 700, color: '#A8B2D1', letterSpacing: '0.08em', textTransform: 'uppercase' }}>
                    LITE
                  </span>
                </>
              )}
            </div>
            {/* Search button — same height as label panel */}
            <button
              onClick={() => window.dispatchEvent(new Event('open-search'))}
              title="Search"
              aria-label="Search"
              style={{
                background:    'rgba(8, 13, 32, 0.80)',
                border:        '1px solid rgba(139, 66, 255, 0.35)',
                borderRadius:  8,
                padding:       '2px 8px',
                display:       'flex',
                alignItems:    'center',
                justifyContent: 'center',
                cursor:        'pointer',
                touchAction:   'manipulation',
                color:         '#8B42FF',
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <line x1="16.5" y1="16.5" x2="22" y2="22" />
              </svg>
            </button>
          </div>

          {/* Row 2: XP badge + City Activity — CSS grid forces equal width & height */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', alignItems: 'stretch', gap: 6, pointerEvents: 'auto' }}>
            <XPBadge onOpen={() => setShowLeaderboard(true)} />
            <CityActivity police={policeCount} accidents={accidentCount} hazards={hazardCount} />
          </div>

          {/* Row 3: Watch Out / Wanted Level */}
          <div style={{ pointerEvents: 'none' }}>
            <WantedLevelIndicator level={wantedLevel} />
          </div>

          {/* Row 4: XP toast notifications — below wanted panel */}
          <XPToastStack />
        </div>
      )}

      {/* Rank-up popup — fixed overlay, only in GTA mode */}
      {gtaActive && <RankUpPopup />}

      {/* Leaderboard overlay */}
      {gtaActive && showLeaderboard && (
        <LeaderboardPanel onClose={() => setShowLeaderboard(false)} />
      )}

      {/* Onboarding / info panel — first activation or triggered from Settings */}
      {showOnboarding && <GTAOnboardingPanel onDismiss={() => setShowOnboarding(false)} />}

      {/* ── Gear (settings) button — bottom-right, always visible ── */}
      <GtaSettingsButton />

      {/* ── Quality toggle + Standard Edition — top-left, below Vice City logo ── */}
      {gtaActive && (
        <div style={{
          position:  'absolute',
          left:      12,
          top:       72,
          zIndex:    405,
          display:   'flex',
          gap:       6,
          alignItems: 'center',
        }}>
          <button
            onClick={() => gtaModeStore.setQuality(quality === 'full' ? 'lite' : 'full')}
            title={quality === 'full' ? 'Switch to Lite mode (better performance)' : 'Switch to Full mode'}
            style={{
              height:        31,
              padding:       '0 9px',
              borderRadius:  8,
              background:    quality === 'full'
                ? 'linear-gradient(135deg, rgba(255,181,46,0.35) 0%, rgba(139,66,255,0.25) 100%)'
                : 'linear-gradient(135deg, rgba(139,66,255,0.35) 0%, rgba(0,217,255,0.20) 100%)',
              border:        quality === 'full'
                ? '1px solid rgba(255,181,46,0.65)'
                : '1px solid rgba(139,66,255,0.65)',
              cursor:        'pointer',
              display:       'flex',
              flexDirection: 'column',
              alignItems:    'center',
              justifyContent: 'center',
              gap:           1,
              touchAction:   'manipulation',
              boxShadow:     quality === 'full'
                ? '0 0 8px rgba(255,181,46,0.20)'
                : '0 0 8px rgba(139,66,255,0.20)',
            }}
          >
            <span style={{ fontSize: 6, fontWeight: 900, letterSpacing: '0.12em', textTransform: 'uppercase', color: quality === 'full' ? '#FFB52E' : '#00D9FF', lineHeight: 1 }}>
              {quality === 'full' ? '⚡ Full' : '🔋 Lite'}
            </span>
            <span style={{ fontSize: 5, fontWeight: 700, letterSpacing: '0.10em', textTransform: 'uppercase', color: quality === 'full' ? '#F329A7' : '#8B42FF', lineHeight: 1 }}>
              Quality
            </span>
          </button>

          {/* Standard Edition — exit GTA mode (15% smaller than original 36px = 31px) */}
          <button
            onClick={gtaModeStore.toggle}
            aria-label="Exit GTA VI Edition Mode"
            aria-pressed={true}
            style={{
              height:        31,
              padding:       '0 9px',
              borderRadius:  8,
              background:    'linear-gradient(135deg, rgba(139,66,255,0.40) 0%, rgba(243,41,167,0.30) 100%)',
              border:        '1px solid rgba(243,41,167,0.70)',
              cursor:        'pointer',
              display:       'flex',
              flexDirection: 'column',
              alignItems:    'center',
              justifyContent: 'center',
              gap:           1,
              touchAction:   'manipulation',
              boxShadow:     '0 0 8px rgba(243,41,167,0.25)',
            }}
          >
            <span style={{ fontSize: 6, fontWeight: 900, letterSpacing: '0.12em', textTransform: 'uppercase', color: '#E0CFFF', lineHeight: 1 }}>Standard</span>
            <span style={{ fontSize: 5, fontWeight: 700, letterSpacing: '0.10em', textTransform: 'uppercase', color: '#F329A7', lineHeight: 1 }}>Edition</span>
          </button>
        </div>
      )}
    </>
  )
}

// ── GTA VI Onboarding / Info panel ────────────────────────────────────────

const _INFO_FEATURES = [
  {
    icon: '⭐',
    color: '#FFB52E',
    title: 'WANTED LEVEL',
    desc: '5-star police proximity indicator. Stars light up as police get closer — from ALL CLEAR to DANGER.',
  },
  {
    icon: '🏆',
    color: '#8B42FF',
    title: 'DRIVER XP',
    desc: 'Report events +50 XP, confirm/deny +10 XP, daily bonus +20 XP. Level up from CIVILIAN to VICE LORD.',
  },
  {
    icon: '🚨',
    color: '#F329A7',
    title: 'CITY ACTIVITY',
    desc: 'Live count of police, accidents and hazards in your area. Tap the XP badge for the global leaderboard.',
  },
  {
    icon: '🎮',
    color: '#00D9FF',
    title: 'GTA AVATAR',
    desc: 'Your map avatar evolves as your rank grows. Tap it to see your current rank and XP progress.',
  },
] as const

function GTAOnboardingPanel({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div
      style={{
        position:       'fixed',
        inset:          0,
        zIndex:         950,
        display:        'flex',
        flexDirection:  'column',
        alignItems:     'center',
        justifyContent: 'center',
        background:     'rgba(4,7,20,0.97)',
        padding:        '20px 24px',
        overflowY:      'auto',
      }}
    >
      {/* Corner vignettes */}
      <div
        aria-hidden="true"
        style={{
          position:      'absolute',
          inset:         0,
          pointerEvents: 'none',
          background: [
            'radial-gradient(ellipse at 0% 0%,   rgba(139,66,255,0.38) 0%, transparent 46%)',
            'radial-gradient(ellipse at 100% 0%,  rgba(243,41,167,0.28) 0%, transparent 42%)',
            'radial-gradient(ellipse at 0% 100%,  rgba(255,181,46,0.32) 0%, transparent 44%)',
            'radial-gradient(ellipse at 100% 100%,rgba(139,66,255,0.30) 0%, transparent 46%)',
          ].join(','),
        }}
      />

      {/* Logo + title */}
      <div style={{ textAlign: 'center', marginBottom: 22, position: 'relative' }}>
        <img
          src="/vice-city-logo.webp"
          alt="Vice City Edition"
          style={{ height: 52, marginBottom: 10, pointerEvents: 'none' }}
        />
        <div style={{
          fontSize:      10,
          fontWeight:    900,
          letterSpacing: '0.20em',
          textTransform: 'uppercase',
          color:         '#8B42FF',
          marginBottom:  5,
        }}>
          WELCOME TO
        </div>
        <div style={{
          fontSize:               20,
          fontWeight:             900,
          letterSpacing:          '0.07em',
          textTransform:          'uppercase',
          background:             'linear-gradient(90deg, #8B42FF 0%, #F329A7 100%)',
          WebkitBackgroundClip:   'text',
          WebkitTextFillColor:    'transparent',
        }}>
          VICE CITY EDITION
        </div>
        <div style={{
          fontSize:      10,
          color:         '#5A6A8E',
          marginTop:     5,
          letterSpacing: '0.07em',
        }}>
          GTA VI · themed navigation HUD
        </div>
      </div>

      {/* Feature cards — 2 × 2 grid */}
      <div style={{
        display:             'grid',
        gridTemplateColumns: '1fr 1fr',
        gap:                 10,
        width:               '100%',
        maxWidth:            600,
        marginBottom:        24,
        position:            'relative',
      }}>
        {_INFO_FEATURES.map((f) => (
          <div
            key={f.title}
            style={{
              background:   'rgba(10,16,42,0.95)',
              border:       `1px solid ${f.color}38`,
              borderRadius: 12,
              padding:      '14px 16px',
              display:      'flex',
              flexDirection: 'column',
              gap:           7,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 22, lineHeight: 1 }}>{f.icon}</span>
              <span style={{
                fontSize:      9,
                fontWeight:    900,
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                color:         f.color,
                lineHeight:    1.2,
              }}>
                {f.title}
              </span>
            </div>
            <div style={{
              fontSize:   10,
              color:      '#A8B2D1',
              lineHeight: 1.55,
            }}>
              {f.desc}
            </div>
          </div>
        ))}
      </div>

      {/* Dismiss */}
      <button
        onClick={onDismiss}
        style={{
          position:       'relative',
          height:         54,
          padding:        '0 44px',
          borderRadius:   12,
          background:     'linear-gradient(135deg, #8B42FF 0%, #F329A7 100%)',
          border:         'none',
          color:          '#fff',
          fontSize:       14,
          fontWeight:     900,
          letterSpacing:  '0.15em',
          textTransform:  'uppercase',
          cursor:         'pointer',
          touchAction:    'manipulation',
          boxShadow:      '0 0 28px rgba(139,66,255,0.45)',
          minWidth:       230,
        }}
      >
        LET'S GO →
      </button>
    </div>
  )
}

// ── Wanted Level indicator ─────────────────────────────────────────────────

function WantedLevelIndicator({ level }: { level: number }) {
  const starColors: Record<number, string> = {
    0: '#1a2040',  // empty star background
    1: '#FFB52E',
    2: '#F97316',
    3: '#EF4444',
    4: '#B91C1C',
    5: '#FF405C',
  }

  const activeColor =
    level === 0 ? '#1E2847'
    : level <= 2 ? '#FFB52E'
    : level <= 3 ? '#EF4444'
    :              '#FF405C'

  const label =
    level === 0 ? 'ALL CLEAR'
    : level === 1 ? 'CAUTION'
    : level === 2 ? 'WATCH OUT'
    : level === 3 ? 'ALERT'
    : level === 4 ? 'HIGH ALERT'
    :               'DANGER'

  return (
    <div style={{
      background:    'rgba(8, 13, 32, 0.92)',
      border:        `1px solid ${level > 0 ? activeColor + '55' : 'rgba(139,66,255,0.30)'}`,
      borderRadius:  10,
      padding:       '5px 14px',
      display:       'flex',
      flexDirection: 'column',
      alignItems:    'center',
      gap:           3,
      backdropFilter: isTeslaBrowser ? undefined : 'blur(12px)',
      WebkitBackdropFilter: isTeslaBrowser ? undefined : 'blur(12px)',
    }}>
      {/* Stars row */}
      <div style={{ display: 'flex', gap: 5 }}>
        {[1, 2, 3, 4, 5].map((star) => (
          <StarIcon
            key={star}
            filled={star <= level}
            color={star <= level ? starColors[level] : '#3D5080'}
          />
        ))}
      </div>
      {/* Label */}
      <span style={{
        fontSize:      8,
        fontWeight:    800,
        letterSpacing: '0.12em',
        textTransform: 'uppercase',
        color:         level > 0 ? activeColor : '#5A6A8E',
        lineHeight:    1,
      }}>
        {label}
      </span>
    </div>
  )
}

function StarIcon({ filled, color }: { filled: boolean; color: string }) {
  return (
    <svg width="16" height="15" viewBox="0 0 24 22" fill="none" aria-hidden="true">
      <polygon
        points="12,2 15.1,8.6 22,9.5 17,14.4 18.2,21.3 12,18 5.8,21.3 7,14.4 2,9.5 8.9,8.6"
        fill={filled ? color : 'none'}
        stroke={color}
        strokeWidth={filled ? 0 : 1.5}
        opacity={filled ? 1 : 0.35}
      />
    </svg>
  )
}

// ── City Activity panel ─────────────────────────────────────────────────────

function CityActivity({
  police, accidents, hazards,
}: {
  police:    number
  accidents: number
  hazards:   number
}) {
  const empty = police === 0 && accidents === 0 && hazards === 0

  return (
    <div style={{
      background:    'rgba(8, 13, 32, 0.90)',
      border:        '1px solid rgba(139, 66, 255, 0.35)',
      borderRadius:  10,
      padding:       '6px 10px',
      display:       'flex',
      flexDirection: 'column',
      gap:           3,
      pointerEvents: 'none',
      backdropFilter: isTeslaBrowser ? undefined : 'blur(12px)',
      WebkitBackdropFilter: isTeslaBrowser ? undefined : 'blur(12px)',
    }}>
      <span style={{
        fontSize:      7,
        fontWeight:    800,
        letterSpacing: '0.10em',
        textTransform: 'uppercase',
        color:         '#8B42FF',
        marginBottom:  1,
      }}>
        City Activity
      </span>
      {empty && (
        <span style={{ fontSize: 9, color: '#3A4A6E', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
          All Quiet
        </span>
      )}
      {police > 0 && (
        <ActivityRow emoji="🚔" count={police} color="#3B82F6" label="Police" />
      )}
      {accidents > 0 && (
        <ActivityRow emoji="🚨" count={accidents} color="#EF4444" label="Accident" />
      )}
      {hazards > 0 && (
        <ActivityRow emoji="⚠️" count={hazards} color="#FFB52E" label="Hazard" />
      )}
    </div>
  )
}

function GtaSettingsButton() {
  const { settingsOpen } = useSyncExternalStore(uiStore.subscribe, uiStore.getState, uiStore.getState)
  return (
    <button
      className="icon-btn"
      onClick={uiStore.toggleSettings}
      title="Settings"
      aria-label="Settings"
      style={{
        position:   'absolute',
        right:      12,
        bottom:     24,
        zIndex:     410,
        width:      44,
        height:     44,
        opacity:    settingsOpen ? 1 : 0.5,
      }}
    >
      <GtaGearIcon />
    </button>
  )
}

function GtaGearIcon() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}

function ActivityRow({
  emoji, count, color, label,
}: {
  emoji: string; count: number; color: string; label: string
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
      <span style={{ fontSize: 11, lineHeight: 1 }}>{emoji}</span>
      <span style={{ fontSize: 11, fontWeight: 700, color, lineHeight: 1, minWidth: 14 }}>
        {count}
      </span>
      <span style={{ fontSize: 8, color: '#A8B2D1', letterSpacing: '0.05em', lineHeight: 1 }}>
        {label.toUpperCase()}
      </span>
    </div>
  )
}
