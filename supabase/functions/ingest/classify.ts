import Anthropic from 'npm:@anthropic-ai/sdk@1.10.0'
import { db } from './db.ts'

// ─── Config ──────────────────────────────────────────────────────────────────

// Haiku 5.5 chosen 2026-12-04 to start; set CLASSIFIER_MODEL=claude-opus-5-5 to compare.
const MODEL = Deno.env.get('CLASSIFIER_MODEL') ?? 'claude-haiku-5-5'
// Server-side refusal fallback exists for Opus/Sonnet/Fable, not Haiku.
const SUPPORTS_FALLBACK = !MODEL.startsWith('claude-haiku')
const BATCH_SIZE = 20       // articles per model call
const MAX_PER_RUN = 60      // keeps a run well inside the Edge Function time limit
const RECENT_WINDOW_H = 36  // how far back to look for duplicate coverage

const CATEGORIES = ['civic', 'infrastructure', 'traffic', 'transport', 'crime', 'weather', 'health',
  'education', 'politics', 'business', 'culture', 'sports', 'environment', 'other'] as const
const SCOPES = ['hyperlocal', 'city', 'state', 'national', 'international'] as const
const ALERT_KINDS = ['water_cut', 'power_outage', 'road_closure', 'traffic_diversion', 'train_disruption',
  'weather_warning', 'civic_notice'] as const

type Locality = { id: string; name: string; level: string; aliases: string[] | null; pincodes: string[] | null; parent_id: string | null; admin_zone_id: string | null }
type Article = { id: string; city_id: string; title: string; description: string | null; rss_category: string | null; published_at: string | null; url: string; publisher: string | null }

type Result = {
  ref: string
  mumbai_relevant: boolean
  scope: typeof SCOPES[number]
  category: typeof CATEGORIES[number]
  localities: string[]
  duplicate_of: string | null
  alert: null | {
    kind: typeof ALERT_KINDS[number]
    severity: 'info' | 'warning' | 'urgent'
    headline: string
    affected_areas: string[]
    starts_at: string | null
    ends_at: string | null
  }
  event: null | { title: string; starts_at: string | null; ends_at: string | null; venue: string | null; locality: string | null }
}

// ─── Output schema (structured outputs) ─────────────────────────────────────

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] })
const str = { type: 'string' }
const nullableStr = nullable(str)

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['articles'],
  properties: {
    articles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['ref', 'mumbai_relevant', 'scope', 'category', 'localities', 'duplicate_of', 'alert', 'event'],
        properties: {
          ref: str,
          mumbai_relevant: { type: 'boolean' },
          scope: { type: 'string', enum: SCOPES },
          category: { type: 'string', enum: CATEGORIES },
          localities: { type: 'array', items: str },
          duplicate_of: nullableStr,
          alert: nullable({
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'severity', 'headline', 'affected_areas', 'starts_at', 'ends_at'],
            properties: {
              kind: { type: 'string', enum: ALERT_KINDS },
              severity: { type: 'string', enum: ['info', 'warning', 'urgent'] },
              headline: str,
              affected_areas: { type: 'array', items: str },
              starts_at: nullableStr,
              ends_at: nullableStr,
            },
          }),
          event: nullable({
            type: 'object',
            additionalProperties: false,
            required: ['title', 'starts_at', 'ends_at', 'venue', 'locality'],
            properties: { title: str, starts_at: nullableStr, ends_at: nullableStr, venue: nullableStr, locality: nullableStr },
          }),
        },
      },
    },
  },
}

// ─── Prompt ─────────────────────────────────────────────────────────────────

