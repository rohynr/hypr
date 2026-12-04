import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.103.0'

// Edge Functions get these injected automatically. The secret/service key
// bypasses RLS, which is what lets public access stay read-only.
const url = Deno.env.get('SUPABASE_URL')!
const key = Deno.env.get('SUPABASE_SECRET_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

export const db: SupabaseClient = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
})

export const USER_AGENT = 'Mozilla/5.0 (compatible; HyprBot/1.0; +https://hypr.app)'

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}
