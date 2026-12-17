// clean-statuses: called by the database (pg_cron) when status files no longer belong to a live
// status, or chat files no longer belong to a message (deleted for everyone, or disappeared).
// Removes them through the Storage API so space is freed.
import { createClient } from 'npm:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
function serviceKey(): string {
  try {
    const all = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}')
    if (all && all.default) return all.default
  } catch (_) { /* fall back */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
}
const db = createClient(SUPABASE_URL, serviceKey(), { auth: { persistSession: false } })

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } })

let secret: string | null = null

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  if (!secret) {
    const { data, error } = await db.rpc('status_clean_secret')
    if (error || typeof data !== 'string' || data.length < 32) return json({ error: 'not configured' }, 500)
    secret = data
  }
  if (!same(req.headers.get('x-clean-secret') ?? '', secret)) return json({ error: 'forbidden' }, 403)

  let found = 0, removed = 0, failed = 0
  for (const [fn, bucket] of [['status_files_to_remove', 'statuses'], ['chat_media_to_remove', 'chat-media']]) {
    const { data: names, error } = await db.rpc(fn)
    if (error) { failed++; continue }
    const list = (names ?? []) as string[]
    found += list.length
    for (let i = 0; i < list.length; i += 100) {
      const part = list.slice(i, i + 100)
      const r = await db.storage.from(bucket).remove(part)
      if (r.error) failed += part.length; else removed += (r.data?.length ?? 0)
    }
  }
  return json({ found, removed, failed })
})