function systemPrompt(localityTable: string) {
  return `You classify news articles for Hypr, a hyperlocal news app for Mumbai residents. For each article, decide:

- mumbai_relevant: true if the story happens in, or directly affects people living in, the Mumbai Metropolitan Region. A national or state story is relevant only if it names a Mumbai-specific impact.
- scope: "hyperlocal" (a specific neighbourhood or a few streets), "city" (Mumbai-wide), "state" (Maharashtra), "national", or "international".
- category: the single best fit.
- localities: refs (like "L12") of every locality from the table below that the story is actually about. Use the most specific level that fits; include a broader locality only if the story names it separately. Match by meaning, not just spelling: landmarks, stations, roads, pincodes and aliases all count (for example, a story about "Santacruz station east" or "Vakola" can match the locality that covers it). Leave it empty if no locality is clearly involved. Never guess.
- duplicate_of: if the article reports the same event as one of the RECENT STORIES (ref "R…") or an earlier article in this batch (ref "A…"), give that ref. Same event means the same incident or announcement, not merely the same topic. Otherwise null.
- alert: only when the article announces a disruption Mumbai residents should act on: a water cut, power outage, road closure, traffic diversion, train disruption or megablock, an IMD weather warning, or a civic notice with a deadline. Otherwise null. headline: under 80 characters, plain and specific (e.g. "Water cut in H/East ward, 10am–10pm Thursday"). affected_areas: place names as written in the article. starts_at / ends_at: ISO 8601 with +05:30 offset if the article gives the time, else null. severity: "urgent" for safety risks or red alerts, "warning" for disruptions, "info" otherwise.
- event: only for a public event people in Mumbai can attend (festival, exhibition, concert, talk, drive, market, sports fixture open to the public). Otherwise null. locality: a locality ref if it clearly matches, else null. Times as for alerts.

Return one entry per article, in order, using each article's ref.

LOCALITIES (ref | name | level | parent | aliases and pincodes):
${localityTable}`
}

// ─── Keyword fallback (used when no API key is set or the model call fails) ─

const KEYWORDS: Record<string, string[]> = {
  crime: ['murder', 'theft', 'robbery', 'arrested', 'fir', 'assault', 'kidnap', 'fraud', 'scam', 'accused', 'custody', 'bail', 'extortion'],
  infrastructure: ['bridge', 'flyover', 'construction', 'metro', 'highway', 'footpath', 'underpass', 'tender', 'coastal road'],
  civic: ['bmc', 'municipal', 'corporator', 'garbage', 'drainage', 'sewage', 'water supply', 'water cut', 'encroachment', 'hawker', 'demolition'],
  traffic: ['traffic', 'jam', 'congestion', 'diversion', 'parking'],
  transport: ['local train', 'railway', 'best bus', 'megablock', 'station', 'airport'],
  weather: ['rain', 'imd', 'monsoon', 'flood', 'waterlogging', 'heatwave'],
  politics: ['mla', 'minister', 'election', 'bjp', 'congress', 'shiv sena', 'ncp', 'assembly'],
  business: ['market', 'startup', 'company', 'investment', 'real estate'],
  culture: ['festival', 'exhibition', 'concert', 'theatre', 'film', 'heritage', 'ganeshotsav'],
  sports: ['cricket', 'football', 'match', 'tournament', 'ipl', 'stadium'],
}

function keywordCategory(text: string) {
  let best = 'other', bestScore = 0
  for (const [cat, kws] of Object.entries(KEYWORDS)) {
    const score = kws.filter((k) => text.includes(k)).length
    if (score > bestScore) { best = cat; bestScore = score }
  }
  return best
}

function escapeRe(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function keywordLocalities(text: string, localities: Locality[]) {
  return localities.filter((l) => {
    const terms = [l.name, ...(l.aliases ?? []), ...(l.pincodes ?? [])].map((t) => t.toLowerCase())
    return terms.some((t) => new RegExp(`\\b${escapeRe(t)}\\b`, 'i').test(text))
  })
}

// ─── Main ───────────────────────────────────────────────────────────────────

export async function classify() {
  const [{ data: localities, error: le }, { data: pending, error: pe }] = await Promise.all([
    db.from('localities').select('id, name, level, aliases, pincodes, parent_id, admin_zone_id').order('name'),
    db.from('articles')
      .select('id, city_id, title, description, rss_category, published_at, url, publisher')
      .eq('classification_status', 'pending')
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(MAX_PER_RUN),
  ])
  if (le) throw new Error(le.message)
  if (pe) throw new Error(pe.message)
  if (!pending?.length) return { ok: true, stats: { classified: 0 } }

  const locs = localities as Locality[]
  const cityWide = locs.find((l) => !l.parent_id && !l.admin_zone_id && /^mumbai/i.test(l.name)) ?? null
  const areaLocs = locs.filter((l) => l.id !== cityWide?.id)

  const useLlm = !!Deno.env.get('ANTHROPIC_API_KEY')
  const stats = { classified: 0, duplicates: 0, alerts: 0, events: 0, llm_batches: 0, keyword_fallbacks: 0, errors: [] as string[] }

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE) as Article[]
    let results: Result[] | null = null
    if (useLlm) {
      try {
        results = await classifyWithLlm(batch, areaLocs)
        stats.llm_batches++
      } catch (e) {
        stats.errors.push((e as Error).message)
      }
    }
    const fromLlm = results !== null
    if (!results) {
      results = batch.map((a, idx) => keywordResult(a, idx, areaLocs))
      stats.keyword_fallbacks++
    }
    await saveResults(batch, results, areaLocs, cityWide, fromLlm, stats)
  }

  return { ok: stats.errors.length === 0, stats }
}

