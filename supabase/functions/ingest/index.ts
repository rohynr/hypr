// Hypr ingestion pipeline. Called by Supabase Cron (see migrations/*_pipeline_cron.sql):
//   POST /functions/v1/ingest?step=poll|classify|images|health
// Each call is recorded in public.ingest_runs.

import { db } from './db.ts'
import { poll } from './poll.ts'
import { classify } from './classify.ts'
import { images } from './images.ts'
import { health, pingHeartbeat } from './health.ts'

type StepResult = { ok: boolean; stats: unknown }

const STEPS: Record<string, () => Promise<StepResult>> = { poll, classify, images, health }

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

let cachedToken: string | null = null

/** The token lives in Vault (created by the cron migration); an env var overrides it. */
async function expectedToken() {
  if (cachedToken) return cachedToken
  const fromEnv = Deno.env.get('INGEST_TOKEN')
  if (fromEnv) return (cachedToken = fromEnv)
  const { data } = await db.rpc('hypr_ingest_token')
  return (cachedToken = (data as string | null) ?? null)
}

Deno.serve(async (req) => {
  const expected = await expectedToken()
  const given = req.headers.get('x-ingest-token') ?? ''
  if (!expected || !timingSafeEqual(given, expected)) {
    return new Response('Unauthorized', { status: 401 })
  }

  const step = new URL(req.url).searchParams.get('step') ?? ''
  const run = STEPS[step]
  if (!run) return new Response(`Unknown step "${step}"`, { status: 400 })

  const { data: row } = await db.from('ingest_runs').insert({ step }).select('id').single()

  let result: StepResult
  let error: string | null = null
  try {
    result = await run()
  } catch (e) {
    error = (e as Error).message
    result = { ok: false, stats: null }
  }

  if (row) {
    await db.from('ingest_runs')
      .update({ finished_at: new Date().toISOString(), ok: result.ok, stats: result.stats, error })
      .eq('id', row.id)
  }
  if (step === 'poll' && result.ok) await pingHeartbeat()

  return Response.json({ step, ...result, error }, { status: error ? 500 : 200 })
})
