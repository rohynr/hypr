-- Hypr ingestion pipeline v2
-- Replaces the GitHub Actions poller with Supabase Cron + an Edge Function,
-- makes public (anon) access read-only, adds new sources, and adds the
-- columns the LLM classifier and OSM import need.
--
-- Safe to re-run: every statement is idempotent.
-- Run BEFORE scheduling the cron jobs (see 20261204120100_pipeline_cron.sql).

-- ─── 1. New columns ───────────────────────────────────────────────────────────

alter table public.articles
  add column if not exists publisher        text,         -- outlet name (Google News items carry the real publisher)
  add column if not exists scope            text,         -- hyperlocal | city | state | national | international
  add column if not exists classifier       text,         -- 'keyword' or 'llm:<model>'
  add column if not exists image_checked_at timestamptz;  -- stops the image fetcher retrying the same pages forever

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'articles_scope_check') then
    alter table public.articles add constraint articles_scope_check
      check (scope is null or scope in ('hyperlocal','city','state','national','international'));
  end if;
end $$;

create index if not exists articles_pending_idx
  on public.articles (published_at desc) where classification_status = 'pending';
create index if not exists articles_fetched_at_idx on public.articles (fetched_at desc);

alter table public.feed_sources
  add column if not exists kind text not null default 'rss';  -- 'rss' | 'gnews_locality'

alter table public.localities
  add column if not exists gnews_polled_at timestamptz;

alter table public.civic_alerts
  add column if not exists source_article_id uuid references public.articles(id) on delete set null;
-- Full (not partial) unique index so upserts can target it; NULLs never collide.
create unique index if not exists civic_alerts_source_article_uidx on public.civic_alerts (source_article_id);

alter table public.local_events
  add column if not exists source_article_id uuid references public.articles(id) on delete set null;
create unique index if not exists local_events_source_article_uidx on public.local_events (source_article_id);

alter table public.facilities
  add column if not exists osm_id text;
-- OSM has many places sharing a name (chain pharmacies, "Police Chowky").
-- osm_id is the identity now.
alter table public.facilities drop constraint if exists facilities_city_name_unique;
create unique index if not exists facilities_osm_id_uidx on public.facilities (osm_id);

