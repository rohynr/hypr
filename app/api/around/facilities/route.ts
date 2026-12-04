import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!
)

const KIND_ORDER: Record<string, number> = {
  police_station: 1,
  fire_station:   2,
  hospital:       3,
  ward_office:    4,
  pharmacy_24x7:  5,
  pharmacy:       6,
  railway_station:7,
  metro_station:  8,
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url)
  const adminZoneId = searchParams.get('admin_zone_id')
  const cityId      = searchParams.get('city_id')

  if (!cityId) {
    return NextResponse.json({ error: 'city_id is required' }, { status: 400 })
  }

  // Preferred: nearest facilities by distance from the locality (OSM data).
  const localityId = searchParams.get('locality_id')
  if (localityId) {
    const { data: loc } = await supabase
      .from('localities')
      .select('lat, lon, parent_id, admin_zone_id')
      .eq('id', localityId)
      .maybeSingle()

    let lat = loc?.lat as number | null | undefined
    let lon = loc?.lon as number | null | undefined
    if ((lat == null || lon == null) && loc?.parent_id) {
      const { data: parent } = await supabase.from('localities').select('lat, lon').eq('id', loc.parent_id).maybeSingle()
      lat = parent?.lat
      lon = parent?.lon
    }
    // Still unknown: use the centre of the other localities in the same ward.
    if ((lat == null || lon == null) && loc?.admin_zone_id) {
      const { data: wardLocs } = await supabase
        .from('localities')
        .select('lat, lon')
        .eq('admin_zone_id', loc.admin_zone_id)
        .not('lat', 'is', null)
      if (wardLocs && wardLocs.length > 0) {
        lat = wardLocs.reduce((s, l) => s + (l.lat as number), 0) / wardLocs.length
        lon = wardLocs.reduce((s, l) => s + (l.lon as number), 0) / wardLocs.length
      }
    }

    if (lat != null && lon != null) {
      const { data, error } = await supabase.rpc('nearby_facilities', { p_lat: lat, p_lon: lon, p_per_kind: 1 })
      if (!error && data && data.length > 0) {
        const rows = data as { kind: string; distance_m: number }[]
        // One chemist is enough: skip the regular one if a 24x7 one is closer.
        const allDay = rows.find(f => f.kind === 'pharmacy_24x7')
        const facilities = rows
          .filter(f => !(f.kind === 'pharmacy' && allDay && allDay.distance_m <= f.distance_m))
          .sort((a, b) => (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99) || a.distance_m - b.distance_m)
        return NextResponse.json({ facilities })
      }
    }
  }

  // Fallback: hand-entered facilities by ward.

  // Ward-specific facilities (police, fire, ward office)
  const wardQuery = supabase
    .from('facilities')
    .select('id, kind, name, address_line, phone, is_24x7')
    .eq('city_id', cityId)
    // Only hand-entered facilities here. OSM places have no ward, so without
    // this filter "not tied to a ward" would mean all 1,500+ of them.
    .is('osm_id', null)

  if (adminZoneId) {
    wardQuery.eq('jurisdiction_admin_zone_id', adminZoneId)
  } else {
    // No ward known — only fetch city-wide facilities
    wardQuery.is('jurisdiction_admin_zone_id', null)
  }

  const { data: wardFacilities, error: wardError } = await wardQuery

  if (wardError) {
    return NextResponse.json({ error: wardError.message }, { status: 500 })
  }

  // City-wide facilities with no jurisdiction (hospitals, pharmacies)
  // Only fetch these separately if we already have a ward filter above
  let cityFacilities: typeof wardFacilities = []
  if (adminZoneId) {
    const { data, error } = await supabase
      .from('facilities')
      .select('id, kind, name, address_line, phone, is_24x7')
      .eq('city_id', cityId)
      .is('jurisdiction_admin_zone_id', null)
      .is('osm_id', null)

    if (!error && data) cityFacilities = data
  }

  const all = [...(wardFacilities ?? []), ...cityFacilities]

  // Deduplicate by id and sort by kind priority
  const seen = new Set<string>()
  const unique = all
    .filter(f => { if (seen.has(f.id)) return false; seen.add(f.id); return true })
    .sort((a, b) => (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99))

  return NextResponse.json({ facilities: unique })
}
