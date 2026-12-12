// ─── TesRadar Admin Panel ────────────────────────────────────────────
// Left: stats + event list. Right: Leaflet map — click to add markers,
// click marker popup → delete.

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import type L from 'leaflet'
import { SPEED_SECTIONS } from '@/features/cameras/sections'

const EVENT_LABELS: Record<string, string> = {
  police:   '🚔 Полиция',
  accident: '💥 Катастрофа',
  hazard:   '⚠️ Опасност',
  camera:   '📷 Камера',
}
const EVENT_TYPES = Object.keys(EVENT_LABELS) as EventType[]
type EventType = 'police' | 'accident' | 'hazard' | 'traffic' | 'camera' | 'construction'

interface Stats {
  redis: boolean
  stationCount: number | null
  lastSync: string | null
  eventCount: number
  providers: Record<string, { status: string; count: number }> | null
}

interface VisitorInfo {
  lat:     number
  lng:     number
  country: string
  online:  boolean
}

interface VisitorStats {
  online:    number
  h24:       number
  h7d:       number
  h30d:      number
  byCountry: Record<string, { h24: number; h7d: number; h30d: number }>
}

const COUNTRY_FLAGS: Record<string, string> = {
  BG: '🇧🇬 BG', FR: '🇫🇷 FR', SE: '🇸🇪 SE',
  FI: '🇫🇮 FI', NL: '🇳🇱 NL', BE: '🇧🇪 BE', DE: '🇩🇪 DE',
}

interface RoadEvent {
  id: string
  type: EventType
  lat: number
  lng: number
  reportedAt: string
  expiresAt: string
  confirms: number
  description: string | null
  permanent?: boolean
  source?: string
}

// ── Styles ──────────────────────────────────────────────────────────────

const S = {
  badge: (ok: boolean) => ({
    display: 'inline-block', padding: '2px 10px', borderRadius: 99,
    fontSize: 11, fontWeight: 600,
    background: ok ? '#22c55e22' : '#ef444422',
    color: ok ? '#4ade80' : '#f87171',
  } as const),
  btn: {
    padding: '8px 16px', borderRadius: 8, border: 'none',
    cursor: 'pointer', fontWeight: 600, fontSize: 13,
  } as const,
}

// ── Auth screen ──────────────────────────────────────────────────────────

function LoginScreen({ onLogin }: { onLogin: (secret: string) => void }) {
  const [secret, setSecret] = useState('')
  const [error, setError]   = useState('')
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true); setError('')
    try {
      const r = await fetch('/api/admin/stats', { headers: { Authorization: `Bearer ${secret}` } })
      if (r.ok) { sessionStorage.setItem('admin_secret', secret); onLogin(secret) }
      else setError('Wrong secret')
    } catch { setError('Network error') }
    finally { setLoading(false) }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: '#161622', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 12, padding: '28px 32px', width: 340, textAlign: 'center' }}>
        <div style={{ fontSize: 22, fontWeight: 700, marginBottom: 24 }}>🔐 TesRadar Admin</div>
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input
            type="password" placeholder="Admin secret" value={secret}
            onChange={(e) => setSecret(e.target.value)} autoFocus
            style={{ background: '#0d0d14', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 8, color: '#fff', padding: '10px 14px', fontSize: 15, outline: 'none' }}
          />
          {error && <div style={{ color: '#f87171', fontSize: 13 }}>{error}</div>}
          <button type="submit" disabled={!secret || loading}
            style={{ ...S.btn, background: '#e31937', color: '#fff', opacity: (!secret || loading) ? 0.5 : 1 }}>
            {loading ? 'Checking…' : 'Login'}
          </button>
        </form>
      </div>
    </div>
  )
}

// ── Dashboard ────────────────────────────────────────────────────────────

interface StationComment {
  id:          string
  stationId:   string
  stationName: string
  lat:         number
  lng:         number
  text:        string
  submittedAt: string
}

interface UserStation {
  id:             string
  name:           string
  lat:            number
  lng:            number
  address:        string | null
  city:           string | null
  network:        string | null
  approvalStatus: 'pending' | 'approved'
  submittedAt:    string
  submitterNotes: string | null
  totalPorts:     number
  maxPowerKw:     number | null
  connectors:     Array<{ type: string; powerKw: number | null; count: number }>
}

type RecurrenceType = 'none' | 'weekly' | 'biweekly' | 'monthly_date' | 'monthly_weekday'

const RECURRENCE_OPTS: RecurrenceType[] = ['none','weekly','biweekly','monthly_date','monthly_weekday']
const RECURRENCE_LABELS: Record<RecurrenceType, string> = {
  none:            'Еднократно',
  weekly:          'Всяка сед.',
  biweekly:        'Всеки 2 сед.',
  monthly_date:    'Месечно (число)',
  monthly_weekday: 'Месечно (ден)',
}

interface AdminMeetup {
  id:             string
  title:          string
  date:           string
  description:    string | null
  recurrence:     RecurrenceType
  lat:            number
  lng:            number
  organizer:      string | null
  organizerPhone: string | null
  organizerEmail: string | null
  facebook:       string | null
  followers:      string[]
  attendees:      string[]
  interested:     string[]
  approved:       boolean
  notified:       boolean
}

// ── AI Stats types ───────────────────────────────────────────────────────

interface AiLogRow {
  ts:  number
  q:   string
  a:   string
  out: 'intent' | 'qa' | 'error'
  it:  string | null    // intentType: 'navigate' | 'action'
  ln:  string | null    // language
  ip:  string | null
  er:  string | null    // error message
}

interface AiStats {
  counts:    Record<string, string>   // field → string number
  users?:    { total: number; month: number; today: number }
  logs:      AiLogRow[]
  logsTotal: number
}

