// send-push: called by the database after each new message. Sends a Web Push alert
// to every other member of the chat, except people who blocked the sender.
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

// what the alert says: the text itself, or the kind of file with its caption, like "📷 Photo: at the beach"
const LABELS: Record<string, [string, string]> = {
  image: ['\u{1F4F7}', 'Photo'],
  voice: ['\u{1F3A4}', 'Voice message'],
  video: ['\u{1F3A5}', 'Video'],
}
function alertText(kind: string | null | undefined, body: string): string {
  const l = LABELS[kind ?? '']
  if (!l) return body
  const cap = (body ?? '').trim()
  return l[0] + ' ' + l[1] + (cap && cap !== l[1] ? ': ' + cap : '')
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  let c: Cfg
  try { c = await config() } catch (_) { return json({ error: 'not configured' }, 500) }
  if (!same(req.headers.get('x-push-secret') ?? '', c.hook_secret)) return json({ error: 'forbidden' }, 403)

  let id: number
  try { id = Number((await req.json()).message_id) } catch (_) { return json({ error: 'bad body' }, 400) }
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
  const payload = JSON.stringify({
    title: isRoom ? '# ' + (chat.name ?? 'Room') : (m.username ?? 'Talk'),
    body: cut((isRoom ? (m.username ?? 'Someone') + ': ' : '') + alertText(m.kind, m.body), 180),
    chat: m.chat_id,
    tag: 'chat-' + m.chat_id,
  })

  let sent = 0, removed = 0, failed = 0
  await Promise.all((subs ?? []).map(async (s: { endpoint: string; p256dh: string; auth: string }) => {
    if (!PUSH_HOST.test(s.endpoint)) return
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86400, urgency: 'high', topic: ('c' + m.chat_id.replace(/-/g, '')).slice(0, 32) })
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
  return json({ sent, removed, failed, recipients: ids.length, blocked: skip.size })
})
