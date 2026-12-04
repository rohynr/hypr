-- "Nearest essentials" should show the main places, not every small clinic or chemist.
-- Adds facilities.is_major and makes nearby_facilities prefer major places.

alter table public.facilities add column if not exists is_major boolean not null default true;

-- Hospitals: only well-known, government or municipal ones count as major.
update public.facilities set is_major = false where kind = 'hospital';

with tags as (
  select e->>'type' || '/' || (e->>'id') as osm_id, e->'tags' as t
  from net._http_response r, jsonb_array_elements(r.content::jsonb->'elements') e
  where r.id = 2 and e->'tags'->>'amenity' = 'hospital'
)
update public.facilities f set is_major = true
from tags
where f.osm_id = tags.osm_id
  and f.kind = 'hospital'
  and f.name !~* '(clinic|dental|dentist|nursing|eye|maternity|skin|derma|ivf|fertility|physio|ayurved|homeo|diagnostic|lab\M|scan|polyclinic|vein|piles|ortho|child|women|dispensary|veterinary|pet|animal|ambulance|blood bank|life sciences|health ventures|health-check|netrapuja)'
  and ( tags.t ? 'wikidata'
     or (tags.t->>'operator:type' in ('government','public') and f.name ~* 'hospital')
     or f.name ~* '(municipal|muncipal|municipalty|govt|government|bmc|medical college|\mKEM\M|sion hospital|nair|cooper|bhabha|rajawadi|j\.? ?j\.? hospital|jamshedjee|st\.? george|tata memorial|nanavati|lilavati|hinduja|kokilaben|fortis|jaslok|breach candy|bombay hospital|wockhardt|holy family|holy spirit|saifee hospital|hiranandani|apollo|somaiya|seven ?hills|guru nanak|asian heart|bhatia|masina|jupiter|h\.? ?n\.? reliance|raheja|godrej|shushrusha|surana|criticare|zen multi|sushrut|prince aly|wadia|esic|esis|railway hospital|cama|kasturba|shatabdi|trauma|siddar?th|v\.? ?n\.? desai|m\.? ?w\.? desai|mahatma gandhi memorial|lokmanya|ramakrishna mission|metropolitan heart|suchak|parakh|inlaks)');

-- Hand-entered hospitals (no OSM id) were picked deliberately; keep them major.
update public.facilities set is_major = true where kind = 'hospital' and osm_id is null;

-- Pharmacies: 24x7 ones and the big chains.
update public.facilities set is_major = (is_24x7 or name ~* '(apollo|wellness forever|noble|medplus|guardian|frank ross|netmeds|truemeds|tata 1mg)')
where kind = 'pharmacy';

-- A non-major place only wins if it is at least 5 km closer than the nearest major one.
create or replace function public.nearby_facilities(p_lat double precision, p_lon double precision, p_per_kind integer default 2)
returns table(id uuid, kind text, name text, address_line text, phone text, is_24x7 boolean, lat double precision, lon double precision, distance_m double precision)
language sql stable
as $$
  with ranked as (
    select f.id, f.kind::text, f.name, f.address_line, f.phone, f.is_24x7, f.lat, f.lon, f.is_major,
           6371000 * 2 * asin(sqrt(
             power(sin(radians(f.lat - p_lat) / 2), 2) +
             cos(radians(p_lat)) * cos(radians(f.lat)) * power(sin(radians(f.lon - p_lon) / 2), 2)
           )) as distance_m
    from public.facilities f
    where f.lat is not null and f.lon is not null
      and f.lat between p_lat - 0.1 and p_lat + 0.1
      and f.lon between p_lon - 0.1 and p_lon + 0.1
  )
  select id, kind, name, address_line, phone, is_24x7, lat, lon, distance_m
  from (
    select r.*, row_number() over (
      partition by r.kind
      order by r.distance_m + case when r.is_major then 0 else 5000 end
    ) as rn
    from ranked r
  ) x
  where rn <= p_per_kind
  order by distance_m;
$$;
