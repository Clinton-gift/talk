// send-push: called by the database after each new message, and when a call starts ringing
// or is missed. Sends a Web Push alert to the other people in the chat, never to someone
// who blocked the sender or caller. A ringing call is sent again every few seconds until it is
// answered, declined or cancelled. A phone that got a message alert reports back (signed), which
// marks the message as delivered for the sender's ticks.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined
import { createClient } from 'npm:@supabase/supabase-js@2'
import webpush from 'npm:web-push@3.6.7'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
function serviceKey(): string {
  try {
    const all = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}')
    if (all && all.default) return all.default
  } catch (_) { /* fall back */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
}
const db = createClient(SUPABASE_URL, serviceKey(), { auth: { persistSession: false } })

const SITE = 'https://talk-omega-nine.vercel.app'
const PUSH_HOST = /^https:\/\/(fcm\.googleapis\.com|[a-z0-9.-]*\.push\.apple\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|[a-z0-9.-]*\.notify\.windows\.com|[a-z0-9.-]*\.push\.services\.mozilla\.com)\//

type Cfg = { hook_secret: string; vapid_private: string; vapid_public: string }
let cfg: Cfg | null = null
async function config(): Promise<Cfg> {
  if (cfg) return cfg
  const { data, error } = await db.rpc('push_config')
  if (error || !data?.hook_secret || !data?.vapid_private || !data?.vapid_public) throw new Error('push not configured')
  cfg = data as Cfg
  webpush.setVapidDetails(SITE, cfg.vapid_public, cfg.vapid_private)
  return cfg
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '\u2026' : s)
const later = (p: Promise<unknown>) => { if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) EdgeRuntime.waitUntil(p); else p.catch(() => {}) }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// a short signature, so only the phone the alert went to can report it as delivered
let hkey: CryptoKey | null = null
async function sign(text: string): Promise<string> {
  if (!hkey) hkey = await crypto.subtle.importKey('raw', new TextEncoder().encode((await config()).hook_secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const b = new Uint8Array(await crypto.subtle.sign('HMAC', hkey, new TextEncoder().encode('ack:' + text)))
  return btoa(String.fromCharCode(...b.slice(0, 24))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// what the alert says: the text itself, or the kind of file with its caption, like "📷 Photo: at the beach"
const LABELS: Record<string, [string, string]> = {
  image: ['\u{1F4F7}', 'Photo'],
  voice: ['\u{1F3A4}', 'Voice message'],
  video: ['\u{1F3A5}', 'Video'],
}
const GAMES: Record<string, string> = { ttt: 'Tic-tac-toe', c4: 'Connect Four', ludo: 'Ludo', songo: 'Songo', word: 'the word game', duel: 'the wizard duel' }
function alertText(kind: string | null | undefined, body: string): string {
  if (kind === 'sticker') return '\u2728 Sticker'
  if (kind === 'game') {
    const [what, g] = String(body ?? '').split('|')
    const name = GAMES[g] ?? 'a game'
    return what === 'invite' ? '\u{1F3AE} Wants to play ' + name + '. Open Talk to accept.' : '\u{1F3AE} ' + name
  }
  const l = LABELS[kind ?? '']
  if (!l) return body
  const cap = (body ?? '').trim()
  return l[0] + ' ' + l[1] + (cap && cap !== l[1] ? ': ' + cap : '')
}

type Sub = { endpoint: string; p256dh: string; auth: string }
async function sendAll(subs: Sub[], payload: string, opts: { TTL: number; urgency: 'high' | 'normal'; topic: string }) {
  let sent = 0, removed = 0, failed = 0
  await Promise.all(subs.map(async (s) => {
    if (!PUSH_HOST.test(s.endpoint)) return
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, opts)
      sent++
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode
      if (code === 404 || code === 410) {
        // device turned alerts off, or the subscription is no longer valid
        await db.from('push_subscriptions').delete().eq('endpoint', s.endpoint)
        removed++
      } else {
        failed++
        console.error('push failed', code ?? '', String((e as { body?: string }).body ?? e).slice(0, 200))
      }
    }
  }))
  return { sent, removed, failed }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// "Incoming voice call" while it rings; "Missed voice call" (same tag, so it replaces the ring alert)
async function callAlert(callId: string, event: string) {
  if (!UUID.test(callId) || (event !== 'ring' && event !== 'missed')) return json({ error: 'bad call' }, 400)
  const { data: c } = await db.from('calls').select('id, chat_id, caller_id, callee_id, kind, status, created_at, ended_at').eq('id', callId).maybeSingle()
  if (!c) return json({ error: 'no call' }, 404)
  const now = Date.now()
  if (event === 'ring' && (c.status !== 'ringing' || now - new Date(c.created_at).getTime() > 60_000)) return json({ skipped: 'not ringing' })
  if (event === 'missed' && (!['missed', 'cancelled'].includes(c.status) || !c.ended_at || now - new Date(c.ended_at).getTime() > 120_000)) return json({ skipped: 'old' })
  const { data: blocks } = await db.from('blocks').select('blocker_id')
    .or(`and(blocker_id.eq.${c.caller_id},blocked_id.eq.${c.callee_id}),and(blocker_id.eq.${c.callee_id},blocked_id.eq.${c.caller_id})`)
  if (blocks?.length) return json({ sent: 0, blocked: 1 })
  const [{ data: who }, { data: subs }] = await Promise.all([
    db.from('profiles').select('username').eq('id', c.caller_id).maybeSingle(),
    db.from('push_subscriptions').select('endpoint, p256dh, auth').eq('user_id', c.callee_id),
  ])
  const what = c.kind === 'video' ? 'video call' : 'voice call'
  const ring = event === 'ring'
  const payload = JSON.stringify({
    title: who?.username ?? 'Talk',
    body: (c.kind === 'video' ? '\u{1F4F9} ' : '\u{1F4DE} ') + (ring ? 'Incoming ' + what : 'Missed ' + what),
    chat: c.chat_id,
    call: ring ? c.id : null,
    tag: 'call-' + c.id,
    to: c.callee_id,
    ring,
  })
  const topic = ('k' + c.id.replace(/-/g, '')).slice(0, 32)
  const r = await sendAll(subs ?? [], payload, { TTL: ring ? 45 : 86400, urgency: 'high', topic })
  // keep ringing: send the alert again every few seconds while the call still rings (about 45 seconds at most)
  if (ring) later(ringAgain(c.id, c.callee_id, payload, topic, new Date(c.created_at).getTime()))
  return json({ ...r, recipients: 1 })
}

const RING_EVERY = 5_000, RING_FOR = 45_000
async function ringAgain(callId: string, callee: string, payload: string, topic: string, started: number) {
  for (let n = 1; ; n++) {
    await sleep(RING_EVERY)
    if (Date.now() - started > RING_FOR) {
      // nobody answered: close it as missed, so it shows as a missed call even if the caller's app is gone
      await db.from('calls').update({ status: 'missed', ended_at: new Date().toISOString() }).eq('id', callId).eq('status', 'ringing')
      return
    }
    const { data: c } = await db.from('calls').select('status').eq('id', callId).maybeSingle()
    if (!c || c.status !== 'ringing') return
    const { data: subs } = await db.from('push_subscriptions').select('endpoint, p256dh, auth').eq('user_id', callee)
    if (!subs?.length) continue
    await sendAll(subs, payload.replace(/}$/, ',"n":' + n + '}'), { TTL: 10, urgency: 'high', topic })
  }
}

// a phone says a message alert arrived: mark it delivered (only with a valid signature, only fresh messages)
async function ack(a: { m?: unknown; u?: unknown; c?: unknown; t?: unknown }) {
  const m = Number(a?.m), u = String(a?.u ?? ''), c = String(a?.c ?? ''), t = String(a?.t ?? '')
  if (!Number.isSafeInteger(m) || m <= 0 || !UUID.test(u) || !UUID.test(c) || !t) return json({ error: 'bad ack' }, 400)
  if (!same(t, await sign(m + '.' + u + '.' + c))) return json({ error: 'forbidden' }, 403)
  const { data: row } = await db.from('messages').select('created_at').eq('id', m).eq('chat_id', c).maybeSingle()
  if (!row || Date.now() - new Date(row.created_at).getTime() > 7 * 864e5) return json({ skipped: 'old' })
  const { error } = await db.rpc('mark_delivered_for', { uid: u, cid: c, upto: m })
  if (error) return json({ error: 'failed' }, 500)
  return json({ ok: true })
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  let c: Cfg
  try { c = await config() } catch (_) { return json({ error: 'not configured' }, 500) }
  let body: { message_id?: unknown; call_id?: unknown; event?: unknown; ack?: { m?: unknown; u?: unknown; c?: unknown; t?: unknown } }
  try { body = JSON.parse(await req.text()) } catch (_) { return json({ error: 'bad body' }, 400) }
  // sent by a phone's alert handler; checked by its signature instead of the database secret
  if (body && body.ack && typeof body.ack === 'object') return ack(body.ack)
  if (!same(req.headers.get('x-push-secret') ?? '', c.hook_secret)) return json({ error: 'forbidden' }, 403)
  if (body && typeof body.call_id === 'string') return callAlert(body.call_id, String(body.event ?? ''))
  const id = Number(body?.message_id)
  if (!Number.isSafeInteger(id) || id <= 0) return json({ error: 'bad id' }, 400)
  const { data: m } = await db.from('messages').select('id, chat_id, user_id, username, body, kind, created_at').eq('id', id).maybeSingle()
  if (!m) return json({ error: 'no message' }, 404)
  // only fresh messages, so an old message can't be pushed again later
  if (Date.now() - new Date(m.created_at).getTime() > 120_000) return json({ skipped: 'old' })

  const [{ data: chat }, { data: members }] = await Promise.all([
    db.from('chats').select('kind, name').eq('id', m.chat_id).maybeSingle(),
    db.from('chat_members').select('user_id').eq('chat_id', m.chat_id).neq('user_id', m.user_id),
  ])
  if (!chat || !members?.length) return json({ sent: 0, recipients: 0 })
  let ids = members.map((r: { user_id: string }) => r.user_id)

  // people who blocked the sender get nothing
  const { data: blockers } = await db.from('blocks').select('blocker_id').eq('blocked_id', m.user_id).in('blocker_id', ids)
  const skip = new Set((blockers ?? []).map((b: { blocker_id: string }) => b.blocker_id))
  ids = ids.filter((u: string) => !skip.has(u))
  if (!ids.length) return json({ sent: 0, recipients: 0, blocked: skip.size })

  const { data: subs } = await db.from('push_subscriptions').select('endpoint, user_id, p256dh, auth').in('user_id', ids)
  const isRoom = chat.kind === 'room'
  const base = {
    title: isRoom ? '# ' + (chat.name ?? 'Room') : (m.username ?? 'Talk'),
    body: cut((isRoom ? (m.username ?? 'Someone') + ': ' : '') + alertText(m.kind, m.body), 180),
    chat: m.chat_id,
    tag: 'chat-' + m.chat_id,
  }
  // one alert per person, each carrying that person's id and a signed "it arrived" receipt
  const byUser = new Map<string, Sub[]>()
  for (const s of (subs ?? []) as (Sub & { user_id: string })[]) byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s])
  const opts = { TTL: 86400, urgency: 'high' as const, topic: ('c' + m.chat_id.replace(/-/g, '')).slice(0, 32) }
  let sent = 0, removed = 0, failed = 0
  await Promise.all([...byUser.entries()].map(async ([uid, list]) => {
    const payload = JSON.stringify({ ...base, to: uid, ack: { m: m.id, u: uid, c: m.chat_id, t: await sign(m.id + '.' + uid + '.' + m.chat_id) } })
    const r = await sendAll(list, payload, opts)
    sent += r.sent; removed += r.removed; failed += r.failed
  }))
  return json({ sent, removed, failed, recipients: ids.length, blocked: skip.size })
})
