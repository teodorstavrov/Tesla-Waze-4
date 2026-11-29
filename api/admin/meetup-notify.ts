// ─── POST /api/admin/meetup-notify ──────────────────────────────────────────
// Sends a one-time email notification about an approved meetup to all
// registered users from the same country as the event.
//
// Quota: at most MEETUP_NOTIFY_DAY_CAP emails per calendar day (UTC).
// This sits inside OTHER_EMAIL_RESERVE so it never clashes with the drip
// (which runs at 17:00 UTC and caps itself at DRIP_DAILY_CAP = 70).
//
// Country is resolved by reverse-geocoding the meetup lat/lng via Nominatim.
// Protected: Authorization: Bearer ADMIN_SECRET

import type { VercelRequest, VercelResponse } from '@vercel/node'
import { isAuthorized, unauthorized } from '../_lib/admin/auth.js'
import { meetupStore } from '../_lib/meetups/store.js'
import { redis } from '../_lib/db/redis.js'
import { UNSUB_SET } from '../_lib/drip/schedule.js'
import { unsubUrl } from '../_lib/drip/templates.js'
import { captureApiError } from '../_lib/utils/sentryApi.js'

const RESEND_KEY          = process.env['RESEND_API_KEY']
const FROM_EMAIL          = 'TesRadar <noreply@tesradar.tech>'
const SITE_URL            = 'https://tesradar.tech'

// Daily cap for meetup notification emails (stays within OTHER_EMAIL_RESERVE=30,
// leaving headroom for PINs and admin copies).
const MEETUP_NOTIFY_DAY_CAP = 20
const NOTIFY_COUNTER_KEY    = (today: string) => `email:meetup-notify:${today}`

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Reverse-geocode lat/lng → ISO-3166-1 alpha-2 country code (uppercase). */
async function geocodeCountry(lat: number, lng: number): Promise<string | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=3`
    const r = await fetch(url, {
      headers: { 'User-Agent': 'TesRadar/1.0 (noreply@tesradar.tech)' },
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) return null
    const json = await r.json() as { address?: { country_code?: string } }
    return json.address?.country_code?.toUpperCase() ?? null
  } catch {
    return null
  }
}

function buildHtml(title: string, dateStr: string, lat: number, lng: number,
  organizer: string | null, facebook: string | null, unsubLink: string, lang: 'bg' | 'en',
): string {
  const mapLink = `${SITE_URL}/?lat=${lat}&lng=${lng}`
  const fmt = new Date(dateStr).toLocaleString(lang === 'bg' ? 'bg-BG' : 'en-GB', {
    day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })

  if (lang === 'bg') {
    return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;background:#0a0f1e;color:#e2e8f0;padding:28px;border-radius:12px">
  <div style="font-size:22px;font-weight:900;color:#8B42FF;margin-bottom:4px">TesRadar</div>
  <div style="font-size:13px;color:#5a6a8e;margin-bottom:24px;border-bottom:1px solid rgba(139,66,255,0.2);padding-bottom:16px">Tesla навигация · общност</div>

  <h2 style="color:#e2e8f0;font-size:18px;margin:0 0 8px">📅 Ново събитие в твоята страна</h2>
  <h3 style="color:#a5b4fc;font-size:20px;margin:0 0 16px">${title}</h3>
  <p style="color:#94a3b8;margin:0 0 8px">🕒 ${fmt}</p>
  ${organizer ? `<p style="color:#94a3b8;margin:0 0 8px">👤 ${organizer}</p>` : ''}
  ${facebook  ? `<p style="color:#94a3b8;margin:0 0 16px">Facebook: ${facebook}</p>` : ''}

  <a href="${mapLink}" style="display:inline-block;background:linear-gradient(135deg,#8B42FF,#F329A7);color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px;margin-bottom:24px">
    Виж на картата →
  </a>

  <hr style="border:none;border-top:1px solid rgba(255,255,255,0.07);margin:24px 0">
  <p style="font-size:11px;color:#3a4a6e;margin:0">
    Получаваш това, защото си регистриран в TesRadar.
    <a href="${unsubLink}" style="color:#5a6a8e">Отпиши се</a>
  </p>
</div>`
  }

  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:600px;margin:0 auto;background:#0a0f1e;color:#e2e8f0;padding:28px;border-radius:12px">
  <div style="font-size:22px;font-weight:900;color:#8B42FF;margin-bottom:4px">TesRadar</div>
  <div style="font-size:13px;color:#5a6a8e;margin-bottom:24px;border-bottom:1px solid rgba(139,66,255,0.2);padding-bottom:16px">Tesla navigation · community</div>

  <h2 style="color:#e2e8f0;font-size:18px;margin:0 0 8px">📅 New event in your country</h2>
  <h3 style="color:#a5b4fc;font-size:20px;margin:0 0 16px">${title}</h3>
  <p style="color:#94a3b8;margin:0 0 8px">🕒 ${fmt}</p>
  ${organizer ? `<p style="color:#94a3b8;margin:0 0 8px">👤 ${organizer}</p>` : ''}
  ${facebook  ? `<p style="color:#94a3b8;margin:0 0 16px">Facebook: ${facebook}</p>` : ''}

  <a href="${mapLink}" style="display:inline-block;background:linear-gradient(135deg,#8B42FF,#F329A7);color:#fff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:14px;margin-bottom:24px">
    View on map →
  </a>

  <hr style="border:none;border-top:1px solid rgba(255,255,255,0.07);margin:24px 0">
  <p style="font-size:11px;color:#3a4a6e;margin:0">
    You receive this because you are registered on TesRadar.
    <a href="${unsubLink}" style="color:#5a6a8e">Unsubscribe</a>
  </p>
