# Hypr news pipeline

Live since 2026-12-04. It runs inside Supabase with no servers to manage.

## What runs, and when

| Job | Every | What it does |
|---|---|---|
| Fetch | 15 min | Reads 12 news feeds plus Google News searches for 8 localities at a time |
| Sort | 5 min | AI tags each new story with its localities, category, duplicates, alerts and events |
| Images | 15 min | Finds a picture for new stories |
| Health | 30 min | Sends a phone alert if no news arrives for 2 hours (needs `ALERT_WEBHOOK_URL`) |

## Is it working?

Supabase dashboard → SQL Editor → run:

```sql
select step, started_at, ok, error, stats from ingest_runs order by started_at desc limit 10;
```

`ok = true` on recent rows means it's working.

## Settings

Change these in Supabase dashboard → Edge Functions → Secrets.

| Secret | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Turns on AI sorting. Without it, stories are sorted by simple keyword matching. |
| `CLASSIFIER_MODEL` | Optional. Leave unset for Claude Haiku 5.5, or set `claude-opus-5-5` for more accuracy at higher cost. |
| `ALERT_WEBHOOK_URL` | Optional. An `https://ntfy.sh/<your-topic>` address for phone alerts. |

## Pausing or stopping it

```sql
select cron.unschedule('hypr-poll');      -- stop fetching (same for hypr-classify, hypr-images, hypr-health)
```

## Files

- `functions/ingest/`: the code for the function.
- `migrations/`: the database changes that were applied.
- `../scripts/import-osm-facilities.mjs`, `../scripts/geocode-localities.mjs`: one-off data imports. Essentials data is © OpenStreetMap contributors.