function keywordResult(a: Article, idx: number, locs: Locality[]): Result {
  const text = `${a.title} ${a.description ?? ''}`.toLowerCase()
  const matched = keywordLocalities(text, locs)
  return {
    ref: `A${idx + 1}`,
    mumbai_relevant: matched.length > 0 || /\bmumbai\b|\bbmc\b/.test(text),
    scope: matched.length > 0 ? 'hyperlocal' : 'city',
    category: keywordCategory(text) as Result['category'],
    localities: matched.map((l) => `L${locs.indexOf(l) + 1}`),
    duplicate_of: null,
    alert: null,
    event: null,
  }
}

let client: Anthropic | null = null

async function classifyWithLlm(batch: Article[], locs: Locality[]): Promise<Result[]> {
  client ??= new Anthropic()
  const byId = new Map(locs.map((l) => [l.id, l]))

  const localityTable = locs.map((l, i) => {
    const parent = l.parent_id ? byId.get(l.parent_id)?.name ?? '' : ''
    const extra = [...(l.aliases ?? []), ...(l.pincodes ?? [])].join(', ')
    return `L${i + 1} | ${l.name} | ${l.level} | ${parent} | ${extra}`
  }).join('\n')

  const since = new Date(Date.now() - RECENT_WINDOW_H * 3600_000).toISOString()
  const { data: recent } = await db
    .from('articles')
    .select('id, title')
    .eq('classification_status', 'done')
    .is('duplicate_of', null)
    .gte('published_at', since)
    .order('published_at', { ascending: false })
    .limit(250)

  const recentList = (recent ?? []).map((r, i) => `R${i + 1}: ${r.title}`).join('\n') || '(none)'
  const now = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short' })
  const articleList = batch.map((a, i) => {
    const when = a.published_at ? ` (published ${a.published_at})` : ''
    const desc = (a.description ?? '').replace(/\s+/g, ' ').slice(0, 600)
    return `A${i + 1} [${a.publisher ?? 'unknown outlet'}]${when}\n${a.title}${desc ? `\n${desc}` : ''}`
  }).join('\n\n')

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    ...(SUPPORTS_FALLBACK ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
    // The locality table is identical on every call, so cache it.
    system: [{ type: 'text', text: systemPrompt(localityTable), cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [{
      role: 'user',
      content: `Current time in Mumbai: ${now}\n\nRECENT STORIES:\n${recentList}\n\nARTICLES TO CLASSIFY:\n${articleList}`,
    }],
  })

  if (response.stop_reason === 'refusal') throw new Error('model declined the batch')
  if (response.stop_reason === 'max_tokens') throw new Error('model output was cut off')
  const text = response.content.find((b) => b.type === 'text')
  if (!text || text.type !== 'text') throw new Error('no text in model response')

  const parsed = JSON.parse(text.text) as { articles: Result[] }
  const recentIds = (recent ?? []).map((r) => r.id)

  // Translate refs back to ids here so saveResults stays model-agnostic.
  return parsed.articles.map((r) => ({
    ...r,
    duplicate_of: r.duplicate_of?.startsWith('R')
      ? recentIds[Number(r.duplicate_of.slice(1)) - 1] ? `id:${recentIds[Number(r.duplicate_of.slice(1)) - 1]}` : null
      : r.duplicate_of,
  }))
}

function parseTime(s: string | null | undefined) {
  if (!s) return null
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

async function saveResults(
  batch: Article[], results: Result[], locs: Locality[], cityWide: Locality | null,
  fromLlm: boolean, stats: { classified: number; duplicates: number; alerts: number; events: number; errors: string[] },
) {
  const byRef = new Map(results.map((r) => [r.ref, r]))
  const refToLoc = (ref: string) => locs[Number(ref.replace(/^L/, '')) - 1]
  const classifier = fromLlm ? `llm:${MODEL}` : 'keyword'

  for (let i = 0; i < batch.length; i++) {
    const a = batch[i]
    const r = byRef.get(`A${i + 1}`)
    if (!r) continue // left pending; the next run retries it

    let duplicateOf: string | null = null
    if (r.duplicate_of?.startsWith('id:')) duplicateOf = r.duplicate_of.slice(3)
    else if (r.duplicate_of?.startsWith('A')) {
      const j = Number(r.duplicate_of.slice(1)) - 1
      if (j >= 0 && j < i) duplicateOf = batch[j].id
    }
    if (duplicateOf === a.id) duplicateOf = null

    const { error } = await db.from('articles').update({
      category: r.category,
      scope: r.scope,
      classifier,
      duplicate_of: duplicateOf,
      classification_status: 'done',
    }).eq('id', a.id)
    if (error) { stats.errors.push(error.message); continue }
    stats.classified++
    if (duplicateOf) { stats.duplicates++; continue }

    // Locality links. Stories outside Mumbai get none, so they drop out of locality feeds.
    const matched = r.localities.map(refToLoc).filter(Boolean) as Locality[]
    const links = matched.map((l) => ({ article_id: a.id, locality_id: l.id, confidence: fromLlm ? 0.9 : 0.7, method: fromLlm ? 'ai' : 'keyword' }))
    if (links.length === 0 && r.mumbai_relevant && cityWide && r.scope !== 'national' && r.scope !== 'international') {
      links.push({ article_id: a.id, locality_id: cityWide.id, confidence: fromLlm ? 0.8 : 0.6, method: fromLlm ? 'ai' : 'keyword' })
    }
    if (links.length) {
      const { error: linkErr } = await db.from('article_localities').upsert(links, { onConflict: 'article_id,locality_id', ignoreDuplicates: true })
      if (linkErr) stats.errors.push(linkErr.message)
    }

    if (r.alert && r.mumbai_relevant) {
      const starts = parseTime(r.alert.starts_at) ?? a.published_at ?? new Date().toISOString()
      const ends = parseTime(r.alert.ends_at) ?? new Date(Date.parse(starts) + 12 * 3600_000).toISOString()
      if (Date.parse(ends) > Date.now()) {
        const { data: alert, error: alertErr } = await db.from('civic_alerts').upsert({
          city_id: a.city_id,
          kind: r.alert.kind,
          severity: r.alert.severity,
          headline: r.alert.headline.slice(0, 120),
          details: a.title,
          affected_areas: r.alert.affected_areas,
          source: a.publisher ?? 'News report',
          starts_at: starts,
          ends_at: ends,
          source_article_id: a.id,
        }, { onConflict: 'source_article_id' }).select('id').single()
        if (alertErr) stats.errors.push(alertErr.message)
        else {
          stats.alerts++
          const alertLocs = matched.length ? matched : cityWide ? [cityWide] : []
          // alert_localities has no unique key, so replace this alert's links rather than upsert.
          if (alertLocs.length) {
            await db.from('alert_localities').delete().eq('alert_id', alert.id)
            await db.from('alert_localities').insert(alertLocs.map((l) => ({ alert_id: alert.id, locality_id: l.id })))
          }
        }
      }
    }

    if (r.event && r.mumbai_relevant) {
      const starts = parseTime(r.event.starts_at)
      const loc = (r.event.locality ? refToLoc(r.event.locality) : undefined) ?? matched[0]
      if (starts && Date.parse(starts) > Date.now() && loc) {
        const { error: evErr } = await db.from('local_events').upsert({
          city_id: a.city_id,
          locality_id: loc.id,
          title: r.event.title.slice(0, 140),
          starts_at: starts,
          ends_at: parseTime(r.event.ends_at),
          venue: r.event.venue ?? loc.name,
          category: 'culture',
          source_url: a.url,
          source_article_id: a.id,
        }, { onConflict: 'source_article_id' })
        if (evErr) stats.errors.push(evErr.message)
        else stats.events++
      }
    }
  }
}
