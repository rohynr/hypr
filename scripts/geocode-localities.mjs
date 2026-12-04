// Fills in lat/lon for localities that don't have them, using OpenStreetMap
// Nominatim (max 1 request per second, per its usage policy).
//
//   node --env-file=.env.local scripts/geocode-localities.mjs [--dry-run]
//
// Needs NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (read)
// and SUPABASE_SECRET_KEY (write). Only touches rows where lat is null.

import { createClient } from '@supabase/supabase-js'

const DRY_RUN = process.argv.includes('--dry-run')
const VIEWBOX = '72.77,19.28,72.99,18.89' // west,north,east,south

const reader = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)
const writer = DRY_RUN ? null : createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false },
})
if (!DRY_RUN && !process.env.SUPABASE_SECRET_KEY) throw new Error('SUPABASE_SECRET_KEY is not set')

const { data: localities, error } = await reader.from('localities').select('id, name, level, parent_id, lat').is('lat', null)
if (error) throw new Error(error.message)
const names = new Map((await reader.from('localities').select('id, name')).data.map((l) => [l.id, l.name]))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// featuretype=settlement prefers neighbourhood/suburb points over a building
// that happens to share the name; the second pass drops it.
async function geocode(q, settlementOnly) {
  const params = { q, format: 'jsonv2', limit: '1', countrycodes: 'in', viewbox: VIEWBOX, bounded: '1' }
  if (settlementOnly) params.featuretype = 'settlement'
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams(params)}`
  const res = await fetch(url, { headers: { 'User-Agent': 'HyprBot/1.0 (locality geocoding)' } })
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`)
  const [hit] = await res.json()
  return hit ? { lat: Number(hit.lat), lon: Number(hit.lon), label: hit.display_name } : null
}

let found = 0
const missing = []
for (const l of localities) {
  const parent = l.parent_id ? names.get(l.parent_id) : null
  const queries = [parent ? `${l.name}, ${parent}, Mumbai` : null, `${l.name}, Mumbai`].filter(Boolean)
  let hit = null
  outer: for (const settlementOnly of [true, false]) {
    for (const q of queries) {
      hit = await geocode(q, settlementOnly)
      await sleep(1100)
      if (hit) break outer
    }
  }
  if (!hit) { missing.push(l.name); continue }
  found++
  console.log(`${l.name.padEnd(28)} ${hit.lat.toFixed(5)}, ${hit.lon.toFixed(5)}  ${hit.label.slice(0, 70)}`)
  if (DRY_RUN) console.error(JSON.stringify({ id: l.id, lat: hit.lat, lon: hit.lon }))
  if (writer) {
    const { error: e } = await writer.from('localities').update({ lat: hit.lat, lon: hit.lon }).eq('id', l.id)
    if (e) console.error(`  ! ${e.message}`)
  }
}
console.log(`\nGeocoded ${found}/${localities.length}.`)
if (missing.length) console.log(`Not found (they fall back to their parent locality): ${missing.join(', ')}`)
