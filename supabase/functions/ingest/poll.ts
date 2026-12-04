import Parser from 'npm:rss-parser@3.13.0'
import { db, mapLimit, USER_AGENT } from './db.ts'

type Source = { id: string; city_id: string; name: string; url: string; kind: string }
type Item = Parser.Item & { source?: string | { _?: string; $?: { url?: string } } }

const parser: Parser<unknown, Item> = new Parser({ customFields: { item: ['source'] } })

// How many localities get their own Google News search per poll. With ~110
// localities and a 15-minute poll, each one is searched about every 3.5 hours.
const LOCALITIES_PER_POLL = 8

function gnewsUrl(query: string) {
  return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`
}

function isGoogleNews(url: string) {
  return url.startsWith('https://news.google.com/')
}

async function fetchFeed(url: string): Promise<Item[]> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const feed = await parser.parseString(await res.text())
  return feed.items ?? []
}

function toArticle(item: Item, source: Source, fromGoogle: boolean) {
  let title = item.title?.trim() ?? ''
  let publisher: string | null = source.name

  if (fromGoogle) {
    // Google News titles end in " - Publisher" and carry <source>Publisher</source>.
    const src = typeof item.source === 'string' ? item.source : item.source?._
    publisher = src?.trim() || null
    if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -(publisher.length + 3)).trim()
  }

  // Some Indian feeds (e.g. Mid-day) give local time with no timezone; read those as IST.
  const raw = item.pubDate?.trim()
  const hasZone = raw ? /(Z|[+-]\d{2}:?\d{2}|\b[A-Z]{2,4})$/.test(raw) : true
  const ts = raw && !hasZone ? Date.parse(`${raw.replace(' ', 'T')}+05:30`)
    : item.isoDate ? Date.parse(item.isoDate)
    : raw ? Date.parse(raw) : NaN
  const published = Number.isNaN(ts) ? null : new Date(ts).toISOString()

  return {
    source_id: source.id,
    city_id: source.city_id,
    title,
    // Google News descriptions are just HTML links back to the headline.
    description: fromGoogle ? '' : (item.contentSnippet?.trim() || item.summary?.trim() || ''),
    url: item.link || item.guid || '',
    image_url: (item.enclosure?.url as string | undefined) || null,
    author: item.creator || (item as { author?: string }).author || null,
    published_at: published && !Number.isNaN(Date.parse(published)) ? published : null,
    publisher,
    classification_status: 'pending',
  }
}

async function save(rows: ReturnType<typeof toArticle>[]) {
  // Skip anything older than 3 days; the feed is about what's happening now.
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000
  const valid = rows.filter((a) => a.url && a.title && (!a.published_at || Date.parse(a.published_at) > cutoff))
  if (valid.length === 0) return 0
  const { data, error } = await db
    .from('articles')
    .upsert(valid, { onConflict: 'url', ignoreDuplicates: true })
    .select('id')
  if (error) throw new Error(error.message)
  return data?.length ?? 0
}

export async function poll() {
  const { data: sources, error } = await db
    .from('feed_sources')
    .select('id, city_id, name, url, kind')
    .eq('is_active', true)
  if (error) throw new Error(error.message)

  const stats: Record<string, number | string> = {}
  const rssSources = (sources as Source[]).filter((s) => s.kind === 'rss')

  await mapLimit(rssSources, 6, async (source) => {
    try {
      const items = await fetchFeed(source.url)
      stats[source.name] = await save(items.map((i) => toArticle(i, source, isGoogleNews(source.url))))
      await db.from('feed_sources').update({ last_polled_at: new Date().toISOString() }).eq('id', source.id)
    } catch (e) {
      stats[source.name] = `error: ${(e as Error).message}`
    }
  })

  // Per-locality Google News searches, rotating through localities.
  const gnews = (sources as Source[]).find((s) => s.kind === 'gnews_locality')
  if (gnews) {
    const { data: locs } = await db
      .from('localities')
      .select('id, name')
      .order('gnews_polled_at', { ascending: true, nullsFirst: true })
      .limit(LOCALITIES_PER_POLL)

    let saved = 0
    await mapLimit(locs ?? [], 4, async (loc: { id: string; name: string }) => {
      try {
        const items = await fetchFeed(gnewsUrl(`"${loc.name}" Mumbai when:2d`))
        saved += await save(items.map((i) => toArticle(i, gnews, true)))
      } catch { /* one locality failing shouldn't stop the rest */ }
      await db.from('localities').update({ gnews_polled_at: new Date().toISOString() }).eq('id', loc.id)
    })
    stats[gnews.name] = saved
    await db.from('feed_sources').update({ last_polled_at: new Date().toISOString() }).eq('id', gnews.id)
  }

  const errors = Object.values(stats).filter((v) => typeof v === 'string').length
  return { ok: errors < rssSources.length, stats }
}
