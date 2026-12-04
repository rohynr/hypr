// Imports Mumbai essentials (police, fire, hospitals, pharmacies, train and
// metro stations) from OpenStreetMap into public.facilities.
//
//   node --env-file=.env.local scripts/import-osm-facilities.mjs [--dry-run]
//
// Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY. Safe to re-run:
// rows are upserted by osm_id. Data © OpenStreetMap contributors (ODbL), so
// the app must show that attribution wherever this data appears.

import { createClient } from '@supabase/supabase-js'

const DRY_RUN = process.argv.includes('--dry-run')
const BBOX = '18.89,72.77,19.28,72.99' // south,west,north,east — Mumbai city + suburbs

const QUERY = `[out:json][timeout:120];
(
  nwr["amenity"="police"](${BBOX});
  nwr["amenity"="fire_station"](${BBOX});
  nwr["amenity"="hospital"](${BBOX});
  nwr["amenity"="pharmacy"](${BBOX});
  nwr["railway"="station"](${BBOX});
);
out center tags;`

function kindOf(t) {
  if (t.amenity === 'police') return 'police_station'
  if (t.amenity === 'fire_station') return 'fire_station'
  if (t.amenity === 'hospital') return 'hospital'
  if (t.amenity === 'pharmacy') return t.opening_hours === '24/7' ? 'pharmacy_24x7' : 'pharmacy'
  if (t.railway === 'station') return /subway|light_rail|monorail/.test(t.station ?? '') ? 'metro_station' : 'railway_station'
  return null
}

function address(t) {
  const parts = [
    [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' '),
    t['addr:suburb'] ?? t['addr:neighbourhood'],
  ].filter(Boolean)
  return parts.join(', ') || t['addr:full'] || ''
}

// Public Overpass servers are often busy; try each a few times.
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter']

async function overpass() {
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const server of SERVERS) {
      try {
        const res = await fetch(server, {
          method: 'POST',
          headers: { 'User-Agent': 'HyprBot/1.0 (facilities import)', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ data: QUERY }),
          signal: AbortSignal.timeout(150000),
        })
        const body = await res.text()
        if (res.ok && body.startsWith('{')) return JSON.parse(body)
        console.warn(`${server}: HTTP ${res.status} (busy or error), retrying`)
      } catch (e) {
        console.warn(`${server}: ${e.message}`)
      }
    }
    await new Promise((r) => setTimeout(r, 10000 * (attempt + 1)))
  }
  throw new Error('All Overpass servers failed; try again later.')
}

const { elements } = await overpass()

let supabase = null
let cityId = null
if (!DRY_RUN) {
  if (!process.env.SUPABASE_SECRET_KEY) throw new Error('SUPABASE_SECRET_KEY is not set')
  supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false },
  })
  const { data: city, error } = await supabase.from('cities').select('id').eq('name', 'Mumbai').single()
  if (error) throw new Error(error.message)
  cityId = city.id
}

const rows = []
for (const e of elements) {
  const t = e.tags ?? {}
  const kind = kindOf(t)
  const lat = e.lat ?? e.center?.lat
  const lon = e.lon ?? e.center?.lon
  const name = t['name:en'] ?? t.name
  if (!kind || !name || lat == null || lon == null) continue
  rows.push({
    osm_id: `${e.type}/${e.id}`,
    city_id: cityId,
    kind,
    name,
    address_line: address(t),
    phone: t.phone ?? t['contact:phone'] ?? null,
    lat,
    lon,
    is_24x7: t.opening_hours === '24/7' || ['police_station', 'fire_station'].includes(kind),
    updated_at: new Date().toISOString(),
  })
}

const counts = rows.reduce((c, r) => ({ ...c, [r.kind]: (c[r.kind] ?? 0) + 1 }), {})
console.log(`${rows.length} facilities from ${elements.length} OSM elements`, counts)
if (DRY_RUN) process.exit(0)

for (let i = 0; i < rows.length; i += 500) {
  const { error } = await supabase.from('facilities').upsert(rows.slice(i, i + 500), { onConflict: 'osm_id' })
  if (error) throw new Error(error.message)
}
console.log('Import complete.')