</div>`
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type')
  if (req.method === 'OPTIONS') { res.status(204).end(); return }
  if (!isAuthorized(req))       { unauthorized(res); return }
  if (req.method !== 'POST')    { res.status(405).json({ error: 'Method not allowed' }); return }

  if (!RESEND_KEY) { res.status(503).json({ error: 'RESEND_API_KEY not configured' }); return }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) as Record<string, unknown> : req.body as Record<string, unknown>
    const id   = String(body?.['id'] ?? '').trim()
    if (!id) { res.status(400).json({ error: 'Missing meetup id' }); return }

    // Load meetup (raw, with ownerToken, to check notified flag)
    const all    = await meetupStore.getAllRaw()
    const meetup = all.find((m) => m.id === id)
    if (!meetup)           { res.status(404).json({ error: 'Meetup not found' }); return }
    if (!meetup.approved)  { res.status(400).json({ error: 'Meetup is not approved yet' }); return }
    if (meetup.notified)   { res.status(409).json({ error: 'Notification already sent for this meetup' }); return }

    // Check daily quota
    const today       = todayUtc()
    const counterKey  = NOTIFY_COUNTER_KEY(today)
    const sentToday   = Number((await redis.get<number>(counterKey)) ?? 0)
    const remaining   = MEETUP_NOTIFY_DAY_CAP - sentToday
    if (remaining <= 0) {
      res.status(429).json({
        error: `Daily meetup-notify quota reached (${MEETUP_NOTIFY_DAY_CAP}/day). Try again tomorrow.`,
        quota: MEETUP_NOTIFY_DAY_CAP, sentToday,
      })
      return
    }

    // Reverse-geocode the meetup location → country code
    const eventCountry = await geocodeCountry(meetup.lat, meetup.lng)
    if (!eventCountry) {
      res.status(502).json({ error: 'Could not determine event country from coordinates' })
      return
    }

    // Load all registered users + unsub set
    const [usersRaw, unsubRaw] = await Promise.all([
      redis.hgetall('users') as Promise<Record<string, unknown> | null>,
      redis.pipeline([['SMEMBERS', UNSUB_SET]]) as Promise<unknown[][]>,
    ])

    const unsub = new Set(
      (Array.isArray(unsubRaw[0]) ? unsubRaw[0] : []).map((x) => String(x).toLowerCase()),
    )

    interface UserRow { email: string; name: string; country: string; marketing?: boolean }
    const users: UserRow[] = Object.entries(usersRaw ?? {}).map(([email, v]) => {
      let d: Partial<UserRow> = {}
      try { d = typeof v === 'string' ? JSON.parse(v) : (v as Partial<UserRow>) } catch { /* keep empty */ }
      return { email: email.trim().toLowerCase(), name: String(d.name ?? ''), country: String(d.country ?? '').toUpperCase(), marketing: d.marketing }
    })

    const eligible = users.filter((u) =>
      VALID_EMAIL.test(u.email) &&
      u.country === eventCountry &&
      u.marketing !== false &&
      !unsub.has(u.email),
    )

    const toSend = eligible.slice(0, remaining)

    // Send emails
    let sent = 0
    const errors: string[] = []

    for (const user of toSend) {
      const lang: 'bg' | 'en' = user.country === 'BG' ? 'bg' : 'en'
      const subject = lang === 'bg'
        ? `📅 Ново събитие: ${meetup.title}`
        : `📅 New event: ${meetup.title}`
      const unsLink = unsubUrl(user.email)
      const html = buildHtml(meetup.title, meetup.date, meetup.lat, meetup.lng, meetup.organizer, meetup.facebook, unsLink, lang)

      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_KEY}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `meetup-notify-${id}-${user.email}`,
        },
        body: JSON.stringify({
          from: FROM_EMAIL,
          to:   [user.email],
          subject,
          html,
          tags: [{ name: 'campaign', value: 'meetup_notify' }],
        }),
      })

      if (r.ok) {
        sent++
      } else {
        errors.push(`${user.email}: ${r.status}`)
      }
      await sleep(600) // Resend: ≤2 req/s
    }

    // Update quota counter (TTL = 25h so it always covers the full calendar day)
    if (sent > 0) {
      await redis.set(counterKey, sentToday + sent, { ex: 25 * 3600 })
    }

    // Mark meetup as notified
    await meetupStore.adminUpdate(id, { notified: true })

    res.status(200).json({
      ok: true,
      eventCountry,
      eligible: eligible.length,
      capped: eligible.length > remaining ? eligible.length - remaining : 0,
      sent,
      errors,
      quotaUsed: sentToday + sent,
      quotaRemaining: MEETUP_NOTIFY_DAY_CAP - (sentToday + sent),
    })
  } catch (err) {
    await captureApiError(err, 'meetup-notify')
    res.status(500).json({ error: 'Internal server error' })
  }
}
