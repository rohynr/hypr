import { db, mapLimit, USER_AGENT } from './db.ts'

const META_PATTERNS = [
  /<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i,
  /<meta[^>]*name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i,
  /<meta[^>]*content=["']([^"']+)["'][^>]*name=["']twitter:image["']/i,
]

async function extractImage(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    // Meta tags live in <head>; don't download whole pages.
    const html = (await res.text()).slice(0, 200_000)
    for (const re of META_PATTERNS) {
      const m = html.match(re)
      if (m?.[1]) return m[1].replace(/&amp;/g, '&')
    }
    return null
  } catch {
    return null
  }
}

export async function images() {
  const { data, error } = await db
    .from('articles')
    .select('id, url')
    .is('image_url', null)
    .is('image_checked_at', null)
    .is('duplicate_of', null)
    .eq('classification_status', 'done')
    // Google News links are JS redirects; there's no image to scrape.
    .not('url', 'like', 'https://news.google.com/%')
    .order('published_at', { ascending: false })
    .limit(40)
  if (error) throw new Error(error.message)

  let found = 0
  await mapLimit(data ?? [], 6, async (a: { id: string; url: string }) => {
    const image = await extractImage(a.url)
    if (image) found++
    await db
      .from('articles')
      .update({ image_url: image, image_checked_at: new Date().toISOString() })
      .eq('id', a.id)
  })
  return { ok: true, stats: { checked: data?.length ?? 0, found } }
}