-- Extend the enums the classifier and OSM import write to.
-- (ADD VALUE is fine inside a transaction as long as the new values aren't used in it.)
alter type public.alert_kind       add value if not exists 'traffic_diversion';
alter type public.alert_kind       add value if not exists 'train_disruption';
alter type public.facility_kind    add value if not exists 'pharmacy';
alter type public.article_category add value if not exists 'transport';
alter type public.article_category add value if not exists 'weather';
alter type public.article_category add value if not exists 'health';
alter type public.article_category add value if not exists 'education';
alter type public.article_category add value if not exists 'environment';

-- ─── 2. Pipeline bookkeeping ─────────────────────────────────────────────────

create table if not exists public.ingest_runs (
  id          bigserial primary key,
  step        text not null,               -- poll | classify | images | health
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  stats       jsonb,
  error       text
);
create index if not exists ingest_runs_step_started_idx on public.ingest_runs (step, started_at desc);

create table if not exists public.pipeline_state (
  key        text primary key,
  value      jsonb,
  updated_at timestamptz not null default now()
);

-- Internal tables: no public access at all (service key bypasses RLS).
alter table public.ingest_runs    enable row level security;
alter table public.pipeline_state enable row level security;

-- ─── 3. Nearest facilities (used by /api/around/facilities) ─────────────────

create or replace function public.nearby_facilities(p_lat double precision, p_lon double precision, p_per_kind int default 2)
returns table (id uuid, kind text, name text, address_line text, phone text, is_24x7 boolean,
               lat double precision, lon double precision, distance_m double precision)
language sql stable as $$
  with ranked as (
    select f.id, f.kind::text, f.name, f.address_line, f.phone, f.is_24x7, f.lat, f.lon,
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
  from (select r.*, row_number() over (partition by r.kind order by r.distance_m) as rn from ranked r) x
  where rn <= p_per_kind
  order by distance_m;
$$;

-- ─── 3b. Feed view: show the real outlet for Google News items, expose scope ─
-- Same definition as before, with source_name now preferring articles.publisher
-- and two columns appended at the end.

create or replace view public.feed as
 select a.id, a.title, a.description, a.url, a.image_url, a.author, a.published_at,
        a.category, a.rss_category,
        c.id as city_id, c.name as city_name,
        fs.id as source_id, coalesce(a.publisher, fs.name) as source_name, fs.url as source_url, fs.credibility_tier,
        l.id as locality_id, l.name as locality_name, l.level as locality_level,
        parent.name as parent_locality_name,
        az.id as admin_zone_id, az.zone_code, az.display_name as admin_zone_display_name,
        al.confidence, al.method,
        a.scope, a.publisher
   from article_localities al
   join articles a on a.id = al.article_id
   join localities l on l.id = al.locality_id
   left join localities parent on parent.id = l.parent_id
   join cities c on c.id = a.city_id
   join feed_sources fs on fs.id = a.source_id
   left join admin_zones az on az.id = l.admin_zone_id
  where al.confidence >= 0.6 and a.duplicate_of is null;

-- ─── 4. Sources ──────────────────────────────────────────────────────────────

-- National feeds flood locality feeds with non-Mumbai news. Turn them off.
update public.feed_sources set is_active = false
where url in ('https://feeds.feedburner.com/ndtvnews-india-news',
              'https://timesofindia.indiatimes.com/rssfeeds/3908999.cms');

insert into public.feed_sources (city_id, name, url, is_active, poll_interval_minutes, kind)
select c.id, s.name, s.url, true, 15, s.kind
from public.cities c
cross join (values
  ('Mid-day – Mumbai',              'https://www.mid-day.com/Resources/midday/rss/mumbai-news.xml', 'rss'),
  ('Hindustan Times – Mumbai',      'https://www.hindustantimes.com/feeds/rss/cities/mumbai-news/rssfeed.xml', 'rss'),
  ('Google News – Water cuts',      'https://news.google.com/rss/search?q=Mumbai+%22water+cut%22+OR+%22water+supply%22+BMC+when:2d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Power cuts',      'https://news.google.com/rss/search?q=Mumbai+%22power+cut%22+OR+%22power+outage%22+OR+%22power+supply%22+when:2d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Traffic',         'https://news.google.com/rss/search?q=Mumbai+traffic+diversion+OR+%22road+closed%22+OR+%22traffic+advisory%22+when:2d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Local trains',    'https://news.google.com/rss/search?q=Mumbai+local+train+OR+megablock+OR+%22Central+Railway%22+OR+%22Western+Railway%22+when:2d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Weather',         'https://news.google.com/rss/search?q=Mumbai+IMD+OR+%22orange+alert%22+OR+%22yellow+alert%22+OR+%22red+alert%22+rain+when:2d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Mumbai events',   'https://news.google.com/rss/search?q=Mumbai+festival+OR+exhibition+OR+%22this+weekend%22+OR+concert+when:3d&hl=en-IN&gl=IN&ceid=IN:en', 'rss'),
  ('Google News – Localities',      'gnews:localities', 'gnews_locality')
) as s(name, url, kind)
where c.name = 'Mumbai'
  and not exists (select 1 from public.feed_sources f where f.url = s.url);

-- ─── 5. Public access becomes read-only ──────────────────────────────────────
-- The old poller wrote with the publishable (anon) key, so anon could write to
-- shared tables. Drop every anon/public write policy on the shared tables and
-- make sure a read policy exists. User-owned tables (users, bookmarks,
-- comments, civic_issues) are left alone.

do $$
declare
  t text;
  p record;
  shared_tables text[] := array['articles','article_localities','feed_sources','localities',
                                'cities','admin_zones','civic_alerts','alert_localities',
                                'local_events','facilities','officials'];
begin
  foreach t in array shared_tables loop
    if to_regclass('public.' || t) is null then continue; end if;

    for p in select policyname from pg_policies
             where schemaname = 'public' and tablename = t
               and cmd in ('INSERT','UPDATE','DELETE','ALL')
               and (roles && array['anon','public']::name[])
    loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;

    execute format('alter table public.%I enable row level security', t);

    if not exists (select 1 from pg_policies
                   where schemaname = 'public' and tablename = t and cmd = 'SELECT'
                     and (roles && array['anon','public']::name[])) then
      execute format('create policy %I on public.%I for select to anon, authenticated using (true)',
                     t || '_public_read', t);
    end if;
  end loop;
end $$;
