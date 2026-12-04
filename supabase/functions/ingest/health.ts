import { db } from './db.ts'

// Alert if no new article has arrived for this long.
const STALE_AFTER_MIN = 120
// Don't repeat the same alert more often than this.
const REALERT_AFTER_MIN = 360

/**
 * Sends a short text alert. ALERT_WEBHOOK_URL can be an ntfy.sh topic URL
 * (free phone push, no account) or any endpoint that accepts a plain-text POST.
 */
export async function notify(message: string) {
  const url = Deno.env.get('ALERT_WEBHOOK_URL')
  if (!url) return false
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Title: 'Hypr pipeline', Tags: 'warning' },
    body: message,
    signal: AbortSignal.timeout(10000),
  })
  return res.ok
}

/** Dead-man's switch (e.g. healthchecks.io): alerts you if pings stop, even if cron itself dies. */
export async function pingHeartbeat() {
  const url = Deno.env.get('HEARTBEAT_URL')
  if (!url) return
  await fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => {})
}

export async function health() {
  const { data: latest } = await db
    .from('articles')
    .select('fetched_at')
    .order('fetched_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  const { count: pending } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .eq('classification_status', 'pending')

  const { data: failedRuns } = await db
    .from('ingest_runs')
    .select('step, error')
    .eq('ok', false)
    .gte('started_at', new Date(Date.now() - 3600_000).toISOString())

  const ageMin = latest ? Math.round((Date.now() - Date.parse(latest.fetched_at)) / 60000) : Infinity
  const problems: string[] = []
  if (ageMin > STALE_AFTER_MIN) problems.push(`No new articles for ${ageMin} min.`)
  if ((pending ?? 0) > 500) problems.push(`${pending} articles waiting for classification.`)
  if ((failedRuns?.length ?? 0) >= 3) problems.push(`${failedRuns!.length} failed runs in the last hour (latest: ${failedRuns![0].step}: ${failedRuns![0].error}).`)

  const stats = { latest_article_age_min: ageMin, pending, failed_runs_1h: failedRuns?.length ?? 0, problems }
  if (problems.length === 0) return { ok: true, stats }

  const { data: last } = await db.from('pipeline_state').select('updated_at').eq('key', 'last_alert').maybeSingle()
  const minsSince = last ? (Date.now() - Date.parse(last.updated_at)) / 60000 : Infinity
  if (minsSince > REALERT_AFTER_MIN) {
    const sent = await notify(`Hypr feed problem:\n${problems.join('\n')}`)
    if (sent) {
      await db.from('pipeline_state').upsert({ key: 'last_alert', value: { problems }, updated_at: new Date().toISOString() })
    }
  }
  return { ok: false, stats }
}