// ── Waze proxy diagnostic ────────────────────────────────────────────────
function WazeDiag() {
  const [result, setResult] = useState<string>('')
  const [busy,   setBusy]   = useState(false)

  async function test() {
    setBusy(true); setResult('⏳ Тества proxy...')
    try {
      const r = await fetch('/api/waze?bbox=43.17,27.83,43.29,27.97')
      if (!r.ok) { setResult(`❌ HTTP ${r.status} (timeout или server error)`); return }
      const d = await r.json() as { events?: unknown[]; _status?: number; _error?: string }
      if (d._error)  { setResult(`❌ Грешка: ${d._error.slice(0, 100)}`); return }
      if (d._status) { setResult(`❌ Waze HTTP ${d._status} (IP блокиран)`); return }
      const n = d.events?.length ?? 0
      setResult(n > 0 ? `✅ ${n} алерта — Waze proxy работи!` : `⚠️ 0 алерта (proxy OK, но Waze е празна в момента)`)
    } catch (e) {
      setResult(`❌ ${String(e).slice(0, 100)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ marginTop: 10 }}>
      <button
        onClick={() => { void test() }} disabled={busy}
        style={{ ...S.btn, width: '100%', fontSize: 11, padding: '6px 10px',
          background: 'rgba(168,85,247,0.12)', color: '#c084fc',
          border: '1px solid rgba(168,85,247,0.3)' }}>
        🟣 Тест Waze (via teslanav.com)
      </button>
      {result && (
        <div style={{ fontSize: 11, marginTop: 5,
          color: result.startsWith('✅') ? '#4ade80' : result.startsWith('⚠') ? '#fbbf24' : '#f87171',
          wordBreak: 'break-word' }}>
          {result}
        </div>
      )}
    </div>
  )
}

function Dashboard({ secret }: { secret: string }) {
  const [stats,        setStats]        = useState<Stats | null>(null)
  const [events,       setEvents]       = useState<RoadEvent[]>([])
  const [userStations, setUserStations] = useState<UserStation[]>([])
  const [comments,     setComments]     = useState<StationComment[]>([])
  const [meetups,      setMeetups]      = useState<AdminMeetup[]>([])
  const [visitors,     setVisitors]     = useState<VisitorInfo[]>([])
  const [visitorStats, setVisitorStats] = useState<VisitorStats | null>(null)
  const [aiStats,      setAiStats]      = useState<AiStats | null>(null)
  const [activeView,    setActiveView]    = useState<'map' | 'voice-log' | 'users'>('map')
  const [syncing, setSyncing] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')
  const [addMode, setAddMode] = useState(false)
  const [showCoverage, setShowCoverage] = useState(false)
  const [showSections, setShowSections] = useState(false)
  const [selType, setSelType] = useState<EventType>('police')
  const [editingEvent,  setEditingEvent]  = useState<RoadEvent | null>(null)
  const [editingMeetup, setEditingMeetup] = useState<AdminMeetup | null>(null)

  const headers = { Authorization: `Bearer ${secret}` }

  const loadAll = useCallback(async () => {
    const [sr, er, usr, cr, mr, vr, air] = await Promise.all([
      fetch('/api/admin/stats',             { headers }),
      fetch('/api/admin/events',            { headers }),
      fetch('/api/admin/user-stations',     { headers }),
      fetch('/api/admin/station-comments',  { headers }),
      fetch('/api/admin/meetups',           { headers }),
      fetch('/api/admin/visitors',          { headers }),
      fetch('/api/admin/ai-stats?limit=60', { headers }),
    ])
    if (sr.ok)  setStats(await sr.json() as Stats)
    if (er.ok)  setEvents(((await er.json()) as { events: RoadEvent[] }).events)
    if (usr.ok) setUserStations(((await usr.json()) as { stations: UserStation[] }).stations)
    if (cr.ok)  setComments(((await cr.json()) as { comments: StationComment[] }).comments)
    if (mr.ok)  setMeetups(((await mr.json()) as { meetups: AdminMeetup[] }).meetups)
    if (air.ok) setAiStats(await air.json() as AiStats)
    if (vr.ok) {
      const vd = await vr.json() as { visitors: VisitorInfo[]; stats: VisitorStats }
      setVisitors(vd.visitors)
      setVisitorStats(vd.stats)
    }
  }, [secret]) // eslint-disable-line react-hooks/exhaustive-deps

  async function deleteMeetup(id: string) {
    if (!confirm('Изтрий събитието?')) return
    await fetch(`/api/admin/meetups?id=${encodeURIComponent(id)}`, { method: 'DELETE', headers })
    setMeetups((prev) => prev.filter((m) => m.id !== id))
    if (editingMeetup?.id === id) setEditingMeetup(null)
  }

  async function updateMeetup(id: string, patch: Partial<AdminMeetup>) {
    const r = await fetch('/api/admin/meetups', {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...patch }),
    })
    if (r.ok) {
      const { meetup } = await r.json() as { meetup: AdminMeetup }
      setMeetups((prev) => prev.map((m) => m.id === id ? { ...m, ...meetup } : m))
      setEditingMeetup(null)
    }
  }

  async function approveMeetup(id: string, approve: boolean) {
    const r = await fetch('/api/admin/meetups', {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, approved: approve }),
    })
    if (r.ok) {
      const { meetup } = await r.json() as { meetup: AdminMeetup }
      setMeetups((prev) => prev.map((m) => m.id === id ? { ...m, ...meetup } : m))
    }
  }

  async function notifyMeetup(id: string) {
    const r = await fetch('/api/admin/meetup-notify', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    const data = await r.json() as { ok?: boolean; sent?: number; eligible?: number; capped?: number; eventCountry?: string; quotaRemaining?: number; error?: string }
    if (r.ok && data.ok) {
      setMeetups((prev) => prev.map((m) => m.id === id ? { ...m, notified: true } : m))
      alert(`✅ Изпратено: ${data.sent} имейла до ${data.eventCountry} потребители (${data.eligible} допустими, ${data.capped ?? 0} ограничени от дневен лимит). Остатък от квота: ${data.quotaRemaining}`)
    } else {
      alert(`❌ Грешка: ${data.error ?? 'Неизвестна грешка'}`)
    }
  }

  useEffect(() => { void loadAll() }, [loadAll])

  // Auto-refresh visitor data every 60 seconds
  useEffect(() => {
    const iv = setInterval(async () => {
      const headers = { Authorization: `Bearer ${secret}` }
      const vr = await fetch('/api/admin/visitors', { headers })
      if (vr.ok) {
        const vd = await vr.json() as { visitors: VisitorInfo[]; stats: VisitorStats }
        setVisitors(vd.visitors)
        setVisitorStats(vd.stats)
      }
    }, 60_000)
    return () => clearInterval(iv)
  }, [secret])

  async function triggerSync() {
    setSyncing(true); setSyncMsg('')
    try {
      const cronSecret = prompt('Enter CRON_SECRET:')
      if (!cronSecret) { setSyncing(false); return }
      const r = await fetch(`/api/cron/sync-stations?secret=${encodeURIComponent(cronSecret)}`)
      const data = await r.json() as Record<string, unknown>
      setSyncMsg(r.ok ? `✅ Synced ${String(data.stations)} stations` : `❌ ${String(data.error)}`)
      if (r.ok) await loadAll()
    } catch { setSyncMsg('❌ Network error') }
    finally { setSyncing(false) }
  }

  async function triggerCameraSync(country: string) {
    setSyncing(true); setSyncMsg(`Syncing ${country} cameras…`)
    try {
      const cronSecret = prompt('Enter CRON_SECRET:')
      if (!cronSecret) { setSyncing(false); setSyncMsg(''); return }

      // Camera sync regions per country
      const REGIONS: Record<string, string[]> = {
        DE: ['DE-1','DE-2','DE-3','DE-4'],
        SE: ['SE-1','SE-2','SE-3','SE-4','SE-5'],
        FR: ['FR-1','FR-2','FR-3','FR-4'],
        NL: ['NL-1','NL-2A','NL-2B','NL-2C','NL-3'],
        BE: ['BE-S','BE-N'],
        BG: ['BG'],
      }
      const regions = REGIONS[country] ?? [country]
      let total = 0
      for (const region of regions) {
        setSyncMsg(`Syncing cameras ${region} (${regions.indexOf(region)+1}/${regions.length})…`)
        const r = await fetch(`/api/cron/sync-cameras?country=${region}&secret=${encodeURIComponent(cronSecret)}`)
        const d = await r.json() as Record<string, unknown>
        if (!r.ok) { setSyncMsg(`❌ ${region}: ${String(d.error)}`); return }
        total += (d.total ?? d.cameras ?? d.newCameras ?? 0) as number
      }
      setSyncMsg(`✅ ${country} cameras synced — ${total} total`)
    } catch { setSyncMsg('❌ Network error') }
    finally { setSyncing(false) }
  }

  async function deleteEvent(id: string) {
    await fetch(`/api/admin/events?id=${id}`, { method: 'DELETE', headers })
    setEvents((prev) => prev.filter((e) => e.id !== id))
    if (editingEvent?.id === id) setEditingEvent(null)
  }

  async function updateEvent(id: string, patch: Partial<Pick<RoadEvent, 'type' | 'lat' | 'lng' | 'description' | 'permanent'>>) {
    const r = await fetch('/api/admin/events', {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...patch }),
    })
    if (r.ok) {
      const { event } = await r.json() as { event: RoadEvent }
      setEvents((prev) => prev.map((e) => e.id === id ? event : e))
      setEditingEvent(null)
    }
  }

  async function approveUserStation(id: string) {
    const r = await fetch('/api/admin/user-stations', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: 'approve' }),
    })
    if (r.ok) setUserStations((prev) => prev.map((s) => s.id === id ? { ...s, approvalStatus: 'approved' as const } : s))
  }

  async function rejectUserStation(id: string) {
    if (!confirm('Сигурен ли си, че искаш да изтриеш тази станция?')) return
    const r = await fetch('/api/admin/user-stations', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action: 'reject' }),
    })
    if (r.ok) setUserStations((prev) => prev.filter((s) => s.id !== id))
  }

  async function addEvent(lat: number, lng: number) {
    const r = await fetch('/api/admin/events', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: selType, lat, lng }),
    })
    if (r.ok) {
      const { event } = await r.json() as { event: RoadEvent }
      setEvents((prev) => [event, ...prev])
    }
  }

  function exportPermanent() {
    const permanent = events.filter((e) => e.permanent)
    const blob = new Blob([JSON.stringify(permanent, null, 2)], { type: 'application/json' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href     = url
    a.download = `permanent-markers-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  async function importPermanent(file: File) {
    try {
      const text = await file.text()
      const parsed = JSON.parse(text) as RoadEvent[]
      if (!Array.isArray(parsed)) { alert('Invalid file format'); return }

      let imported = 0
      for (const ev of parsed) {
        if (!ev.type || !isFinite(ev.lat) || !isFinite(ev.lng)) continue
        const r = await fetch('/api/admin/events', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: ev.type, lat: ev.lat, lng: ev.lng, description: ev.description }),
        })
        if (r.ok) imported++
      }
      alert(`Импортирани: ${imported} маркера`)
      await loadAll()
    } catch (e) {
      alert(`Грешка: ${String(e)}`)
    }
  }

  function fmt(iso: string) {
    return new Date(iso).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
  }

  return (
    <div style={{ display: 'flex', height: '100vh', overflow: 'hidden', background: '#0d0d14' }}>

      {/* ── Left sidebar ── */}
      <div style={{
        width: 300, flexShrink: 0,
        display: 'flex', flexDirection: 'column',
        borderRight: '1px solid rgba(255,255,255,0.07)',
        overflowY: 'auto',
      }}>
        {/* Header */}
        <div style={{ padding: '18px 18px 10px', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>⚡ Admin</div>
            <button
              style={{ ...S.btn, padding: '5px 12px', background: 'rgba(255,255,255,0.07)', color: '#aaa' }}
              onClick={() => { sessionStorage.removeItem('admin_secret'); location.reload() }}>
              Logout
            </button>
          </div>
          {/* View switcher */}
          <div style={{ display: 'flex', gap: 5 }}>
            {(['map', 'voice-log', 'users'] as const).map(v => (
              <button key={v} onClick={() => setActiveView(v)} style={{
                flex: 1, padding: '6px 0', borderRadius: 7, border: '1px solid',
                borderColor: activeView === v ? 'rgba(227,25,55,0.6)' : 'rgba(255,255,255,0.08)',
                background: activeView === v ? 'rgba(227,25,55,0.15)' : 'rgba(255,255,255,0.04)',
                color: activeView === v ? '#fff' : '#666',
                cursor: 'pointer', fontSize: 12, fontWeight: activeView === v ? 700 : 400,
              }}>
                {v === 'map' ? '🗺 Карта' : v === 'voice-log' ? '🎤 Гласови' : '👥 Потребители'}
              </button>
            ))}
          </div>
        </div>

        {/* Stats */}
        {stats && (
          <div style={{ padding: '14px 18px', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 14px', marginBottom: 12 }}>
              <StatBox label="Redis"   value={<span style={S.badge(stats.redis)}>{stats.redis ? 'OK' : 'Offline'}</span>} />
              <StatBox label="Stations" value={stats.stationCount ?? '—'} />
              <StatBox label="Events"  value={events.length} />
              <StatBox label="Събития" value={meetups.length} />
              <StatBox label="Last Sync" value={stats.lastSync ? fmt(stats.lastSync) : '—'} small />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button style={{ ...S.btn, background: '#e31937', color: '#fff', flex: 1 }}
                onClick={() => { void triggerSync() }} disabled={syncing}>
                {syncing ? 'Syncing…' : '↻ Stations'}
              </button>
              <button style={{ ...S.btn, background: 'rgba(255,255,255,0.07)', color: '#ccc' }}
                onClick={() => { void loadAll() }}>
                ↺
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
              {(['DE','SE','FR','NL','BE','BG'] as const).map((cc) => (
                <button key={cc} style={{ ...S.btn, fontSize: 11, padding: '5px 10px', background: 'rgba(255,255,255,0.05)', color: '#aaa' }}
                  onClick={() => { void triggerCameraSync(cc) }} disabled={syncing}>
                  📷 {cc}
                </button>
              ))}
            </div>
            {syncMsg && <div style={{ fontSize: 12, color: '#888', marginTop: 8 }}>{syncMsg}</div>}
            <WazeDiag />
          </div>
        )}

        {/* Visitor tracking */}
        <VisitorStatsPanel visitors={visitors} stats={visitorStats} onRefresh={loadAll} />


        {/* Add marker controls */}
        <div style={{ padding: '14px 18px', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: '#888', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 10 }}>
            Добави маркер
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 10 }}>
            {EVENT_TYPES.map((t) => (
              <button key={t} onClick={() => setSelType(t)}
                style={{
                  padding: '6px 10px', borderRadius: 7, cursor: 'pointer', fontSize: 12,
                  border: `1px solid ${selType === t ? 'rgba(227,25,55,0.7)' : 'rgba(255,255,255,0.1)'}`,
                  background: selType === t ? 'rgba(227,25,55,0.18)' : 'rgba(255,255,255,0.04)',
                  color: selType === t ? '#fff' : '#aaa', fontWeight: selType === t ? 700 : 400,
                }}>
                {EVENT_LABELS[t]}
              </button>
            ))}
          </div>
          <button
            onClick={() => setAddMode((v) => !v)}
            style={{
              ...S.btn, width: '100%',
              background: addMode ? '#22c55e22' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${addMode ? '#22c55e66' : 'rgba(255,255,255,0.1)'}`,
              color: addMode ? '#4ade80' : '#ccc',
            }}>
            {addMode ? '✅ Режим: кликни на картата' : '📍 Режим добавяне'}
          </button>
        </div>

        {/* Event stats */}
        <EventStats events={events} />

        {/* User-submitted stations */}
        <UserStationsPanel
          stations={userStations}
          onApprove={(id) => { void approveUserStation(id) }}
          onReject={(id)  => { void rejectUserStation(id) }}
        />

        {/* Community events (meetups) */}
        <MeetupsPanel
          meetups={meetups}
          onDelete={(id) => { void deleteMeetup(id) }}
          onEdit={setEditingMeetup}
          onApprove={(id, approve) => { void approveMeetup(id, approve) }}
          onNotify={(id) => { void notifyMeetup(id) }}
        />


        {/* AI Assistant stats */}
        <AiStatsPanel stats={aiStats} />
      </div>

      {/* ── Right panel: map, voice log, or users ── */}
      {activeView === 'voice-log' ? (
        <VoiceLogView secret={secret} initialStats={aiStats} />
      ) : activeView === 'users' ? (
        <UsersView secret={secret} />
      ) : (
        <div style={{ flex: 1, position: 'relative' }}>
          {addMode && (
            <div style={{
              position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)',
              background: 'rgba(34,197,94,0.15)', border: '1px solid #22c55e66',
              color: '#4ade80', borderRadius: 8, padding: '8px 16px',
              fontSize: 13, fontWeight: 600, zIndex: 1000, pointerEvents: 'none',
              whiteSpace: 'nowrap',
            }}>
              📍 Кликни на картата за да добавиш: {EVENT_LABELS[selType]}
            </div>
          )}
          {/* Teslanav coverage toggle */}
          <button
            onClick={() => setShowCoverage(v => !v)}
            style={{
              position: 'absolute', top: 12, right: 12, zIndex: 1000,
              padding: '6px 14px', borderRadius: 8, border: '1px solid',
              borderColor: showCoverage ? 'rgba(99,220,255,0.7)' : 'rgba(255,255,255,0.15)',
              background: showCoverage ? 'rgba(99,220,255,0.15)' : 'rgba(0,0,0,0.55)',
              color: showCoverage ? '#63dcff' : '#aaa',
              fontSize: 12, fontWeight: 600, cursor: 'pointer',
              backdropFilter: 'blur(4px)',
            }}>
            🛰 Teslanav покритие
          </button>
          {/* Speed sections toggle */}
          <button
            onClick={() => setShowSections(v => !v)}
            style={{
              position: 'absolute', top: 48, right: 12, zIndex: 1000,
              padding: '6px 14px', borderRadius: 8, border: '1px solid',
              borderColor: showSections ? 'rgba(251,191,36,0.8)' : 'rgba(255,255,255,0.15)',
              background: showSections ? 'rgba(251,191,36,0.15)' : 'rgba(0,0,0,0.55)',
              color: showSections ? '#fbbf24' : '#aaa',
              fontSize: 12, fontWeight: 600, cursor: 'pointer',
              backdropFilter: 'blur(4px)',
            }}>
            📏 Средна скорост
          </button>
          <AdminMap
            events={events}
            userStations={userStations}
            comments={comments}
            meetups={meetups}
            visitors={visitors}
            addMode={addMode}
            showCoverage={showCoverage}
            showSections={showSections}
            editingEventId={editingEvent?.id ?? null}
            onMapClick={(lat, lng) => { void addEvent(lat, lng) }}
            onDelete={(id) => { void deleteEvent(id) }}
            onEdit={setEditingEvent}
            onApproveStation={(id) => { void approveUserStation(id) }}
            onRejectStation={(id)  => { void rejectUserStation(id) }}
            onDeleteMeetup={(id) => { void deleteMeetup(id) }}
          />

          {/* Edit panel overlay */}
          {editingEvent && (
            <EventEditPanel
              event={editingEvent}
              onSave={(patch) => { void updateEvent(editingEvent.id, patch) }}
              onCancel={() => setEditingEvent(null)}
            />
          )}
        </div>
      )}

      {/* Meetup edit modal — full-screen overlay above everything */}
      {editingMeetup && (
        <MeetupEditModal
          meetup={editingMeetup}
          onSave={(patch) => { void updateMeetup(editingMeetup.id, patch) }}
          onCancel={() => setEditingMeetup(null)}
        />
      )}
    </div>
  )
}

// ── Country bounds (for grouping) ───────────────────────────────────────

function countryFromCoords(lat: number, lng: number): string {
  if (lat >= 41.235 && lat <= 44.215 && lng >= 22.36  && lng <= 28.609) return '🇧🇬 България'
  if (lat >= 55.337 && lat <= 69.060 && lng >= 11.109 && lng <= 24.166) return '🇸🇪 Sverige'
  if (lat >= 59.693 && lat <= 70.093 && lng >= 20.556 && lng <= 31.587) return '🇫🇮 Suomi'
  if (lat >= 41.303 && lat <= 51.124 && lng >= -5.142 && lng <=  9.561) return '🇫🇷 France'
  return '🌍 Друго'
}

const LS_HIDE_PERMANENT = 'teslaradar:hidePermanent'

// ── AI Stats panel ───────────────────────────────────────────────────────

const OUTCOME_LABEL: Record<string, string> = { intent: '🎯 Команда', qa: '💬 Въпрос', error: '❌ Грешка' }
const OUTCOME_COLOR: Record<string, string> = { intent: '#60a5fa', qa: '#4ade80', error: '#f87171' }

const LANG_FLAG: Record<string, string> = { bg: '🇧🇬', en: '🇬🇧', sv: '🇸🇪', fi: '🇫🇮', nl: '🇳🇱', de: '🇩🇪', fr: '🇫🇷' }

// ── Users view ───────────────────────────────────────────────────────────

interface AdminUser {
  email:      string
  name:       string
  teslaModel: string
  country:    string
  createdAt:  string
  drip?: {
    sent:    Record<string, string>
    planned: Record<string, string | null>
    unsubscribed?: boolean
  }
  modeStats?: {
    gta:      number
    standard: number
    last:     'gta' | 'standard'
    lastSeen: number
  } | null
}

function fmtDripDate(iso: string): string {
  const d = new Date(iso.length === 10 ? iso + 'T12:00:00Z' : iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit' })
}

function DripCell({ drip }: { drip?: AdminUser['drip'] }) {
  if (!drip) return <span style={{ color: '#555' }}>—</span>
  if (drip.unsubscribed) return <span style={{ fontSize: 11, fontWeight: 600, color: '#f87171' }}>отписан</span>
  const nums    = Array.from({ length: 10 }, (_, i) => String(i + 1))
  const sent    = nums.filter((n) => drip.sent[n])
  const next    = nums.find((n) => !drip.sent[n] && drip.planned[n])
  const tooltip = nums.map((n) => {
    if (drip.sent[n])            return `№${n}: получен ${fmtDripDate(drip.sent[n])}`
    if (drip.planned[n] == null) return `№${n}: не се изпраща`
    return `№${n}: планиран ${fmtDripDate(drip.planned[n] as string)}`
  }).join('\n')

  return (
    <div title={tooltip} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, cursor: 'help' }}>
      {sent.map((n) => (
        <span key={n} style={{ fontSize: 11, fontWeight: 600, padding: '2px 6px', borderRadius: 5, background: 'rgba(74,222,128,0.15)', color: '#4ade80' }}>
          №{n} · {fmtDripDate(drip.sent[n])}
        </span>
      ))}
      {next && (
        <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 5, border: '1px dashed rgba(255,255,255,0.18)', color: '#888' }}>
          следващ №{next} · {fmtDripDate(drip.planned[next] as string)}
        </span>
      )}
      {drip.sent['gta6'] && (
        <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 6px', borderRadius: 5, background: 'rgba(243,41,167,0.15)', color: '#F329A7' }}>
          GTA6 · {fmtDripDate(drip.sent['gta6'])}
        </span>
      )}
      {sent.length === 0 && !next && <span style={{ color: '#555' }}>—</span>}
    </div>
  )
}

type UserSortKey = 'createdAt' | 'country' | 'name' | 'mode'

function ModeBadge({ ms }: { ms: AdminUser['modeStats'] }) {
  if (!ms) return <span style={{ color: '#444' }}>—</span>
  const isGta = ms.last === 'gta'
  const color = isGta ? '#F329A7' : '#2979ff'
  const bg    = isGta ? 'rgba(243,41,167,0.12)' : 'rgba(41,121,255,0.12)'
  const label = isGta ? '🎮 GTA6' : '🗺 Standard'
  const gtaN  = ms.gta      || 0
  const stdN  = ms.standard || 0
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: bg, color, letterSpacing: '0.04em', display: 'inline-block' }}>
        {label}
      </span>
      <span style={{ fontSize: 10, color: '#555', letterSpacing: '0.03em' }}>
        {gtaN > 0 && <span style={{ color: '#F329A788' }}>{gtaN} GTA</span>}
        {gtaN > 0 && stdN > 0 && <span style={{ color: '#444' }}> · </span>}
        {stdN > 0 && <span style={{ color: '#2979ff88' }}>{stdN} Std</span>}
      </span>
    </div>
  )
}

const COUNTRY_EMOJI_MAP: Record<string, string> = {
  BG: '🇧🇬', NL: '🇳🇱', DE: '🇩🇪', BE: '🇧🇪', SE: '🇸🇪', FI: '🇫🇮', FR: '🇫🇷',
  GB: '🇬🇧', US: '🇺🇸', AT: '🇦🇹', CH: '🇨🇭', PL: '🇵🇱', CZ: '🇨🇿', SK: '🇸🇰', HU: '🇭🇺',
  RO: '🇷🇴', GR: '🇬🇷', IT: '🇮🇹', ES: '🇪🇸', PT: '🇵🇹', DK: '🇩🇰', NO: '🇳🇴',
}

function getCountryEmoji(cc: string): string {
  return COUNTRY_EMOJI_MAP[cc.toUpperCase()] ?? '🌍'
}

function sortUsers(list: AdminUser[], key: UserSortKey, asc: boolean): AdminUser[] {
  return [...list].sort((a, b) => {
    if (key === 'mode') {
      const va = a.modeStats?.last ?? 'standard'
      const vb = b.modeStats?.last ?? 'standard'
      return asc ? va.localeCompare(vb) : vb.localeCompare(va)
    }
    const va = String(a[key] ?? '')
    const vb = String(b[key] ?? '')
    return asc ? va.localeCompare(vb) : vb.localeCompare(va)
  })
}

function countByCountry(list: AdminUser[]): Array<[string, number]> {
  const map: Record<string, number> = {}
  for (const u of list) {
    const cc = (u.country || 'XX').toUpperCase()
    map[cc] = (map[cc] ?? 0) + 1
  }
  return Object.entries(map).sort((a, b) => b[1] - a[1])
}

function UsersView({ secret }: { secret: string }) {
  const [users,   setUsers]   = useState<AdminUser[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState('')
  const [sortKey, setSortKey] = useState<UserSortKey>('createdAt')
  const [sortAsc, setSortAsc] = useState(false)

  function loadUsers() {
    setLoading(true)
    setError('')
    fetch('/api/admin/users', { headers: { Authorization: `Bearer ${secret}` } })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json() as Promise<{ users: AdminUser[] }>
      })
      .then((d) => {
        setUsers(Array.isArray(d.users) ? d.users : [])
        setLoading(false)
      })
      .catch((e: unknown) => {
        setError(String(e))
        setLoading(false)
      })
  }

  useEffect(() => { loadUsers() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function toggleSort(key: UserSortKey) {
    if (sortKey === key) setSortAsc((v) => !v)
    else { setSortKey(key); setSortAsc(true) }
  }

  const sorted    = sortUsers(users, sortKey, sortAsc)
  const byCountry = countByCountry(users)

  const thBase: React.CSSProperties = {
    padding: '8px 12px', textAlign: 'left', fontSize: 11, fontWeight: 700,
    textTransform: 'uppercase', letterSpacing: '0.07em',
    cursor: 'pointer', borderBottom: '1px solid rgba(255,255,255,0.08)',
    whiteSpace: 'nowrap',
  }
  const tdBase: React.CSSProperties = {
    padding: '9px 12px', fontSize: 13, color: '#ccc',
    borderBottom: '1px solid rgba(255,255,255,0.05)',
    whiteSpace: 'nowrap', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis',
  }

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100vh', background: '#0d0d14', overflow: 'hidden' }}>
      {/* Toolbar */}
      <div style={{
        padding: '14px 24px', borderBottom: '1px solid rgba(255,255,255,0.07)',
        display: 'flex', gap: 16, alignItems: 'center', flexShrink: 0,
      }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: '#fff' }}>👥 Потребители</div>
        {!loading && <div style={{ fontSize: 13, color: '#888' }}>{users.length} регистрирани</div>}
        <button
          onClick={loadUsers}
          style={{ marginLeft: 'auto', padding: '5px 14px', borderRadius: 8, border: 'none', cursor: 'pointer', fontWeight: 600, fontSize: 12, background: 'rgba(255,255,255,0.08)', color: '#ccc' }}>
          ↺ Опресни
        </button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px 24px' }}>

        {loading && (
          <div style={{ color: '#aaa', fontSize: 15, padding: '48px 0', textAlign: 'center' }}>
            Зареждане…
          </div>
        )}

        {!loading && error && (
          <div style={{ color: '#f87171', fontSize: 14, padding: '12px 0' }}>⚠ {error}</div>
        )}

        {!loading && !error && (() => {
          // Mode stats aggregation
          const withMode  = users.filter((u) => u.modeStats)
          const gtaUsers  = withMode.filter((u) => u.modeStats!.last === 'gta').length
          const stdUsers  = withMode.filter((u) => u.modeStats!.last === 'standard').length
          const gtaSess   = withMode.reduce((s, u) => s + (u.modeStats!.gta      || 0), 0)
          const stdSess   = withMode.reduce((s, u) => s + (u.modeStats!.standard || 0), 0)
          const totalSess = gtaSess + stdSess
          const gtaPct    = totalSess > 0 ? Math.round(gtaSess  / totalSess * 100) : 0
          const stdPct    = totalSess > 0 ? Math.round(stdSess  / totalSess * 100) : 0

          return (
          <>
            {/* Dashboard tiles */}
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
              <div style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 10, padding: '14px 20px', minWidth: 110 }}>
                <div style={{ fontSize: 11, color: '#888', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>Общо</div>
                <div style={{ fontSize: 28, fontWeight: 700, color: '#fff' }}>{users.length}</div>
              </div>
              {byCountry.map(([cc, cnt]) => (
                <div key={cc} style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 10, padding: '14px 20px', minWidth: 100 }}>
                  <div style={{ fontSize: 11, color: '#888', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6 }}>
                    {getCountryEmoji(cc)} {cc}
                  </div>
                  <div style={{ fontSize: 24, fontWeight: 700, color: '#fff' }}>{cnt}</div>
                  <div style={{ fontSize: 11, color: '#777', marginTop: 2 }}>
                    {users.length > 0 ? `${Math.round(cnt / users.length * 100)}%` : ''}
                  </div>
                </div>
              ))}
            </div>

            {/* Mode distribution */}
            {withMode.length > 0 && (
              <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 10, padding: '16px 20px', marginBottom: 20 }}>
                <div style={{ fontSize: 11, color: '#666', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 14 }}>
                  Режим на употреба — {withMode.length} проследени потребителя
                </div>
                <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 14 }}>
                  {/* Standard tile */}
                  <div>
                    <div style={{ fontSize: 11, color: '#2979ff', letterSpacing: '0.06em', marginBottom: 4 }}>🗺 STANDARD</div>
                    <div style={{ fontSize: 24, fontWeight: 700, color: '#fff' }}>{stdUsers}</div>
                    <div style={{ fontSize: 11, color: '#555', marginTop: 2 }}>{stdSess} сесии · {stdPct}%</div>
                  </div>
                  {/* GTA tile */}
                  <div>
                    <div style={{ fontSize: 11, color: '#F329A7', letterSpacing: '0.06em', marginBottom: 4 }}>🎮 GTA VI</div>
                    <div style={{ fontSize: 24, fontWeight: 700, color: '#fff' }}>{gtaUsers}</div>
                    <div style={{ fontSize: 11, color: '#555', marginTop: 2 }}>{gtaSess} сесии · {gtaPct}%</div>
                  </div>
                </div>
                {/* Distribution bar */}
                <div style={{ height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(255,255,255,0.06)', display: 'flex' }}>
                  <div style={{ width: `${stdPct}%`, background: '#2979ff', transition: 'width 0.4s ease' }} title={`Standard ${stdPct}%`} />
                  <div style={{ width: `${gtaPct}%`, background: 'linear-gradient(90deg,#8B42FF,#F329A7)', transition: 'width 0.4s ease' }} title={`GTA6 ${gtaPct}%`} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4 }}>
                  <span style={{ fontSize: 10, color: '#2979ff88' }}>Standard {stdPct}%</span>
                  <span style={{ fontSize: 10, color: '#F329A788' }}>GTA VI {gtaPct}%</span>
                </div>
              </div>
            )}


            {/* Table */}
            <div style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.09)', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ background: 'rgba(255,255,255,0.05)' }}>
                    <th style={{ ...thBase, color: sortKey === 'name' ? '#e31937' : '#888' }} onClick={() => toggleSort('name')}>
                      Потребител {sortKey === 'name' ? (sortAsc ? '↑' : '↓') : ''}
                    </th>
                    <th style={{ ...thBase, color: '#888', cursor: 'default' }}>Имейл</th>
                    <th style={{ ...thBase, color: '#888', cursor: 'default' }}>Модел</th>
                    <th style={{ ...thBase, color: sortKey === 'country' ? '#e31937' : '#888' }} onClick={() => toggleSort('country')}>
                      Държава {sortKey === 'country' ? (sortAsc ? '↑' : '↓') : ''}
                    </th>
                    <th style={{ ...thBase, color: sortKey === 'createdAt' ? '#e31937' : '#888' }} onClick={() => toggleSort('createdAt')}>
                      Регистриран {sortKey === 'createdAt' ? (sortAsc ? '↑' : '↓') : ''}
                    </th>
                    <th style={{ ...thBase, color: sortKey === 'mode' ? '#e31937' : '#888' }} onClick={() => toggleSort('mode')}>
                      Режим {sortKey === 'mode' ? (sortAsc ? '↑' : '↓') : ''}
                    </th>
                    <th style={{ ...thBase, color: '#888', cursor: 'default' }}>Имейли от курса</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((u) => (
                    <tr key={u.email}>
                      <td style={{ ...tdBase, color: '#fff', fontWeight: 500 }}>{u.name || '—'}</td>
                      <td style={{ ...tdBase, color: '#7a9fbf' }}>{u.email}</td>
                      <td style={{ ...tdBase, color: '#aaa' }}>{u.teslaModel || '—'}</td>
                      <td style={tdBase}>{u.country ? `${getCountryEmoji(u.country)} ${u.country.toUpperCase()}` : '—'}</td>
                      <td style={{ ...tdBase, color: '#888' }}>
                        {u.createdAt ? new Date(Number(u.createdAt)).toLocaleDateString('bg-BG') : '—'}
                      </td>
                      <td style={{ ...tdBase, whiteSpace: 'normal' }}>
                        <ModeBadge ms={u.modeStats} />
                      </td>
                      <td style={{ ...tdBase, whiteSpace: 'normal', maxWidth: 380 }}>
                        <DripCell drip={u.drip} />
                      </td>
                    </tr>
                  ))}
                  {sorted.length === 0 && (
                    <tr>
                      <td colSpan={7} style={{ ...tdBase, textAlign: 'center', color: '#888', padding: '36px 12px' }}>
                        Няма регистрирани потребители
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
          )
        })()}
      </div>
    </div>
  )
}

// ── Voice Log full-width view ────────────────────────────────────────────

function VoiceLogCard({ row }: { row: AiLogRow }) {
  const outColor = OUTCOME_COLOR[row.out] ?? '#555'
  const outLabel = OUTCOME_LABEL[row.out] ?? row.out
  const ts = new Date(row.ts).toLocaleString('bg-BG', { dateStyle: 'medium', timeStyle: 'short' })

  return (
    <div style={{
      background: 'rgba(255,255,255,0.028)', border: '1px solid rgba(255,255,255,0.07)',
      borderRadius: 10, padding: '12px 16px',
      borderLeft: `3px solid ${outColor}`,
    }}>
      {/* Row header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: outColor }}>
          {outLabel}{row.it ? ` · ${row.it}` : ''}
        </span>
        {row.ln && (
          <span style={{ fontSize: 14 }} title={row.ln}>{LANG_FLAG[row.ln] ?? row.ln.toUpperCase()}</span>
        )}
        <span style={{ marginLeft: 'auto', fontSize: 11, color: '#444' }}>
          {ts}
          {row.ip ? <span style={{ color: '#333', marginLeft: 6 }}>{row.ip}</span> : null}
        </span>
      </div>
      {/* Question */}
      <div style={{ fontSize: 14, color: '#dde', lineHeight: 1.5, marginBottom: row.a ? 8 : 0, wordBreak: 'break-word' }}>
        🎤 <span style={{ color: '#fff', fontWeight: 500 }}>{row.q || '—'}</span>
      </div>
      {/* Answer */}
      {row.a && (
        <div style={{ fontSize: 13, color: '#7a9fbf', lineHeight: 1.5, wordBreak: 'break-word' }}>
          🤖 {row.a}
        </div>
      )}
      {/* Error */}
      {row.er && (
        <div style={{ fontSize: 12, color: '#f87171', marginTop: 6 }}>⚠ {row.er}</div>
      )}
    </div>
  )
}

function VoiceLogView({ secret, initialStats }: { secret: string; initialStats: AiStats | null }) {
  const [logs,       setLogs]       = useState<AiLogRow[]>(initialStats?.logs ?? [])
  const [logsTotal,  setLogsTotal]  = useState(initialStats?.logsTotal ?? 0)
  const [loading,    setLoading]    = useState(false)
  const [hasMore,    setHasMore]    = useState((initialStats?.logsTotal ?? 0) > (initialStats?.logs.length ?? 0))
  const [search,     setSearch]     = useState('')
  const [filterOut,  setFilterOut]  = useState<'all' | 'intent' | 'qa' | 'error'>('all')
  const [filterLang, setFilterLang] = useState('all')

  const headers = useMemo(() => ({ Authorization: `Bearer ${secret}` }), [secret])

  // If the parent's initial data hasn't loaded yet, wait for it
  useEffect(() => {
    if (initialStats && logs.length === 0 && initialStats.logs.length > 0) {
      setLogs(initialStats.logs)
      setLogsTotal(initialStats.logsTotal)
      setHasMore(initialStats.logsTotal > initialStats.logs.length)
    }
  }, [initialStats]) // eslint-disable-line react-hooks/exhaustive-deps

  async function loadMore() {
    const oldest = logs.at(-1)
    if (!oldest || loading) return
    setLoading(true)
    try {
      const r = await fetch(`/api/admin/ai-stats?limit=50&before=${oldest.ts}`, { headers })
      if (r.ok) {
        const data = await r.json() as AiStats
        const next = [...logs, ...data.logs]
        setLogs(next)
        setLogsTotal(data.logsTotal)
        setHasMore(next.length < data.logsTotal)
      }
    } catch { /* ignore */ }
    finally { setLoading(false) }
  }

  // Unique languages seen in loaded data
  const langs = useMemo(
    () => [...new Set(logs.map(r => r.ln).filter((l): l is string => Boolean(l)))],
    [logs],
  )

  // Client-side filter + search (works on already-loaded entries)
  const filtered = useMemo(() => {
    return logs.filter(row => {
      if (filterOut !== 'all' && row.out !== filterOut) return false
      if (filterLang !== 'all' && row.ln !== filterLang) return false
      if (search) {
        const s = search.toLowerCase()
        if (!row.q.toLowerCase().includes(s) && !(row.a ?? '').toLowerCase().includes(s)) return false
      }
      return true
    })
  }, [logs, filterOut, filterLang, search])

  // Counts for outcome filter badges
  const counts = useMemo(() => {
    const c = { intent: 0, qa: 0, error: 0 }
    for (const r of logs) {
      if (r.out === 'intent') c.intent++
      else if (r.out === 'qa') c.qa++
      else if (r.out === 'error') c.error++
    }
    return c
  }, [logs])

  const isFiltering = filterOut !== 'all' || filterLang !== 'all' || search !== ''

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100vh', background: '#0d0d14', overflow: 'hidden' }}>

      {/* ── Toolbar ── */}
      <div style={{
        padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.07)',
        display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', flexShrink: 0,
      }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: '#fff', whiteSpace: 'nowrap' }}>🎤 Гласови команди</div>
        <div style={{ fontSize: 12, color: '#444', whiteSpace: 'nowrap' }}>
          {logsTotal} записа (90 дни)
          {logs.length < logsTotal ? ` · заредени ${logs.length}` : ''}
        </div>

        {/* Search */}
        <input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Търси в команди…"
          style={{
            marginLeft: 'auto', background: 'rgba(255,255,255,0.05)',
            border: '1px solid rgba(255,255,255,0.1)', borderRadius: 8,
            color: '#fff', padding: '7px 12px', fontSize: 13, outline: 'none', width: 220,
          }}
        />

        {/* Outcome filter chips */}
        <div style={{ display: 'flex', gap: 4 }}>
          {(['all', 'intent', 'qa', 'error'] as const).map(v => {
            const isActive = filterOut === v
            const color = v === 'all' ? '#aaa' : OUTCOME_COLOR[v]
            const cnt = v === 'all' ? logs.length : counts[v]
            return (
              <button key={v} onClick={() => setFilterOut(v)} style={{
                padding: '5px 11px', borderRadius: 7, cursor: 'pointer',
                border: `1px solid ${isActive ? color : 'rgba(255,255,255,0.1)'}`,
                background: isActive ? 'rgba(255,255,255,0.07)' : 'transparent',
                color: isActive ? color : '#555',
                fontSize: 12, fontWeight: isActive ? 700 : 400,
              }}>
                {v === 'all' ? 'Всички' : OUTCOME_LABEL[v]} <span style={{ opacity: 0.6 }}>{cnt}</span>
              </button>
            )
          })}
        </div>

        {/* Language filter */}
        {langs.length > 1 && (
          <select value={filterLang} onChange={e => setFilterLang(e.target.value)}
            style={{
              background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: 8, color: '#bbb', padding: '6px 10px', fontSize: 12,
            }}>
            <option value="all">Всички езици</option>
            {langs.map(l => (
              <option key={l} value={l}>{LANG_FLAG[l] ?? l} {l.toUpperCase()}</option>
            ))}
          </select>
        )}
      </div>

      {/* ── Log list ── */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '14px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {filtered.length === 0 ? (
          <div style={{ color: '#444', fontSize: 14, textAlign: 'center', paddingTop: 80 }}>
            {isFiltering ? 'Няма резултати за тези критерии' : 'Няма записи'}
          </div>
        ) : (
          filtered.map((row, i) => <VoiceLogCard key={i} row={row} />)
        )}

        {/* Load more — only when not filtering (filters work on loaded data) */}
        {hasMore && !isFiltering && (
          <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 8, paddingBottom: 16 }}>
            <button
              onClick={() => { void loadMore() }}
              disabled={loading}
              style={{
                padding: '9px 24px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.1)',
                background: 'rgba(255,255,255,0.05)', color: loading ? '#555' : '#aaa',
                cursor: loading ? 'default' : 'pointer', fontSize: 13, fontWeight: 600,
              }}>
              {loading ? 'Зарежда…' : `↓ Зареди още (${logsTotal - logs.length} останали)`}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function AiStatsPanel({ stats }: { stats: AiStats | null }) {
  const [open, setOpen] = useState(false)

  if (!stats) return null

  const c = stats.counts
  const total   = Number(c['total'] ?? 0)
  const intents = Number(c['outcome:intent'] ?? 0)
  const qa      = Number(c['outcome:qa']     ?? 0)
  const errors  = Number(c['outcome:error']  ?? 0)

  // Today's key: UTC date
  const now = new Date()
  const todayKey  = `day:${now.getUTCFullYear()}-${String(now.getUTCMonth()+1).padStart(2,'0')}-${String(now.getUTCDate()).padStart(2,'0')}`
  // ISO week
  const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const day = dt.getUTCDay() || 7; dt.setUTCDate(dt.getUTCDate() + 4 - day)
  const jan1 = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1))
  const wk   = Math.ceil((((dt.getTime() - jan1.getTime()) / 86400000) + 1) / 7)
  const weekKey   = `week:${dt.getUTCFullYear()}-W${String(wk).padStart(2,'0')}`
  const monthKey  = `month:${now.getUTCFullYear()}-${String(now.getUTCMonth()+1).padStart(2,'0')}`

  const today  = Number(c[todayKey]  ?? 0)
  const week   = Number(c[weekKey]   ?? 0)
  const month  = Number(c[monthKey]  ?? 0)

  function fmtTs(ts: number) {
    return new Date(ts).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
  }

  return (
    <div style={{ padding: '14px 18px', borderTop: '1px solid rgba(255,255,255,0.07)' }}>
      {/* Header */}
      <button
        onClick={() => setOpen(v => !v)}
        style={{ width: '100%', background: 'none', border: 'none', cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          color: '#aaa', padding: 0, marginBottom: open ? 12 : 0 }}>
        <span style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
          🤖 AI Асистент
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 15, fontWeight: 800, color: '#e8e8e8' }}>{total.toLocaleString()}</span>
          <span style={{ fontSize: 13, color: '#555' }}>{open ? '▲' : '▼'}</span>
        </span>
      </button>

      {open && (
        <>
          {/* Period counters */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, marginBottom: 12 }}>
            {[['Днес', today, '#4ade80'], ['Седмица', week, '#60a5fa'], ['Месец', month, '#a78bfa']].map(([label, val, col]) => (
              <div key={String(label)} style={{
                background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)',
                borderRadius: 8, padding: '8px 0', textAlign: 'center',
              }}>
                <div style={{ fontSize: 19, fontWeight: 800, color: String(col), lineHeight: 1 }}>{Number(val)}</div>
                <div style={{ fontSize: 10, color: '#555', marginTop: 3 }}>{String(label)}</div>
              </div>
            ))}
          </div>

          {/* Unique user counts (HyperLogLog estimate) */}
          {stats.users && (stats.users.total > 0 || stats.users.today > 0) && (
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)',
              borderRadius: 8, padding: '8px 12px', marginBottom: 12,
            }}>
              <span style={{ fontSize: 14 }}>👤</span>
              <span style={{ fontSize: 10, color: '#888', flex: 1 }}>Уникални потребители</span>
              {[
                { label: 'Днес',   val: stats.users.today, col: '#4ade80' },
                { label: 'Месец',  val: stats.users.month, col: '#a78bfa' },
                { label: 'Всичко', val: stats.users.total, col: '#60a5fa' },
              ].map(({ label, val, col }) => (
                <div key={label} style={{ textAlign: 'center', minWidth: 40 }}>
                  <div style={{ fontSize: 16, fontWeight: 800, color: col, lineHeight: 1 }}>
                    {val.toLocaleString()}
                  </div>
                  <div style={{ fontSize: 9, color: '#555', marginTop: 2 }}>{label}</div>
                </div>
              ))}
            </div>
          )}

          {/* Outcome breakdown */}
          {total > 0 && (
            <div style={{ display: 'flex', gap: 5, marginBottom: 12 }}>
              {(['intent', 'qa', 'error'] as const).map(out => {
                const n = out === 'intent' ? intents : out === 'qa' ? qa : errors
                const pct = total > 0 ? Math.round(n / total * 100) : 0
                return (
                  <div key={out} style={{
                    flex: 1, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)',
                    borderRadius: 8, padding: '7px 6px', textAlign: 'center',
                  }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: OUTCOME_COLOR[out] }}>{n}</div>
                    <div style={{ fontSize: 9, color: '#555', marginTop: 2 }}>{OUTCOME_LABEL[out]}</div>
                    <div style={{ fontSize: 9, color: '#444' }}>{pct}%</div>
                  </div>
                )
              })}
            </div>
          )}

          {/* Recent log entries */}
          {stats.logs.length === 0 ? (
            <div style={{ fontSize: 12, color: '#555', textAlign: 'center', padding: '10px 0' }}>Няма записи</div>
          ) : (
            <div style={{ fontSize: 11, color: '#888', marginBottom: 6 }}>
              Последни {stats.logs.length} от {stats.logsTotal} записа (90 дни)
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {stats.logs.map((row, i) => (
              <div key={i} style={{
                background: 'rgba(255,255,255,0.025)', border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: 8, padding: '8px 10px',
                borderLeft: `3px solid ${OUTCOME_COLOR[row.out] ?? '#555'}`,
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                  <span style={{ fontSize: 10, fontWeight: 600, color: OUTCOME_COLOR[row.out] ?? '#888' }}>
                    {OUTCOME_LABEL[row.out] ?? row.out}
                    {row.it ? ` · ${row.it}` : ''}
                  </span>
                  <span style={{ fontSize: 10, color: '#444' }}>{fmtTs(row.ts)}</span>
                </div>
                <div style={{ fontSize: 12, color: '#ccc', lineHeight: 1.4, marginBottom: row.a ? 4 : 0,
                  wordBreak: 'break-word' }}>
                  ❓ {row.q || '—'}
                </div>
                {row.a && (
                  <div style={{ fontSize: 11, color: '#888', lineHeight: 1.4, wordBreak: 'break-word' }}>
                    💬 {row.a}
                  </div>
                )}
                {row.er && (
                  <div style={{ fontSize: 11, color: '#f87171', marginTop: 3 }}>⚠ {row.er}</div>
                )}
                <div style={{ fontSize: 10, color: '#333', marginTop: 4 }}>
                  {row.ln && `${row.ln} `}{row.ip && `· ${row.ip}`}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

// ── Event stats panel ────────────────────────────────────────────────────

function EventStats({ events }: { events: RoadEvent[] }) {
  const [cities, setCities] = useState<Record<string, number>>({})
  const [citiesLoading, setCitiesLoading] = useState(false)
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(LS_HIDE_PERMANENT) === '1' } catch { return false }
  })

  // Group by country
  const byCountry: Record<string, number> = {}
  for (const ev of events) {
    const c = countryFromCoords(ev.lat, ev.lng)
    byCountry[c] = (byCountry[c] ?? 0) + 1
  }

  // Group by type
  const byType: Record<string, number> = {}
  for (const ev of events) {
    byType[ev.type] = (byType[ev.type] ?? 0) + 1
  }

  const permanentCount = events.filter((e) => e.permanent).length
  const userCount      = events.filter((e) => !e.permanent).length

  // ── Activity stats ───────────────────────────────────────────────────
  const now   = Date.now()
  const ago24 = now - 24 * 60 * 60 * 1000

  // Today window: 07:00 – 19:00 local time
  const todayStart = new Date(); todayStart.setHours(7,  0, 0, 0)
  const todayEnd   = new Date(); todayEnd.setHours(19, 0, 0, 0)

  const userEvents = events.filter((e) => !e.permanent)

  const last24h  = userEvents.filter((e) => new Date(e.reportedAt).getTime() >= ago24)
  const todayDay = userEvents.filter((e) => {
    const t = new Date(e.reportedAt).getTime()
    return t >= todayStart.getTime() && t <= todayEnd.getTime()
  })

  // Group by country
  function groupByCountry(evs: RoadEvent[]): Record<string, number> {
    const map: Record<string, number> = {}
    for (const e of evs) {
      const c = countryFromCoords(e.lat, e.lng)
      map[c] = (map[c] ?? 0) + 1
    }
    return map
  }

  const today24hByCountry  = groupByCountry(last24h)
  const todayDayByCountry  = groupByCountry(todayDay)

  async function loadCities() {
    if (citiesLoading) return
    setCitiesLoading(true)
    const grouped: Record<string, number> = {}

    // Deduplicate by 0.02° grid (~2km) to minimize API calls
    const seen = new Map<string, { lat: number; lng: number }>()
    for (const ev of events) {
      const key = `${(ev.lat * 50 | 0)},${(ev.lng * 50 | 0)}`
      if (!seen.has(key)) seen.set(key, { lat: ev.lat, lng: ev.lng })
    }

    const cells = Array.from(seen.entries())
    const cellCity: Record<string, string> = {}

    for (const [key, { lat, lng }] of cells) {
      try {
        const r = await fetch(
          `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&zoom=10`,
          { headers: { 'Accept-Language': 'bg,en' } }
        )
        const data = await r.json() as { address?: { city?: string; town?: string; village?: string; county?: string } }
        const city = data.address?.city ?? data.address?.town ?? data.address?.village ?? data.address?.county ?? '—'
        cellCity[key] = city
      } catch {
        cellCity[key] = '—'
      }
      // Nominatim ToS: 1 req/sec
      await new Promise((res) => setTimeout(res, 1100))
    }

    // Map each event to its cell's city
    for (const ev of events) {
      const key  = `${(ev.lat * 50 | 0)},${(ev.lng * 50 | 0)}`
      const city = cellCity[key] ?? '—'
      grouped[city] = (grouped[city] ?? 0) + 1
    }

    setCities(grouped)
    setCitiesLoading(false)
  }

  const sortedCities = Object.entries(cities).sort((a, b) => b[1] - a[1])

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '14px 18px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: '#888', textTransform: 'uppercase', letterSpacing: '0.08em' }}>
          Статистика ({events.length})
        </div>
        <div style={{
          display: 'inline-flex', alignItems: 'center', gap: 5,
          background: 'rgba(227,25,55,0.15)', border: '1px solid rgba(227,25,55,0.4)',
          borderRadius: 20, padding: '2px 10px',
        }}>
          <span style={{ fontSize: 12 }}>📍</span>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#e31937' }}>{permanentCount}</span>
          <span style={{ fontSize: 10, color: '#aaa' }}>служебни</span>
        </div>
      </div>

      {/* ── Activity stats — new user events ── */}
      <div style={{ marginBottom: 14, background: 'rgba(255,255,255,0.03)', borderRadius: 10, padding: '10px 12px', border: '1px solid rgba(255,255,255,0.07)' }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: '#888', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 8 }}>
          Нови потребителски маркери
        </div>

        {/* Row: Днес 7-19ч vs Последните 24ч */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <div style={{ flex: 1, background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.25)', borderRadius: 8, padding: '8px 10px', textAlign: 'center' }}>
            <div style={{ fontSize: 22, fontWeight: 800, color: '#4ade80', lineHeight: 1 }}>{todayDay.length}</div>
            <div style={{ fontSize: 10, color: '#666', marginTop: 3 }}>Днес 7–19ч</div>
          </div>
          <div style={{ flex: 1, background: 'rgba(59,130,246,0.08)', border: '1px solid rgba(59,130,246,0.25)', borderRadius: 8, padding: '8px 10px', textAlign: 'center' }}>
            <div style={{ fontSize: 22, fontWeight: 800, color: '#60a5fa', lineHeight: 1 }}>{last24h.length}</div>
            <div style={{ fontSize: 10, color: '#666', marginTop: 3 }}>Последните 24ч</div>
          </div>
        </div>

        {/* By country — 24h */}
        {last24h.length > 0 && (
          <>
            <div style={{ fontSize: 10, color: '#555', marginBottom: 4 }}>24ч по държава</div>
            {Object.entries(today24hByCountry).sort((a, b) => b[1] - a[1]).map(([c, n]) => (
              <Row key={c} label={c} count={n} total={last24h.length} color="#60a5fa" />
            ))}
          </>
        )}

        {/* By country — today day */}
        {todayDay.length > 0 && (
          <>
            <div style={{ fontSize: 10, color: '#555', marginTop: 8, marginBottom: 4 }}>7–19ч по държава</div>
            {Object.entries(todayDayByCountry).sort((a, b) => b[1] - a[1]).map(([c, n]) => (
              <Row key={c} label={c} count={n} total={todayDay.length} color="#4ade80" />
            ))}
          </>
        )}

        {last24h.length === 0 && (
          <div style={{ fontSize: 12, color: '#555', textAlign: 'center', padding: '4px 0' }}>Няма нови маркери</div>
        )}
      </div>

      {/* Permanent vs user */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        <button
          onClick={() => {
            const next = !hidden
            setHidden(next)
            try { localStorage.setItem(LS_HIDE_PERMANENT, next ? '1' : '0') } catch { /* ignore */ }
          }}
          title={hidden ? 'Покажи служебните маркери на публичната карта' : 'Скрий служебните маркери от публичната карта'}
          style={{
            flex: 1,
            background: hidden ? 'rgba(255,255,255,0.06)' : 'rgba(227,25,55,0.12)',
            border: `1px solid ${hidden ? 'rgba(255,255,255,0.15)' : 'rgba(227,25,55,0.35)'}`,
            borderRadius: 8, padding: '8px 10px', textAlign: 'center',
            cursor: 'pointer', transition: 'background 0.15s ease, border-color 0.15s ease',
          }}
        >
          <div style={{ fontSize: 18, fontWeight: 700, color: hidden ? '#666' : '#e31937' }}>{permanentCount}</div>
          <div style={{ fontSize: 10, color: hidden ? '#555' : '#888', marginTop: 2 }}>
            {hidden ? '🙈 Служебни' : '👁 Служебни'}
          </div>
        </button>
        <div style={{ flex: 1, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 8, padding: '8px 10px', textAlign: 'center' }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#fff' }}>{userCount}</div>
          <div style={{ fontSize: 10, color: '#888', marginTop: 2 }}>Потребителски</div>
        </div>
      </div>

      {/* By country */}
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>По държава</div>
        {Object.entries(byCountry).map(([c, n]) => (
          <Row key={c} label={c} count={n} total={events.length} />
        ))}
      </div>

      {/* By type */}
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: '#666', marginBottom: 6 }}>По тип</div>
        {Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => (
          <Row key={t} label={EVENT_LABELS[t as EventType] ?? t} count={n} total={events.length} />
        ))}
      </div>

      {/* By city — lazy */}
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <div style={{ fontSize: 11, color: '#666' }}>По град</div>
          {sortedCities.length === 0 && !citiesLoading && (
            <button
              onClick={() => { void loadCities() }}
              style={{ fontSize: 11, padding: '2px 8px', borderRadius: 5, border: '1px solid rgba(255,255,255,0.15)', background: 'rgba(255,255,255,0.06)', color: '#aaa', cursor: 'pointer' }}>
              Зареди
            </button>
          )}
          {citiesLoading && <span style={{ fontSize: 11, color: '#666' }}>Зарежда се…</span>}
        </div>
        {sortedCities.map(([city, n]) => (
          <Row key={city} label={city} count={n} total={events.length} />
        ))}
      </div>
    </div>
  )
}

function Row({ label, count, total, color = '#e31937' }: { label: string; count: number; total: number; color?: string }) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0
  return (
    <div style={{ marginBottom: 5 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
        <span style={{ fontSize: 12, color: '#ccc' }}>{label}</span>
        <span style={{ fontSize: 12, color: '#888' }}>{count}</span>
      </div>
      <div style={{ height: 4, borderRadius: 2, background: 'rgba(255,255,255,0.07)' }}>
        <div style={{ height: '100%', width: `${pct}%`, borderRadius: 2, background: color, transition: 'width 0.3s ease' }} />
      </div>
    </div>
  )
}

// ── Teslanav scan zones (from waze-police-sync/sync.mjs) ─────────────────
// dlat/dlon = half-size of the coverage rectangle in degrees.
// Sizes based on zoom-13 viewport (~17km×8.5km) + spoke extensions:
//   standard (4 spokes 0.7×): ~20km radius → dlat 0.18 dlon 0.26
//   wide     (8 spokes 0.7×): ~25km radius → dlat 0.22 dlon 0.32
//   priority (12 spokes 2×) : ~30km radius → dlat 0.27 dlon 0.40
const TESLANAV_ZONES: { name: string; lat: number; lon: number; country: 'BG' | 'NL' | 'DE' | 'BE'; dlat: number; dlon: number }[] = [
  // ── BG cities (priority) ──
  { name: 'Varna-C',   lat: 43.2080, lon: 27.8850, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Varna-W',   lat: 43.2200, lon: 27.5800, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Varna-S',   lat: 43.0470, lon: 27.5850, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Burgas',    lat: 42.5048, lon: 27.4626, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Plovdiv',     lat: 42.1354, lon: 24.7453, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Blagoevgrad', lat: 42.1577, lon: 23.1219, country: 'BG', dlat: 0.27, dlon: 0.40 },
  { name: 'Sofia-NW',  lat: 43.0700, lon: 23.2300, country: 'BG', dlat: 0.22, dlon: 0.32 },
  { name: 'Sofia-SE',  lat: 42.6550, lon: 23.5110, country: 'BG', dlat: 0.22, dlon: 0.32 },
  { name: 'Sofia-SW',    lat: 42.6550, lon: 22.8140, country: 'BG', dlat: 0.22, dlon: 0.32 },
  { name: 'Yambol-Sliven', lat: 42.5856, lon: 26.4163, country: 'BG', dlat: 0.22, dlon: 0.32 },
  { name: 'Ruse',      lat: 43.8086, lon: 26.0307, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'Dobrich',   lat: 43.6446, lon: 27.8273, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'Shumen',    lat: 43.2712, lon: 26.9361, country: 'BG', dlat: 0.18, dlon: 0.26 },
  // ── A2 Hemus corridor ──
  { name: 'A2-Targovishte', lat: 43.2510, lon: 26.4420, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-V.Tarnovo',   lat: 43.0757, lon: 25.6172, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Sevlievo',    lat: 43.0260, lon: 25.1030, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Yablanitsa',  lat: 43.0240, lon: 24.1120, country: 'BG', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Vitinya',     lat: 42.8840, lon: 23.5700, country: 'BG', dlat: 0.18, dlon: 0.26 },
  // ── Netherlands ──
  { name: 'Amsterdam',      lat: 52.3676, lon:  4.9041, country: 'NL', dlat: 0.22, dlon: 0.32 },
  { name: 'Rotterdam',      lat: 51.9244, lon:  4.4777, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'Den Haag',       lat: 52.0705, lon:  4.3007, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Utrecht',     lat: 52.0907, lon:  5.1214, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Vianen',      lat: 51.9900, lon:  5.0950, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Geldermalsen',lat: 51.8800, lon:  5.2600, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Zaltbommel',  lat: 51.8120, lon:  5.2460, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Den Bosch',   lat: 51.6978, lon:  5.3037, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'A2-Boxtel',      lat: 51.5600, lon:  5.3300, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'Eindhoven',      lat: 51.4416, lon:  5.4697, country: 'NL', dlat: 0.18, dlon: 0.26 },
  { name: 'Düsseldorf',     lat: 51.2277, lon:  6.7735, country: 'NL', dlat: 0.22, dlon: 0.32 },
  // ── Germany ──
  { name: 'Berlin',    lat: 52.5200, lon: 13.4050, country: 'DE', dlat: 0.22, dlon: 0.32 },
  { name: 'Hamburg',   lat: 53.5511, lon:  9.9937, country: 'DE', dlat: 0.22, dlon: 0.32 },
  { name: 'München',   lat: 48.1351, lon: 11.5820, country: 'DE', dlat: 0.22, dlon: 0.32 },
  { name: 'Köln',      lat: 50.9333, lon:  6.9600, country: 'DE', dlat: 0.18, dlon: 0.26 },
  { name: 'Frankfurt', lat: 50.1109, lon:  8.6821, country: 'DE', dlat: 0.18, dlon: 0.26 },
  { name: 'Stuttgart', lat: 48.7758, lon:  9.1829, country: 'DE', dlat: 0.18, dlon: 0.26 },
  { name: 'Dortmund',  lat: 51.5136, lon:  7.4653, country: 'DE', dlat: 0.18, dlon: 0.26 },
  { name: 'Leipzig',   lat: 51.3397, lon: 12.3731, country: 'DE', dlat: 0.18, dlon: 0.26 },
  { name: 'Dresden',   lat: 51.0504, lon: 13.7373, country: 'DE', dlat: 0.18, dlon: 0.26 },
  // ── Belgium ──
  { name: 'Brussels',    lat: 50.8503, lon: 4.3517, country: 'BE', dlat: 0.22, dlon: 0.32 },
  { name: 'Antwerp',     lat: 51.2194, lon: 4.4025, country: 'BE', dlat: 0.22, dlon: 0.32 },
  { name: 'Ghent',       lat: 51.0543, lon: 3.7174, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Liège',       lat: 50.6326, lon: 5.5797, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Charleroi',   lat: 50.4114, lon: 4.4447, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Bruges',      lat: 51.2093, lon: 3.2247, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Leuven',      lat: 50.8798, lon: 4.7005, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Namur',       lat: 50.4674, lon: 4.8720, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'Mechelen',    lat: 51.0259, lon: 4.4776, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'E19 Mechelen',lat: 51.1200, lon: 4.4600, country: 'BE', dlat: 0.18, dlon: 0.26 },
  { name: 'E40 Aalst',   lat: 50.9400, lon: 4.0400, country: 'BE', dlat: 0.18, dlon: 0.26 },
]

const COVERAGE_COLOR: Record<'BG' | 'NL' | 'DE' | 'BE', string> = {
  BG: '#e31937',
  NL: '#FF8C00',
  DE: '#F5C518',
  BE: '#3B82F6',
}

// ── Leaflet map component ────────────────────────────────────────────────

interface AdminMapProps {
  events:           RoadEvent[]
  userStations:     UserStation[]
  comments:         StationComment[]
  meetups:          AdminMeetup[]
  visitors:         VisitorInfo[]
  addMode:          boolean
  showCoverage:     boolean
  showSections:     boolean
  editingEventId:   string | null
  onMapClick:       (lat: number, lng: number) => void
  onDelete:         (id: string) => void
  onEdit:           (event: RoadEvent) => void
  onApproveStation: (id: string) => void
  onRejectStation:  (id: string) => void
  onDeleteMeetup:   (id: string) => void
}

function AdminMap({ events, userStations, comments, meetups, visitors, addMode, showCoverage, showSections, editingEventId, onMapClick, onDelete, onEdit, onApproveStation, onRejectStation, onDeleteMeetup }: AdminMapProps) {
  const containerRef        = useRef<HTMLDivElement>(null)
  const mapRef              = useRef<L.Map | null>(null)
  const markersRef          = useRef<Map<string, L.Marker>>(new Map())
  const markerRevisionRef   = useRef<Map<string, string>>(new Map())
  const stationMarkersRef   = useRef<Map<string, L.Marker>>(new Map())
  const commentMarkersRef   = useRef<Map<string, L.Marker>>(new Map())
  const meetupMarkersRef    = useRef<Map<string, L.Marker>>(new Map())
  const visitorLayerRef     = useRef<L.CircleMarker[]>([])
  const coverageLayersRef   = useRef<L.Layer[]>([])
  const sectionsLayerRef    = useRef<L.Layer[]>([])
  const liveWazeMarkersRef  = useRef<L.Marker[]>([])
  const visitorsRef         = useRef<VisitorInfo[]>(visitors)
  const [mapReady, setMapReady] = useState(false)
  const addModeRef          = useRef(addMode)
  const onClickRef          = useRef(onMapClick)
  const onDeleteRef         = useRef(onDelete)
  const onEditRef           = useRef(onEdit)
  const onApproveStationRef = useRef(onApproveStation)
  const onRejectStationRef  = useRef(onRejectStation)
  const onDeleteMeetupRef   = useRef(onDeleteMeetup)

  // Keep refs in sync (avoids stale closures in Leaflet handlers)
  visitorsRef.current         = visitors
  addModeRef.current          = addMode
  onClickRef.current          = onMapClick
  onDeleteRef.current         = onDelete
  onEditRef.current           = onEdit
  onApproveStationRef.current = onApproveStation
  onRejectStationRef.current  = onRejectStation
  onDeleteMeetupRef.current   = onDeleteMeetup

  // Init map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      const map = L.map(containerRef.current!, {
        center: [42.73, 25.5],
        zoom: 8,
        zoomControl: true,
      })

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap',
        maxZoom: 19,
      }).addTo(map)

      map.on('click', (e: L.LeafletMouseEvent) => {
        if (!addModeRef.current) return
        onClickRef.current(e.latlng.lat, e.latlng.lng)
      })

      mapRef.current = map
      setMapReady(true)
    })

    return () => {
      mapRef.current?.remove()
      mapRef.current = null
      markersRef.current.clear()
      stationMarkersRef.current.clear()
      commentMarkersRef.current.clear()
      visitorLayerRef.current.forEach((m) => m.remove())
      visitorLayerRef.current = []
      sectionsLayerRef.current.forEach((l) => l.remove())
      sectionsLayerRef.current = []
      liveWazeMarkersRef.current.forEach((m) => m.remove())
      liveWazeMarkersRef.current = []
    }
  }, [])

  // Live Waze markers (purple, read-only) — auto-load on ready, refresh on moveend + every 60s
  useEffect(() => {
    if (!mapReady) return
    const map = mapRef.current
    if (!map) return

    function fetchWaze() {
      void import('leaflet').then((Lm) => {
        const L = Lm.default
        const b = map!.getBounds()
        const bbox = `${b.getSouth()},${b.getWest()},${b.getNorth()},${b.getEast()}`
        fetch(`/api/waze?bbox=${bbox}`)
          .then((r) => r.ok ? r.json() as Promise<{ events: RoadEvent[] }> : null)
          .then((data) => {
            if (!data?.events) return
            liveWazeMarkersRef.current.forEach((m) => m.remove())
            liveWazeMarkersRef.current = []
            for (const ev of data.events) {
              const icon = L.divIcon({
                className: '',
                html: `<div style="
                  width:28px;height:28px;border-radius:50%;
                  background:rgba(168,85,247,0.2);border:2px solid #a855f7;
                  display:flex;align-items:center;justify-content:center;
                  font-size:14px;line-height:1;
                  box-shadow:0 2px 8px rgba(168,85,247,0.5);
                ">${eventEmoji(ev.type)}</div>`,
                iconSize: [28, 28], iconAnchor: [14, 14],
              })
              const marker = L.marker([ev.lat, ev.lng], { icon }).addTo(map!)
              const street = ev.description?.startsWith('wazesync:') ? ev.description.slice(9) : (ev.description ?? '')
              marker.bindPopup(
                `<div style="min-width:140px">
                  <div style="font-weight:800;margin-bottom:4px;color:#a855f7">🟣 Waze Live</div>
                  <div style="font-size:12px;color:#555">${ev.type}${street ? ` · ${street}` : ''}</div>
                  <div style="font-size:11px;color:#888;margin-top:3px">${new Date(ev.reportedAt).toLocaleString('bg-BG', { timeStyle: 'short' })}</div>
                  <div style="font-size:10px;color:#666;margin-top:2px">Не се записва в Redis</div>
                </div>`, { maxWidth: 200 })
              liveWazeMarkersRef.current.push(marker)
            }
          })
          .catch(() => {})
      })
    }

    fetchWaze()
    map.on('moveend', fetchWaze)
    const iv = setInterval(fetchWaze, 60_000)
    return () => {
      map.off('moveend', fetchWaze)
      clearInterval(iv)
    }
  }, [mapReady])

  // Sync cursor style when addMode changes
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    el.style.cursor = addMode ? 'crosshair' : ''
  }, [addMode])

  // Teslanav coverage overlay
  useEffect(() => {
    if (!mapReady) return
    const map = mapRef.current
    if (!map) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      // Remove existing coverage layers
      coverageLayersRef.current.forEach((l) => l.remove())
      coverageLayersRef.current = []

      if (!showCoverage) return

      TESLANAV_ZONES.forEach((z) => {
        const color = COVERAGE_COLOR[z.country]
        const bounds: L.LatLngBoundsLiteral = [
          [z.lat - z.dlat, z.lon - z.dlon],
          [z.lat + z.dlat, z.lon + z.dlon],
        ]
        const rect = L.rectangle(bounds, {
          color,
          weight: 1.5,
          opacity: 0.7,
          fillColor: color,
          fillOpacity: 0.08,
          dashArray: '4 4',
          interactive: true,
        })
        rect.bindTooltip(`<b>${z.name}</b><br/>${z.country}`, { sticky: true, opacity: 0.9 })
        rect.addTo(map)

        const dot = L.circleMarker([z.lat, z.lon], {
          radius: 4,
          color,
          fillColor: color,
          fillOpacity: 0.9,
          weight: 1.5,
          interactive: false,
        })
        dot.addTo(map)

        coverageLayersRef.current.push(rect, dot)
      })
    })
  }, [mapReady, showCoverage])

  // Speed sections overlay
  useEffect(() => {
    if (!mapReady) return
    const map = mapRef.current
    if (!map) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      sectionsLayerRef.current.forEach((l) => l.remove())
      sectionsLayerRef.current = []

      if (!showSections) return

      // Color by road type
      const roadColor = (road: string): string => {
        if (road.startsWith('А1') || road.startsWith('А4')) return '#e31937'
        if (road.startsWith('АМ Хемус'))  return '#3b82f6'
        if (road.startsWith('АМ Струма')) return '#22c55e'
        if (road.startsWith('АМ Европа')) return '#a855f7'
        if (road.startsWith('Път І-8'))   return '#f97316'
        if (road.startsWith('Път І'))     return '#f59e0b'
        return '#94a3b8'
      }

      // Draw each section: polyline + start/end dots
      // Only draw forward direction to avoid duplicate lines
      const drawn = new Set<string>()
      for (const sec of SPEED_SECTIONS) {
        const key = [sec.startLat, sec.startLng, sec.endLat, sec.endLng]
          .map(n => n.toFixed(5)).join('|')
        const keyRev = [sec.endLat, sec.endLng, sec.startLat, sec.startLng]
          .map(n => n.toFixed(5)).join('|')
        if (drawn.has(keyRev)) continue  // already drew the opposite direction
        drawn.add(key)

        const col = roadColor(sec.road)
        const lkm = (sec.lengthM / 1000).toFixed(1)

        const line = L.polyline(
          [[sec.startLat, sec.startLng], [sec.endLat, sec.endLng]],
          { color: col, weight: 4, opacity: 0.75 }
        )
        line.bindTooltip(
          `<b>${sec.road}</b><br/>${sec.name}<br/>${lkm} km · ${sec.limitKmh} km/h`,
          { sticky: true, opacity: 0.95 }
        )
        line.addTo(map)
        sectionsLayerRef.current.push(line)

        // Start dot
        const dotStart = L.circleMarker([sec.startLat, sec.startLng], {
          radius: 5, color: col, fillColor: '#fff', fillOpacity: 1, weight: 2.5, interactive: false,
        })
        dotStart.addTo(map)

        // End dot
        const dotEnd = L.circleMarker([sec.endLat, sec.endLng], {
          radius: 5, color: col, fillColor: col, fillOpacity: 0.9, weight: 2, interactive: false,
        })
        dotEnd.addTo(map)

        sectionsLayerRef.current.push(dotStart, dotEnd)
      }
    })
  }, [mapReady, showSections])

  // Sync markers when events change — revision tracking so edits re-render
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      const currentIds = new Set(events.map((e) => e.id))

      // Remove stale markers
      for (const [id, marker] of markersRef.current) {
        if (!currentIds.has(id)) {
          marker.remove()
          markersRef.current.delete(id)
          markerRevisionRef.current.delete(id)
        }
      }

      // Add / update markers
      for (const ev of events) {
        const revision = `${ev.type}|${ev.lat}|${ev.lng}|${String(ev.permanent)}|${ev.source ?? ''}`
        if (markerRevisionRef.current.get(ev.id) === revision) continue

        // Remove existing marker so we can re-create it with updated data
        const existing = markersRef.current.get(ev.id)
        if (existing) { existing.remove(); markersRef.current.delete(ev.id) }

        const isEditing = editingEventId === ev.id
        const circleColor  = ev.source === 'waze-api' ? '#22c55e' : ev.source === 'playwright' ? '#f97316' : '#e31937'
        const circleBg     = ev.source === 'waze-api' ? 'rgba(34,197,94,0.18)' : ev.source === 'playwright' ? 'rgba(249,115,22,0.18)' : 'rgba(227,25,55,0.18)'
        const circleShadow = ev.source === 'waze-api' ? 'rgba(34,197,94,0.5)'  : ev.source === 'playwright' ? 'rgba(249,115,22,0.5)'  : 'rgba(227,25,55,0.5)'
        const icon = L.divIcon({
          className: '',
          html: ev.permanent
            ? `<div style="
                width:34px;height:34px;border-radius:50%;
                background:${circleBg};border:${isEditing ? '3px solid #facc15' : `2.5px solid ${circleColor}`};
                display:flex;align-items:center;justify-content:center;
                font-size:17px;line-height:1;cursor:pointer;
                box-shadow:0 2px 8px ${isEditing ? 'rgba(250,204,21,0.7)' : circleShadow};
              ">${eventEmoji(ev.type)}</div>`
            : `<div style="
                font-size:24px;line-height:1;
                filter:drop-shadow(0 1px 3px rgba(0,0,0,0.8));
                cursor:pointer;
                outline:${isEditing ? '2px solid #facc15' : 'none'};
                border-radius:4px;
              ">${eventEmoji(ev.type)}</div>`,
          iconSize:   [34, 34],
          iconAnchor: [17, 17],
        })

        const marker = L.marker([ev.lat, ev.lng], { icon }).addTo(map)

        marker.bindPopup(buildPopup(ev), { maxWidth: 240 })
        marker.on('popupopen', () => {
          document.getElementById(`del-${ev.id}`)?.addEventListener('click', () => {
            marker.closePopup()
            onDeleteRef.current(ev.id)
          })
          document.getElementById(`edit-${ev.id}`)?.addEventListener('click', () => {
            marker.closePopup()
            onEditRef.current(ev)
          })
        })

        markersRef.current.set(ev.id, marker)
        markerRevisionRef.current.set(ev.id, revision)
      }
    })
  }, [events, editingEventId])

  // Community event (meetup) markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    void import('leaflet').then((Lm) => {
      const L = Lm.default
      const ids = new Set(meetups.map((m) => m.id))
      for (const [id, marker] of meetupMarkersRef.current) {
        if (!ids.has(id)) { marker.remove(); meetupMarkersRef.current.delete(id) }
      }
      for (const m of meetups) {
        if (meetupMarkersRef.current.has(m.id) || m.lat == null || m.lng == null) continue
        const icon = L.divIcon({
          className: '',
          html: `<div style="width:30px;height:30px;border-radius:50%;
            background:#6366f1;border:2px solid rgba(255,255,255,0.9);
            display:flex;align-items:center;justify-content:center;font-size:15px;
            box-shadow:0 2px 8px rgba(99,102,241,0.6);cursor:pointer;">📅</div>`,
          iconSize: [30, 30], iconAnchor: [15, 15],
        })
        const marker = L.marker([m.lat, m.lng], { icon }).addTo(map)
        const esc = (s: string) => String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] ?? c))
        const when = new Date(m.date).toLocaleString('bg-BG', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
        marker.bindPopup(
          `<div style="min-width:170px">
            <div style="font-weight:800;margin-bottom:4px">📅 ${esc(m.title)}</div>
            <div style="font-size:12px;color:#555">${esc(when)}</div>
            ${m.organizer ? `<div style="font-size:12px;color:#555">👤 ${esc(m.organizer)}</div>` : ''}
            ${m.organizerPhone ? `<div style="font-size:12px;color:#555">📞 ${esc(m.organizerPhone)}</div>` : ''}
            <button id="delm-${m.id}" style="margin-top:8px;background:#ef4444;color:#fff;border:none;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer">Изтрий</button>
          </div>`, { maxWidth: 240 })
        marker.on('popupopen', () => {
          document.getElementById(`delm-${m.id}`)?.addEventListener('click', () => {
            marker.closePopup(); onDeleteMeetupRef.current(m.id)
          })
        })
        meetupMarkersRef.current.set(m.id, marker)
      }
    })
  }, [meetups])

  // Sync user-station markers (orange circles)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      const currentIds = new Set(userStations.map((s) => s.id))

      // Remove stale station markers
      for (const [id, marker] of stationMarkersRef.current) {
        if (!currentIds.has(id)) {
          marker.remove()
          stationMarkersRef.current.delete(id)
        }
      }

      // Add / update markers
      for (const s of userStations) {
        // Remove existing to re-render with latest approval status
        const existing = stationMarkersRef.current.get(s.id)
        if (existing) { existing.remove(); stationMarkersRef.current.delete(s.id) }

        const isPending = s.approvalStatus === 'pending'
        const icon = L.divIcon({
          className: '',
          html: `<div style="
            width:34px;height:34px;border-radius:50%;
            background:${isPending ? 'rgba(251,146,60,0.18)' : 'rgba(251,146,60,0.35)'};
            border:2.5px solid #f97316;
            display:flex;align-items:center;justify-content:center;
            font-size:17px;line-height:1;cursor:pointer;
            box-shadow:0 2px 8px rgba(249,115,22,0.5);
          ">⚡</div>`,
          iconSize:   [34, 34],
          iconAnchor: [17, 17],
        })

        const marker = L.marker([s.lat, s.lng], { icon }).addTo(map)

        const connStr = s.connectors.length
          ? s.connectors.map((c) => `${c.type}${c.powerKw ? ` ${c.powerKw}kW` : ''} ×${c.count}`).join(', ')
          : '—'
        const statusColor = isPending ? '#fb923c' : '#4ade80'
        const statusLabel = isPending ? 'НЕОДОБРЕНА' : 'ОДОБРЕНА'
        const date = new Date(s.submittedAt).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })

        const popupHtml = `
          <div style="font-family:system-ui,sans-serif;font-size:13px;min-width:190px;">
            <div style="font-weight:700;font-size:15px;margin-bottom:4px;">${s.name}</div>
            <div style="color:#888;font-size:11px;margin-bottom:4px;">${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}</div>
            <div style="font-size:11px;color:#94a3b8;margin-bottom:4px;">${connStr}</div>
            <div style="margin-bottom:8px;">
              <span style="font-size:10px;font-weight:700;padding:2px 7px;border-radius:8px;
                background:${statusColor}22;color:${statusColor};border:1px solid ${statusColor}55;">
                ${statusLabel}
              </span>
            </div>
            <div style="color:#666;font-size:10px;margin-bottom:10px;">${date}</div>
            <div style="display:flex;gap:6px;">
              ${isPending ? `<button id="approve-${s.id}" style="flex:1;padding:6px 0;border-radius:7px;
                background:#22c55e22;border:1px solid #22c55e55;color:#4ade80;
                font-size:12px;font-weight:700;cursor:pointer;">✅ Одобри</button>` : ''}
              <button id="reject-${s.id}" style="flex:1;padding:6px 0;border-radius:7px;
                background:#ef444422;border:1px solid #f8717155;color:#f87171;
                font-size:12px;font-weight:700;cursor:pointer;">🗑 Изтрий</button>
            </div>
          </div>`

        marker.bindPopup(popupHtml, { maxWidth: 240 })
        marker.on('popupopen', () => {
          document.getElementById(`approve-${s.id}`)?.addEventListener('click', () => {
            marker.closePopup()
            onApproveStationRef.current(s.id)
          })
          document.getElementById(`reject-${s.id}`)?.addEventListener('click', () => {
            marker.closePopup()
            onRejectStationRef.current(s.id)
          })
        })

        stationMarkersRef.current.set(s.id, marker)
      }
    })
  }, [userStations])

  // Sync comment markers (teal speech-bubble circles, grouped by station)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    void import('leaflet').then((Lm) => {
      const L = Lm.default

      // Group comments by stationId
      const byStation = new Map<string, StationComment[]>()
      for (const c of comments) {
        const arr = byStation.get(c.stationId) ?? []
        arr.push(c)
        byStation.set(c.stationId, arr)
      }

      // Remove markers for stations that no longer have comments
      for (const [sid, marker] of commentMarkersRef.current) {
        if (!byStation.has(sid)) { marker.remove(); commentMarkersRef.current.delete(sid) }
      }

      // Add / refresh one marker per station
      for (const [sid, stComments] of byStation) {
        const existing = commentMarkersRef.current.get(sid)
        if (existing) { existing.remove(); commentMarkersRef.current.delete(sid) }

        const first = stComments[0]!
        const count = stComments.length

        const icon = L.divIcon({
          className: '',
          html: `<div style="
            width:34px;height:34px;border-radius:50%;
            background:rgba(20,184,166,0.2);border:2.5px solid #14b8a6;
            display:flex;align-items:center;justify-content:center;
            font-size:15px;line-height:1;cursor:pointer;
            box-shadow:0 2px 8px rgba(20,184,166,0.5);
            position:relative;
          ">
            💬
            ${count > 1 ? `<span style="position:absolute;top:-4px;right:-4px;background:#14b8a6;color:#fff;border-radius:99px;font-size:9px;font-weight:800;padding:1px 4px;line-height:1.4;">${count}</span>` : ''}
          </div>`,
          iconSize:   [34, 34],
          iconAnchor: [17, 17],
        })

        const commentsHtml = stComments.map((c) => {
          const date = new Date(c.submittedAt).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
          return `<div style="padding:8px 0;border-bottom:1px solid #f0f0f0;">
            <div style="font-size:13px;margin-bottom:3px;">${c.text.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>
            <div style="font-size:10px;color:#999;">${date}</div>
          </div>`
        }).join('')

        const popupHtml = `
          <div style="font-family:system-ui,sans-serif;min-width:210px;max-width:260px;">
            <div style="font-weight:700;font-size:14px;margin-bottom:2px;color:#0f766e;">💬 ${first.stationName}</div>
            <div style="font-size:10px;color:#999;margin-bottom:8px;">${first.lat.toFixed(5)}, ${first.lng.toFixed(5)}</div>
            <div style="max-height:240px;overflow-y:auto;">${commentsHtml}</div>
          </div>`

        const marker = L.marker([first.lat, first.lng], { icon }).addTo(map)
        marker.bindPopup(popupHtml, { maxWidth: 280 })
        commentMarkersRef.current.set(sid, marker)
      }
    })
  }, [comments])

  // Visitor dots layer — light green (online) / dark green (recent offline)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    void import('leaflet').then((Lm) => {
      const L = Lm.default
      // Remove all previous visitor dots
      visitorLayerRef.current.forEach((m) => m.remove())
      visitorLayerRef.current = []
      // Use ref so we always have the latest data even if map init races visitor fetch
      const current = visitorsRef.current
      for (const v of current) {
        const isOnline   = v.online
        const color      = isOnline ? '#86efac' : '#4ade80'
        const fillColor  = isOnline ? '#86efac' : '#166534'
        const fillOpacity = isOnline ? 0.7 : 0.5
        const radius     = isOnline ? 8 : 6
        const dot = L.circleMarker([v.lat, v.lng], {
          radius,
          color,
          fillColor,
          fillOpacity,
          weight:      isOnline ? 2 : 1.5,
          opacity:     1,
          pane:        'markerPane',  // above tiles and polylines
        }).addTo(map)
        dot.bindTooltip(
          `${COUNTRY_FLAGS[v.country.toUpperCase()] ?? v.country} · ${isOnline ? '🟢 Online' : '🔵 24ч'}`,
          { direction: 'top', offset: [0, -4], permanent: false }
        )
        visitorLayerRef.current.push(dot)
      }
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visitors, mapReady])

  return <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
}

// ── User-submitted stations panel ────────────────────────────────────────

function MeetupsPanel({ meetups, onDelete, onEdit, onApprove, onNotify }: {
  meetups:  AdminMeetup[]
  onDelete: (id: string) => void
  onEdit:   (m: AdminMeetup) => void
  onApprove:(id: string, approve: boolean) => void
  onNotify: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  function copyLink(id: string) {
    const url = `https://tesradar.tech/?meetup=${id}`
    const write = navigator.clipboard?.writeText
      ? navigator.clipboard.writeText(url)
      : new Promise<void>((resolve) => {
          const el = document.createElement('textarea')
          el.value = url; el.style.position = 'fixed'; el.style.opacity = '0'
          document.body.appendChild(el); el.focus(); el.select()
          document.execCommand('copy'); document.body.removeChild(el)
          resolve()
        })
    void write.then(() => {
      setCopiedId(id)
      setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 2500)
    })
  }

  return (
    <div style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          width: '100%', padding: '12px 18px', background: 'none', border: 'none',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          color: '#e2e8f0', cursor: 'pointer', fontSize: 13, fontWeight: 600,
        }}
      >
        <span>📅 Събития ({meetups.length}{meetups.filter(m => !m.approved).length > 0 ? ` · ${meetups.filter(m => !m.approved).length} чакат` : ''})</span>
        <span style={{ color: '#666', fontSize: 12 }}>{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          {meetups.length === 0 && (
            <div style={{ fontSize: 12, color: '#555', padding: '8px 4px' }}>Няма събития</div>
          )}
          {meetups.map((m) => (
            <div key={m.id} style={{ background: 'rgba(255,255,255,0.03)', border: `1px solid ${m.approved ? 'rgba(34,197,94,0.25)' : 'rgba(255,255,255,0.07)'}`, borderRadius: 8, padding: '10px 12px', marginBottom: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 700, color: '#e2e8f0', fontSize: 13, flex: 1, minWidth: 0 }}>{m.title}</span>
                {/* Approve toggle */}
                {m.approved ? (
                  <button onClick={() => onApprove(m.id, false)} style={{ background: 'rgba(34,197,94,0.15)', color: '#4ade80', border: '1px solid rgba(34,197,94,0.4)', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>✅ Одобрено</button>
                ) : (
                  <button onClick={() => onApprove(m.id, true)} style={{ background: 'rgba(251,191,36,0.15)', color: '#fbbf24', border: '1px solid rgba(251,191,36,0.4)', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>⏳ Одобри</button>
                )}
                {/* Notify button — only when approved and not yet notified */}
                {m.approved && !m.notified && (
                  <button onClick={() => onNotify(m.id)} style={{ background: 'rgba(139,66,255,0.15)', color: '#a78bfa', border: '1px solid rgba(139,66,255,0.4)', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>📧 Уведоми</button>
                )}
                {m.notified && (
                  <span style={{ background: 'rgba(139,66,255,0.10)', color: '#7c3aed', border: '1px solid rgba(139,66,255,0.3)', borderRadius: 6, padding: '2px 8px', fontSize: 11, flexShrink: 0 }}>📨 Уведомено</span>
                )}
                <button onClick={() => onEdit(m)} style={{ background: 'rgba(99,102,241,0.15)', color: '#a5b4fc', border: '1px solid rgba(99,102,241,0.4)', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>✏️ Редактирай</button>
                <button onClick={() => onDelete(m.id)} style={{ background: 'rgba(239,68,68,0.15)', color: '#f87171', border: '1px solid rgba(239,68,68,0.4)', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}>Изтрий</button>
              </div>
              <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
                🕒 {new Date(m.date).toLocaleString('bg-BG', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                {m.recurrence && m.recurrence !== 'none' ? ` · 🔁 ${RECURRENCE_LABELS[m.recurrence]}` : ''}
                {m.organizer ? ` · 👤 ${m.organizer}` : ''}
                {` · 🔔 ${m.followers?.length ?? 0}`}
                {(m.attendees?.length ?? 0) > 0  ? ` · ✅ ${m.attendees.length}` : ''}
                {(m.interested?.length ?? 0) > 0 ? ` · ⭐ ${m.interested.length}` : ''}
              </div>
              {m.description && (
                <div style={{ fontSize: 11, color: '#64748b', marginTop: 2, fontStyle: 'italic' }}>"{m.description}"</div>
              )}
              {(m.organizerPhone || m.organizerEmail || m.facebook) && (
                <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                  {m.organizerPhone ? `📞 ${m.organizerPhone}  ` : ''}
                  {m.organizerEmail ? `✉️ ${m.organizerEmail}  ` : ''}
                  {m.facebook ? `f ${m.facebook}` : ''}
                </div>
              )}
              {/* Shareable link */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
                <div style={{ flex: 1, fontSize: 10, color: '#475569', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  tesradar.tech/?meetup={m.id.slice(0, 8)}…
                </div>
                <button
                  onClick={() => copyLink(m.id)}
                  style={{
                    flexShrink: 0, padding: '3px 10px', borderRadius: 6, cursor: 'pointer',
                    fontSize: 11, fontWeight: 600,
                    background: copiedId === m.id ? 'rgba(34,197,94,0.15)' : 'rgba(99,102,241,0.12)',
                    border: `1px solid ${copiedId === m.id ? 'rgba(34,197,94,0.4)' : 'rgba(99,102,241,0.35)'}`,
                    color: copiedId === m.id ? '#4ade80' : '#a5b4fc',
                  }}
                >
                  {copiedId === m.id ? '✅ Копирано' : '🔗 Копирай линк'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function UserStationsPanel({
  stations, onApprove, onReject,
}: {
  stations:  UserStation[]
  onApprove: (id: string) => void
  onReject:  (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const pending  = stations.filter((s) => s.approvalStatus === 'pending')
  const approved = stations.filter((s) => s.approvalStatus === 'approved')

  return (
    <div style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          width: '100%', padding: '12px 18px', background: 'none', border: 'none',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          color: '#e2e8f0', cursor: 'pointer', fontSize: 13, fontWeight: 600,
        }}
      >
        <span>⚡ Потребителски станции</span>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {pending.length > 0 && (
            <span style={{
              background: 'rgba(168,85,247,0.22)', color: '#d8b4fe',
              borderRadius: 99, padding: '1px 8px', fontSize: 11, fontWeight: 700,
            }}>
              {pending.length} нови
            </span>
          )}
          <span style={{ color: '#666', fontSize: 12 }}>{open ? '▲' : '▼'}</span>
        </span>
      </button>

      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          {stations.length === 0 && (
            <div style={{ fontSize: 12, color: '#555', padding: '8px 4px' }}>Няма подадени станции</div>
          )}
          {stations.map((s) => (
            <div key={s.id} style={{
              padding: '10px 0',
              borderTop: '1px solid rgba(255,255,255,0.06)',
            }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: '#e2e8f0', marginBottom: 2 }}>
                    {s.name}
                  </div>
                  <div style={{ fontSize: 11, color: '#64748b', marginBottom: 3 }}>
                    {[s.address, s.city].filter(Boolean).join(', ') || `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`}
                  </div>
                  {s.connectors.length > 0 && (
                    <div style={{ fontSize: 11, color: '#94a3b8' }}>
                      {s.connectors.map((c) => `${c.type}${c.powerKw ? ` ${c.powerKw}kW` : ''} ×${c.count}`).join(', ')}
                    </div>
                  )}
                  {s.submitterNotes && (
                    <div style={{ fontSize: 11, color: '#7c6f3a', marginTop: 3, fontStyle: 'italic' }}>
                      "{s.submitterNotes}"
                    </div>
                  )}
                  <div style={{ fontSize: 10, color: '#475569', marginTop: 4 }}>
                    {new Date(s.submittedAt).toLocaleString('bg-BG')}
                  </div>
                </div>
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: '2px 7px', borderRadius: 8, flexShrink: 0,
                  background: s.approvalStatus === 'pending' ? 'rgba(168,85,247,0.18)' : 'rgba(34,197,94,0.18)',
                  color:      s.approvalStatus === 'pending' ? '#d8b4fe' : '#4ade80',
                }}>
                  {s.approvalStatus === 'pending' ? 'НЕОДОБРЕНА' : 'ОДОБРЕНА'}
                </span>
              </div>

              {s.approvalStatus === 'pending' && (
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button
                    onClick={() => onApprove(s.id)}
                    style={{
                      flex: 1, padding: '7px 0', borderRadius: 7, cursor: 'pointer', fontSize: 12, fontWeight: 700,
                      background: 'rgba(34,197,94,0.18)', border: '1px solid rgba(34,197,94,0.45)', color: '#4ade80',
                    }}
                  >
                    ✅ Одобри
                  </button>
                  <button
                    onClick={() => onReject(s.id)}
                    style={{
                      flex: 1, padding: '7px 0', borderRadius: 7, cursor: 'pointer', fontSize: 12, fontWeight: 700,
                      background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#f87171',
                    }}
                  >
                    ❌ Откажи
                  </button>
                </div>
              )}
              {s.approvalStatus === 'approved' && (
                <button
                  onClick={() => onReject(s.id)}
                  style={{
                    marginTop: 6, width: '100%', padding: '5px 0', borderRadius: 7, cursor: 'pointer',
                    fontSize: 11, fontWeight: 600,
                    background: 'rgba(239,68,68,0.08)', border: '1px solid rgba(239,68,68,0.2)', color: '#f87171',
                  }}
                >
                  Изтрий
                </button>
              )}
            </div>
          ))}
          {approved.length > 0 && (
            <div style={{ fontSize: 11, color: '#475569', paddingTop: 6 }}>
              {approved.length} одобрени · {pending.length} чакат
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── EventEditPanel ─────────────────────────────────────────────────────────
// Floating overlay on the map for editing a road event.

function EventEditPanel({
  event,
  onSave,
  onCancel,
}: {
  event:    RoadEvent
  onSave:   (patch: Partial<Pick<RoadEvent, 'type' | 'lat' | 'lng' | 'description' | 'permanent'>>) => void
  onCancel: () => void
}) {
  const [type,        setType]        = useState<EventType>(event.type)
  const [lat,         setLat]         = useState(String(event.lat))
  const [lng,         setLng]         = useState(String(event.lng))
  const [description, setDescription] = useState(event.description ?? '')
  const [permanent,   setPermanent]   = useState(event.permanent ?? false)
  const [saving,      setSaving]      = useState(false)

  // Reset form when switching to a different event
  useEffect(() => {
    setType(event.type)
    setLat(String(event.lat))
    setLng(String(event.lng))
    setDescription(event.description ?? '')
    setPermanent(event.permanent ?? false)
    setSaving(false)
  }, [event.id]) // eslint-disable-line react-hooks/exhaustive-deps

  function handleSave() {
    const parsedLat = parseFloat(lat)
    const parsedLng = parseFloat(lng)
    if (!isFinite(parsedLat) || !isFinite(parsedLng)) { alert('Невалидни координати'); return }
    setSaving(true)
    onSave({
      type,
      lat: parsedLat,
      lng: parsedLng,
      description: description.trim() || null,
      permanent,
    })
  }

  const inputStyle: React.CSSProperties = {
    background: 'rgba(255,255,255,0.07)',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 7,
    color: '#f2f2f2',
    padding: '8px 10px',
    fontSize: 13,
    outline: 'none',
    fontFamily: 'system-ui, sans-serif',
    width: '100%',
    boxSizing: 'border-box',
  }

  return (
    <div style={{
      position:   'absolute',
      top:        12,
      right:      12,
      zIndex:     1000,
      width:      290,
      background: 'rgba(14,14,22,0.97)',
      border:     '1px solid rgba(250,204,21,0.5)',
      borderRadius: 12,
      padding:    16,
      boxShadow:  '0 8px 32px rgba(0,0,0,0.7)',
      display:    'flex',
      flexDirection: 'column',
      gap:        10,
    }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: '#facc15' }}>✏️ Редактирай събитие</div>
        <button onClick={onCancel} style={{
          background: 'none', border: 'none', color: '#888', fontSize: 18, cursor: 'pointer', lineHeight: 1, padding: 2,
        }}>✕</button>
      </div>

      <div style={{ fontSize: 10, color: '#555', fontFamily: 'monospace', marginTop: -8 }}>
        ID: {event.id.slice(0, 16)}…
      </div>

      {/* Type */}
      <div>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 5 }}>Тип</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
          {EVENT_TYPES.map((t) => (
            <button key={t} onClick={() => setType(t)}
              style={{
                padding: '5px 9px', borderRadius: 7, cursor: 'pointer', fontSize: 11,
                border: `1px solid ${type === t ? 'rgba(250,204,21,0.7)' : 'rgba(255,255,255,0.1)'}`,
                background: type === t ? 'rgba(250,204,21,0.18)' : 'rgba(255,255,255,0.04)',
                color: type === t ? '#facc15' : '#aaa', fontWeight: type === t ? 700 : 400,
              }}>
              {EVENT_LABELS[t]}
            </button>
          ))}
        </div>
      </div>

      {/* Coordinates */}
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>Lat</div>
          <input value={lat} onChange={(e) => setLat(e.target.value)} style={inputStyle} />
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>Lng</div>
          <input value={lng} onChange={(e) => setLng(e.target.value)} style={inputStyle} />
        </div>
      </div>

      {/* Description */}
      <div>
        <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>Описание (не задължително)</div>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          style={{ ...inputStyle, resize: 'vertical', minHeight: 54 }}
          placeholder="Допълнително описание…"
        />
      </div>

      {/* Permanent toggle */}
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
        <div
          onClick={() => setPermanent((v) => !v)}
          style={{
            width: 36, height: 20, borderRadius: 10, position: 'relative', flexShrink: 0,
            background: permanent ? '#e31937' : 'rgba(255,255,255,0.18)',
            cursor: 'pointer', transition: 'background 0.15s',
          }}
        >
          <span style={{
            position: 'absolute', top: 3, left: permanent ? 19 : 3,
            width: 14, height: 14, borderRadius: '50%', background: '#fff',
            transition: 'left 0.15s',
          }} />
        </div>
        <span style={{ fontSize: 12, color: '#ccc' }}>Служебен (admin) маркер</span>
      </label>

      {/* Actions */}
      <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
        <button
          onClick={onCancel}
          style={{
            flex: 1, padding: '9px 0', borderRadius: 8, cursor: 'pointer',
            background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.15)',
            color: '#aaa', fontSize: 13, fontWeight: 600,
          }}
        >
          Отказ
        </button>
        <button
          onClick={handleSave}
          disabled={saving}
          style={{
            flex: 2, padding: '9px 0', borderRadius: 8, cursor: saving ? 'default' : 'pointer',
            background: saving ? 'rgba(250,204,21,0.3)' : 'rgba(250,204,21,0.2)',
            border: '1px solid rgba(250,204,21,0.6)',
            color: '#facc15', fontSize: 13, fontWeight: 700,
            opacity: saving ? 0.7 : 1,
          }}
        >
          {saving ? 'Запазва…' : '💾 Запази'}
        </button>
      </div>
    </div>
  )
}

// ── EventsListPanel ────────────────────────────────────────────────────────
// Collapsible sidebar panel listing all road events with edit/delete actions.

function EventsListPanel({
  events,
  editingId,
  onEdit,
  onDelete,
}: {
  events:    RoadEvent[]
  editingId: string | null
  onEdit:    (event: RoadEvent) => void
  onDelete:  (id: string) => void
}) {
  const [open, setOpen] = useState(false)

  const sorted = [...events].sort((a, b) =>
    new Date(b.reportedAt).getTime() - new Date(a.reportedAt).getTime()
  )
  const permanent = sorted.filter((e) => e.permanent)
  const user      = sorted.filter((e) => !e.permanent)

  function fmt(iso: string) {
    return new Date(iso).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
  }

  return (
    <div style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          width: '100%', padding: '12px 18px', background: 'none', border: 'none',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          color: '#e2e8f0', cursor: 'pointer', fontSize: 13, fontWeight: 600,
        }}
      >
        <span>🗺 Пътни събития ({events.length})</span>
        <span style={{ color: '#666', fontSize: 12 }}>{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div style={{ padding: '0 14px 14px', maxHeight: 420, overflowY: 'auto' }}>
          {events.length === 0 && (
            <div style={{ fontSize: 12, color: '#555', padding: '8px 4px' }}>Няма активни събития</div>
          )}

          {permanent.length > 0 && (
            <div style={{ fontSize: 10, color: '#e31937', fontWeight: 700, marginBottom: 6, marginTop: 4, letterSpacing: '0.08em' }}>
              СЛУЖЕБНИ ({permanent.length})
            </div>
          )}
          {permanent.map((ev) => (
            <EventRow key={ev.id} ev={ev} isEditing={editingId === ev.id} fmt={fmt} onEdit={onEdit} onDelete={onDelete} />
          ))}

          {user.length > 0 && (
            <div style={{ fontSize: 10, color: '#888', fontWeight: 700, marginBottom: 6, marginTop: 10, letterSpacing: '0.08em' }}>
              ПОТРЕБИТЕЛСКИ ({user.length})
            </div>
          )}
          {user.map((ev) => (
            <EventRow key={ev.id} ev={ev} isEditing={editingId === ev.id} fmt={fmt} onEdit={onEdit} onDelete={onDelete} />
          ))}
        </div>
      )}
    </div>
  )
}

function EventRow({
  ev, isEditing, fmt, onEdit, onDelete,
}: {
  ev:        RoadEvent
  isEditing: boolean
  fmt:       (iso: string) => string
  onEdit:    (event: RoadEvent) => void
  onDelete:  (id: string) => void
}) {
  return (
    <div style={{
      padding:      '8px 10px',
      marginBottom: 5,
      borderRadius: 8,
      background:   isEditing ? 'rgba(250,204,21,0.08)' : 'rgba(255,255,255,0.03)',
      border:       `1px solid ${isEditing ? 'rgba(250,204,21,0.4)' : 'rgba(255,255,255,0.07)'}`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
        <span style={{ fontSize: 15 }}>{eventEmoji(ev.type)}</span>
        <span style={{ flex: 1, fontSize: 12, fontWeight: 600, color: '#e2e8f0' }}>
          {EVENT_LABELS[ev.type] ?? ev.type}
        </span>
        {ev.permanent && (
          <span style={{
            fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
            background: 'rgba(227,25,55,0.2)', color: '#f87171', border: '1px solid rgba(227,25,55,0.4)',
          }}>СЛУЖ.</span>
        )}
      </div>
      <div style={{ fontSize: 10, color: '#555', marginBottom: 6 }}>
        {fmt(ev.reportedAt)} · {ev.lat.toFixed(4)}, {ev.lng.toFixed(4)}
      </div>
      {ev.description && (
        <div style={{ fontSize: 10, color: '#64748b', fontStyle: 'italic', marginBottom: 5 }}>
          "{ev.description}"
        </div>
      )}
      <div style={{ display: 'flex', gap: 5 }}>
        <button
          onClick={() => onEdit(ev)}
          style={{
            flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600,
            background: isEditing ? 'rgba(250,204,21,0.2)' : 'rgba(59,130,246,0.15)',
            border: `1px solid ${isEditing ? 'rgba(250,204,21,0.5)' : 'rgba(96,165,250,0.4)'}`,
            color: isEditing ? '#facc15' : '#93c5fd',
          }}
        >
          {isEditing ? '✏️ Редактира се' : '✏️ Редактирай'}
        </button>
        <button
          onClick={() => onDelete(ev.id)}
          style={{
            flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600,
            background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#f87171',
          }}
        >
          🗑 Изтрий
        </button>
      </div>
    </div>
  )
}

function eventEmoji(type: string): string {
  const map: Record<string, string> = {
    police: '🚔', accident: '💥', hazard: '⚠️',
    traffic: '🚗', camera: '📷', construction: '🏗️',
  }
  return map[type] ?? '📍'
}

function buildPopup(ev: RoadEvent): string {
  const label = EVENT_LABELS[ev.type] ?? ev.type
  const date  = new Date(ev.reportedAt).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
  const exp   = new Date(ev.expiresAt).toLocaleString('bg-BG', { dateStyle: 'short', timeStyle: 'short' })
  return `
    <div style="font-family:system-ui,sans-serif;font-size:13px;min-width:180px;">
      <div style="font-weight:700;font-size:15px;margin-bottom:4px;">${label}</div>
      <div style="color:#888;margin-bottom:2px;font-size:11px;">${ev.lat.toFixed(5)}, ${ev.lng.toFixed(5)}</div>
      <div style="color:#888;margin-bottom:1px;font-size:11px;">📅 ${date}</div>
      <div style="color:#aaa;margin-bottom:8px;font-size:11px;">⏱ ${exp}</div>
      ${ev.description ? `<div style="color:#666;font-size:11px;margin-bottom:8px;font-style:italic;">"${ev.description}"</div>` : ''}
      ${ev.permanent && ev.source === 'waze-api'   ? '<div style="font-size:10px;color:#22c55e;font-weight:700;margin-bottom:8px;">🟢 WAZE API</div>' : ''}
      ${ev.permanent && ev.source === 'playwright' ? '<div style="font-size:10px;color:#f97316;font-weight:700;margin-bottom:8px;">🟠 PLAYWRIGHT</div>' : ''}
      ${ev.permanent && ev.source !== 'waze-api' && ev.source !== 'playwright' ? '<div style="font-size:10px;color:#e31937;font-weight:700;margin-bottom:8px;">🔴 СЛУЖЕБЕН</div>' : ''}
      <div style="display:flex;gap:6px;">
        <button id="edit-${ev.id}" style="
          flex:1;padding:7px 0;border-radius:7px;
          background:#3b82f622;border:1px solid #60a5fa55;
          color:#93c5fd;font-size:12px;font-weight:600;cursor:pointer;
        ">✏️ Редактирай</button>
        <button id="del-${ev.id}" style="
          flex:1;padding:7px 0;border-radius:7px;
          background:#ef444422;border:1px solid #f8717155;
          color:#f87171;font-size:12px;font-weight:600;cursor:pointer;
        ">🗑️ Изтрий</button>
      </div>
    </div>
  `
}

// ── Helpers ──────────────────────────────────────────────────────────────

function StatBox({ label, value, small = false }: { label: string; value: React.ReactNode; small?: boolean }) {
  return (
    <div>
      <div style={{ fontSize: 11, color: '#666', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 2 }}>{label}</div>
      <div style={{ fontSize: small ? 13 : 20, fontWeight: 700, color: '#fff' }}>{value}</div>
    </div>
  )
}

// ── Visitor tracking panel ───────────────────────────────────────────────

function VisitorStatsPanel({ visitors: _visitors, stats, onRefresh }: { visitors: VisitorInfo[]; stats: VisitorStats | null; onRefresh: () => void }) {
  const [open, setOpen] = useState(false)
  const online   = stats?.online ?? 0
  const h24      = stats?.h24    ?? 0

  return (
    <div style={{ borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          width: '100%', padding: '12px 18px', background: 'none', border: 'none',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          color: '#e2e8f0', cursor: 'pointer', fontSize: 13, fontWeight: 600,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          👥 Посетители
          {online > 0 && (
            <span style={{
              background: 'rgba(134,239,172,0.2)', color: '#86efac',
              borderRadius: 99, padding: '1px 8px', fontSize: 11, fontWeight: 700,
            }}>
              {online} online
            </span>
          )}
        </span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span
            role="button"
            onClick={(e) => { e.stopPropagation(); onRefresh() }}
            title="Опресни"
            style={{ color: '#555', fontSize: 13, cursor: 'pointer', lineHeight: 1 }}
          >↻</span>
          <span style={{ color: '#666', fontSize: 12 }}>{open ? '▲' : '▼'}</span>
        </span>
      </button>

      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          {/* Summary row */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 6, marginBottom: 12 }}>
            {[
              { label: 'Online', value: online, color: '#86efac', bg: 'rgba(134,239,172,0.12)' },
              { label: '24ч',    value: stats?.h24  ?? 0, color: '#60a5fa', bg: 'rgba(96,165,250,0.1)' },
              { label: '7д',     value: stats?.h7d  ?? 0, color: '#a78bfa', bg: 'rgba(167,139,250,0.1)' },
              { label: '30д',    value: stats?.h30d ?? 0, color: '#f9a8d4', bg: 'rgba(249,168,212,0.1)' },
            ].map(({ label, value, color, bg }) => (
              <div key={label} style={{ background: bg, border: `1px solid ${color}33`, borderRadius: 8, padding: '7px 4px', textAlign: 'center' }}>
                <div style={{ fontSize: 18, fontWeight: 800, color, lineHeight: 1 }}>{value}</div>
                <div style={{ fontSize: 9, color: '#666', marginTop: 2 }}>{label}</div>
              </div>
            ))}
          </div>

          {/* By country — 24h */}
          {h24 > 0 && stats?.byCountry && (
            <>
              <div style={{ fontSize: 10, color: '#555', marginBottom: 6, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase' }}>24ч по държава</div>
              {Object.entries(stats.byCountry)
                .filter(([, v]) => v.h24 > 0)
                .sort((a, b) => b[1].h24 - a[1].h24)
                .map(([code, v]) => (
                  <Row
                    key={code}
                    label={COUNTRY_FLAGS[code.toUpperCase()] ?? code}
                    count={v.h24}
                    total={h24}
                    color="#60a5fa"
                  />
                ))
              }
            </>
          )}

          {/* By country — 7d */}
          {(stats?.h7d ?? 0) > 0 && stats?.byCountry && (
            <>
              <div style={{ fontSize: 10, color: '#555', marginBottom: 6, marginTop: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase' }}>7д по държава</div>
              {Object.entries(stats.byCountry)
                .filter(([, v]) => v.h7d > 0)
                .sort((a, b) => b[1].h7d - a[1].h7d)
                .map(([code, v]) => (
                  <Row key={code} label={COUNTRY_FLAGS[code.toUpperCase()] ?? code} count={v.h7d} total={stats.h7d} color="#a78bfa" />
                ))
              }
            </>
          )}

          {h24 === 0 && (
            <div style={{ fontSize: 12, color: '#555', textAlign: 'center', padding: '8px 0' }}>
              Няма посетители за последните 24ч
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Meetup edit modal ─────────────────────────────────────────────────────

function toLocalInput(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function MeetupEditModal({ meetup, onSave, onCancel }: {
  meetup:   AdminMeetup
  onSave:   (patch: Partial<AdminMeetup>) => void
  onCancel: () => void
}) {
  const [title,       setTitle]       = useState(meetup.title)
  const [date,        setDate]        = useState(toLocalInput(meetup.date))
  const [description, setDescription] = useState(meetup.description ?? '')
  const [recurrence,  setRecurrence]  = useState<RecurrenceType>(meetup.recurrence ?? 'none')
  const [organizer,   setOrganizer]   = useState(meetup.organizer ?? '')
  const [phone,       setPhone]       = useState(meetup.organizerPhone ?? '')
  const [email,       setEmail]       = useState(meetup.organizerEmail ?? '')
  const [facebook,    setFacebook]    = useState(meetup.facebook ?? '')
  const [lat,         setLat]         = useState(String(meetup.lat))
  const [lng,         setLng]         = useState(String(meetup.lng))
  const [saving,      setSaving]      = useState(false)

  function handleSave() {
    if (!title.trim() || !date) return
    setSaving(true)
    onSave({
      title:          title.trim(),
      date:           new Date(date).toISOString(),
      description:    description.trim() || null,
      recurrence,
      organizer:      organizer.trim() || null,
      organizerPhone: phone.trim()     || null,
      organizerEmail: email.trim()     || null,
      facebook:       facebook.trim()  || null,
      lat:            isFinite(Number(lat)) ? Number(lat) : meetup.lat,
      lng:            isFinite(Number(lng)) ? Number(lng) : meetup.lng,
    })
  }

  const inp: React.CSSProperties = {
    background: '#0d0d14', border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 7, color: '#fff', padding: '9px 12px', fontSize: 14,
    outline: 'none', width: '100%', boxSizing: 'border-box',
  }
  const lbl: React.CSSProperties = {
    fontSize: 11, fontWeight: 700, color: 'rgba(255,255,255,0.4)',
    textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 5, display: 'block',
  }

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(0,0,0,0.88)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <div style={{ background: '#161622', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 16, width: '100%', maxWidth: 520, maxHeight: '90vh', overflowY: 'auto', color: '#fff' }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>✏️ Редактирай събитие</div>
          <button onClick={onCancel} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.5)', fontSize: 20, cursor: 'pointer', padding: '2px 6px' }}>✕</button>
        </div>

        {/* Form */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '20px' }}>
          <div>
            <label style={lbl}>Заглавие *</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} style={inp} placeholder="напр. Tesla среща Варна" />
          </div>

          <div>
            <label style={lbl}>Бележка</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={300}
              rows={2}
              style={{ ...inp, resize: 'vertical', minHeight: 54, lineHeight: 1.45 }}
              placeholder="Кратко описание на събитието..."
            />
          </div>

          <div>
            <label style={lbl}>Дата и час *</label>
            <input type="datetime-local" value={date} onChange={(e) => setDate(e.target.value)} style={inp} />
          </div>

          <div>
            <label style={lbl}>Повторение</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {RECURRENCE_OPTS.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setRecurrence(r)}
                  style={{
                    padding: '7px 11px', borderRadius: 7, fontSize: 12, fontWeight: 600, cursor: 'pointer',
                    border:     recurrence === r ? '1px solid #6366f1' : '1px solid rgba(255,255,255,0.12)',
                    background: recurrence === r ? 'rgba(99,102,241,0.25)' : 'rgba(255,255,255,0.05)',
                    color:      recurrence === r ? '#a5b4fc' : 'rgba(255,255,255,0.55)',
                  }}
                >
                  {RECURRENCE_LABELS[r]}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label style={lbl}>Организатор</label>
            <input value={organizer} onChange={(e) => setOrganizer(e.target.value)} style={inp} placeholder="Име / клуб" />
          </div>
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1 }}>
              <label style={lbl}>Телефон</label>
              <input value={phone} onChange={(e) => setPhone(e.target.value)} style={inp} placeholder="+359..." />
            </div>
            <div style={{ flex: 1 }}>
              <label style={lbl}>Имейл</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} style={inp} placeholder="org@example.com" />
            </div>
          </div>
          <div>
            <label style={lbl}>Facebook група</label>
            <input value={facebook} onChange={(e) => setFacebook(e.target.value)} style={inp} placeholder="https://facebook.com/... или текст" />
          </div>
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1 }}>
              <label style={lbl}>Latitude</label>
              <input value={lat} onChange={(e) => setLat(e.target.value)} style={inp} />
            </div>
            <div style={{ flex: 1 }}>
              <label style={lbl}>Longitude</label>
              <input value={lng} onChange={(e) => setLng(e.target.value)} style={inp} />
            </div>
          </div>

          {/* Read-only stats */}
          {((meetup.attendees?.length ?? 0) > 0 || (meetup.interested?.length ?? 0) > 0) && (
            <div style={{ display: 'flex', gap: 16, fontSize: 13, color: '#94a3b8', background: 'rgba(255,255,255,0.03)', borderRadius: 8, padding: '10px 14px' }}>
              <span>✅ Ще присъстват: <b style={{ color: '#4ade80' }}>{meetup.attendees?.length ?? 0}</b></span>
              <span>⭐ Интерес: <b style={{ color: '#fbbf24' }}>{meetup.interested?.length ?? 0}</b></span>
              <span>🔔 Последователи: <b style={{ color: '#a5b4fc' }}>{meetup.followers?.length ?? 0}</b></span>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
            <button
              onClick={handleSave}
              disabled={saving || !title.trim() || !date}
              style={{ flex: 1, ...S.btn, background: saving ? 'rgba(99,102,241,0.3)' : '#6366f1', color: '#fff', opacity: !title.trim() || !date ? 0.5 : 1 }}
            >
              {saving ? 'Запис…' : 'Запази промените'}
            </button>
            <button onClick={onCancel} style={{ ...S.btn, background: 'rgba(255,255,255,0.07)', color: '#ccc' }}>
              Отказ
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Root ─────────────────────────────────────────────────────────────────

export function AdminApp() {
  const [secret, setSecret] = useState(() => sessionStorage.getItem('admin_secret') ?? '')
  if (!secret) return <LoginScreen onLogin={setSecret} />
  return <Dashboard secret={secret} />
}
