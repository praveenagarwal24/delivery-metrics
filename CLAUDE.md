# delivery-metrics

Spyne Delivery Metrics dashboard.

## What this is

- **Type B** — a long-running web server (a container on ECS Fargate behind a
  load balancer). The dashboard itself is a static single-page app
  (`public/index.html` + `public/engine-360.js` + `public/config.json` +
  `public/access.json`), but it is wrapped in a minimal Express server
  (`server.js`) because every internal Spyne app must enforce a server-side
  Google sign-in and expose an unauthenticated `/health` — neither of which
  static hosting can do on its own. The provided CI build/deploy files build and
  push a Docker image to ECR and deploy a container, which is ECS Fargate, not
  S3+CloudFront.

## Running on Spyne AWS

- Runs on **Spyne's own AWS** as a container (ECS Fargate), served at
  **https://delivery-metrics.spyne.ai**.
- The pipeline **builds from the `aws-prod` branch**.
- Listens on `PORT` (default `3000`), bound to `0.0.0.0`.

## Configuration

- **All runtime config comes from one env var, `APP_SECRETS`** — a JSON string,
  parsed once at startup. The app fails fast at boot naming any missing key.
- Required keys (names only; the values live only in AWS, never in the code):
  `CLIENT_ID`, `CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_ALLOWED_DOMAIN`,
  `AUTH_SECRET`.
- Optional keys: `NAME` (the service name reported by `/health`),
  `ALLOWED_EMAILS` (comma-separated; when set, only those addresses may sign in),
  `PORT`, and `CLICKHOUSE_URL` / `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD`
  (copied from the shared delivery ClickHouse secret) for the live Images tab.
- `DM_DATA_KEY` (optional, 32+ chars, the same value in the 360 Tracker dashboard's APP_SECRETS):
  the 360 tab's data then comes through this server (`/api/360/data/*`, `dm360.js`), which checks
  `public/access.json`, so viewers need not be on the 360 dashboard's own allow-list. Without it the
  page reads 360 directly with the user's Google token (only works for people on 360's list).
  `DM_360_BASE` overrides the 360 address (default https://360-tracker-dashboard.spyne.ai).
- **360 tab, last section "SLA missed — SKUs"** (`slaMissedHTML()`, `Engine360.slaMissed`): the 360 Tracker
  Reports tab's list (its `rptAffData`): E2E = Delivered spins over 6h, Tech = the Tech population over 1h, slowest
  first, own period picker + E2E/Tech switch + search + CSV, every filter applies. VIN / spin_sku_id / processing done
  come from `dm-360.json`, where the 360 sync puts `vin`, `sku`, `pd` only on rows that can be on this list
  (`DM_SLA_FIELDS` in its `scripts/sync-data.js`); if the SLA rule changes, change both.

## Images tab: live from ClickHouse

- `live.js` runs `sql/images_vin.sql`, `images_rt.sql`, `images_region.sql`,
  `images_pipeline.sql` (the SQL of Metabase cards 12998 / 13001 / 13000 / 13272)
  read-only on ClickHouse **on view** (since 2026-11-18, after an infra report: the old 15-min 24/7 loop was ~120 runs/day,
  5-13 GB each, ~16% of evening cluster memory): a refresh starts only when someone opens the dashboard and the copy is
  > 60 min old (or missing), or presses **Refresh data** (`POST /api/sheet/refresh`, 15-min cooldown); one refresh and
  one query at a time; a failed tab is retried on a later view, at most every 10 min. No timer, so no runs without
  viewers. Next steps agreed with infra: recompute only open periods; ask DevOps for a materialized sku_timeline. Serves the copy at
  `/api/sheet/<tab>` in Google's gviz table shape. `/api/sheet/status` shows
  when each tab last refreshed and the last error.
- The page reads those four tabs from the server and falls back to the Google
  Sheet when the copy isn't ready or `CLICKHOUSE_*` isn't set. Video, 360,
  quality, incidents and programmes are unchanged.
- `sql/images_ent.sql` (tab `images_ent`, refreshed last in the same loop) feeds the Images
  **"Who pulled Fulfilment & SLA down"** block (`entTopHTML()`): one row per period x region x source x
  segment x enterprise with total / delivered / measured / breached and not-delivered counts by issue
  (`iss_*`). Its `WITH ... base` part is a copy of `images_vin.sql` (plus `issue`), so the block's totals
  match the VIN lane; **if images_vin's base logic changes, copy it into images_ent.sql too.** It has no
  sheet fallback (the block just hides). No Exclude buttons on Images yet (P95/P99 can't be recomputed from aggregates).
- **VIN drill-down** (`images_detail.js`, `GET /api/images/vins`): clicking a row in the "Who pulled down" block
  opens a per-VIN table + CSV. The query is DERIVED at runtime from `sql/images_ent.sql`'s `WITH … base` chain
  (reused, never a 3rd copy) with a per-SKU final SELECT, filtered to the clicked enterprise/issue + the active
  period/region/source/segment; single enterprise + period, `LIMIT 5000`, 5-min cache, single attempt (no retry).
  Add `images_detail.js` to the Dockerfile runner COPY list (modules are copied by name, not `COPY . .`).
- **Hour by hour** (Daily mode, Images): clicking a day (D-n) on any card opens `hoursHTML()` under the cards;
  `GET /api/images/hours` (`images_detail.js` `buildHoursSQL`) reuses images_ent's base (window narrowed to the day) and
  groups by `toStartOfHour(bucket_at)` (`bucket_at` = the timestamp created_day buckets on). Days are UTC days, so the
  hours run 05:30 -> 05:29 IST and add up to the day's point. ~1 GB / 3.5 GB read / ~25 s, 5-min cache. Cost is daily only.
- **Pipeline breakdown / "Where the time goes"** (`pipeHTML()`, tab `images_pipeline`): since 2026-11-17 the SQL makes
  the same periods as `images_vin` (complete weeks W-n, MTD/M-1..M-4, Day-1..Day-7, 4-month window; ~3.4 GB, ~20 s), and
  the block follows the main Daily/Weekly/Monthly switch with its own period picker; the P95 table shows the 4 periods up
  to the picked one. Metabase card 13272 still has only W-1..W-4 + L4W.
- The SQL differs from the cards in one way: SKUs still inside their 6 h window
  and not yet delivered are left out until they're delivered or the 6 h are up.
  **If one of those Metabase cards changes, update its `sql/` file too.**
- **Staging (`/staging`)**: `public/staging/index.html` is the live page with a banner, `STAGING = true`, and
  the Images tabs read from `/api/sheet/<tab>_staging` (no fallback to the sheet). Those come from
  `sql/staging/images_*.sql`, refreshed **hourly** after the live tabs and never retried early. Use it to test
  a logic change on real data before it goes to `sql/`. Last test (accepted, live in `sql/` since 2026-11-02):
  a V2 SKU's day / week / month comes from its clock start (`cycle_start`, = `medias.processedAt`) instead of
  `ai_sku.created_on`; V1 keeps `ai_sku.created_on`. `sql/staging/` is currently the same logic as `sql/`.
  When a test is accepted, copy the change into `sql/` (and the Metabase cards); when it's dropped, reset
  `sql/staging/` to copies of `sql/`.
- `public/config.json` is the separate, non-secret **client** runtime config the
  browser app reads (public Google client id, cost settings). It is not a secret
  and is unrelated to `APP_SECRETS`.

## QC Team Performance (`/qc_team_performance`)

- A **self-contained static page** (`public/qc_team_performance.html`) with its data
  **embedded** — page loads never hit ClickHouse (only the build does). Served via
  the static-html handler; its own `qc` access branch (see Per-page access).
- **Built by `tools/build_qc_dashboard.py`** from `eventila.qc_performance`
  (shift-day bucketing, 36-hour heatmap, per-person drill-downs). It runs the
  queries, assembles the JSON payload, and injects it into
  `tools/qc_dashboard_template.html` (the HTML with a `__DATA__` placeholder).
  Creds from `CLICKHOUSE_URL/USER/PASSWORD` env (set `CH_INSECURE=1` only for local
  testing). To change the layout, edit the template; to change the data/queries,
  edit the script; then run `python3 tools/build_qc_dashboard.py` and commit the
  regenerated `public/qc_team_performance.html`.
- **Refreshed hourly** by `.github/workflows/refresh-qc-dashboard.yml`. The workflow
  lives on **`main`** (scheduled workflows only fire from the default branch) but
  checks out `aws-prod`, rebuilds, and commits the refreshed HTML back to `aws-prod`
  (rebase-safe push, 3 build retries). ClickHouse creds are **repo secrets**
  (`CLICKHOUSE_URL/USER/PASSWORD`). Trigger manually with
  `gh workflow run "Refresh QC dashboard"`.
- **360 product** (staging 2026-11-12, live 2026-11-13). The same build also writes the staging page
  `/qc_team_performance_staging`:
  `public/qc_team_performance_staging.html` from `tools/qc_dashboard_template_staging.html`, the same
  payload as live; try changes there first. Both pages carry the 360 product (360 tab, Product filter on Sessions &
  Breaks, 360 in the person popup). If the 360 queries fail, both pages are written catalog-only. 360 counts follow the user's 360 QC productivity Metabase query (QC-done, non-reprocess rows of
  `360_spin.qc_activity_log` on the IST date of `created_on`; edits from `spin_editing_image_logs`; sequencing /
  placement / wall height from `360_qc_tools_activity_log`); time is **actual**: qc_start_time → qc_done_time per QC log row
  (includes tool use and editing), summed — normal QC (qc_reprocess_time NULL) as "QC time", reprocess rows as a separate
  "Reprocess time" (no per-spin average). No target-minute factors. Sessions for 360 / All products use each spin's QC
  start→done (All = catalog SKUs + 360 spins on one timeline). A person shows in every category they work in
  (360 work counts as QC). Person popup: one set of cards for both products (SKUs + 360 spins, Sec/img · spin,
  Time spent incl. 360; Accept/Rework/Tool/Abandon stay catalog-only by the user's choice); clicking a chart legend
  item hides that series in both popup charts and recalculates the cards. New session queries order ties by row id, like the catalog ones. Same `qc` access list (path prefix). To promote a staging change: copy the staging template over
  `tools/qc_dashboard_template.html` without the STAGING banner and "(staging)" title.
- **Video product** (promoted to the live page 2026-11-17, after review on staging). `video.video_qc_logs` is a
  **status-audit trail**, not one row per task: old_status/updated_status walk a video through
  qc_unassigned → qc_inprogress → qc_done (or back to qc_unassigned on reassignment/rejection). A
  completed QC task is the pair of consecutive rows for the same `video_id` where a row's
  old_status='qc_inprogress' → updated_status='qc_done' immediately follows the row that set it to
  qc_inprogress, same `qc_user_id` on both — start = the earlier row's `created_on`, end = the qc_done
  row's `created_on` (see `TASKS_VIDEO` in `build_qc_dashboard.py`). "Video QCed" is a **flat count**
  of these pairs; no reprocess/rework split (unlike 360). Each completed pair is also joined to
  `video.video.verified_status` (`'verified'` / `'rejected'` / `'none'`, only meaningful once
  `crm_status='qc_done'`) via `TASKS_VIDEO_WITH_VID`, so "Verified"/"Rejected" counts credit whichever
  QC user's completed pair the video belongs to — a video reassigned/reprocessed more than once in the
  window credits its current verified_status to every completed pair, so a reprocessed video's numbers
  can look doubled; revisit if that shows up in practice. Per user: `dV` {date: [qced, secs, verified,
  rejected]}, `sV` {shift-day: [SES_KEYS]} (video-only sessions), `hV` {shift-day: [[q, qced]]} (15-min
  pattern). `sa` (All-products Sessions & Breaks table) is recomputed in `add_video()` to include video
  alongside catalog + 360 — if the video build fails, it falls back to catalog+360 (same graceful-degrade
  as 360's own fallback to catalog-only). `ha` (All-products 15-min pattern) is NOT part of that
  recompute — see `fix_ha()`, which builds it as a straight per-bin sum of `hd`+`h3`+`hV` instead of
  re-deriving a fresh shift-day from a merged session, because the re-derivation could file a day's
  activity under an earlier shift-day and make it vanish from "All products" for the day a
  single-product view correctly shows it on (a pre-existing issue for catalog+360, surfaced by video's
  sparser activity). Sessions & Breaks Product filter gained a **Video** option; the person popup
  gained "Videos QCed"/"Verified"/"Rejected" cards (Tool time/Rework%/Tool imgs%/Sec-img/Abandon% stay
  as catalog-only "—" placeholders, by the requester's choice), a Video series in both popup charts, a
  Video column in the 15-shift-day table, and a video insights line. There's also a standalone
  **Video tab** (`pVideo`), mirroring the 360 tab: KPIs (People, Videos QCed, Verified, Rejected,
  Reject%, QC time), a stacked verified/rejected/pending-per-day trend chart, a top-20-by-videos-QCed
  chart, and a sortable per-person table (`cVideo`/`rVideo()`/`tblVideo`) — unlike 360's tab, it has no
  Accounts (enterprise) breakdown, since `video_qc_logs` carries no `enterprise_id` and the
  id→entNames-index map built inside `add_360`/`add_video` isn't persisted anywhere a third call could
  reuse it safely; adding one needs that persisted first, or it risks double-listing an enterprise under
  two indices. Verify real numbers on `/qc_team_performance_staging` before promoting (same promotion
  step as 360, above) — the row-pairing and verified/rejected-join logic above was reverse engineered
  from sample exports, not run against production data before shipping to staging.

## Delivery Guidelines: /delivery-guidelines (guidelines/)

- Moved from the Vercel app `nandmodi/delivery-guidelines` (delivery-guidelines.vercel.app) on 2026-11-07,
  off Supabase onto this app's RDS (same `PG_*` keys as the cost tab, own schema `guidelines`: tables
  `guidelines`, `guideline_versions`, `clients`, `images`; created on boot). Images and their webp
  thumbnails are stored in RDS (no S3, like spot-qc) and served at `/delivery-guidelines/img/<path>`.
- **Sign-in:** the page also takes `@spyne.co.in` (as on Vercel). Those users, and anyone not on
  `ALLOWED_EMAILS`, get a session limited to `/delivery-guidelines` (`guidelinesOnly`); `GUIDELINES_DOMAINS`
  overrides the domain list (default `spyne.ai,spyne.co.in`). The guidelines sign-in leaves out Google's
  `hd` hint so both domains can pick their account.
- **Slack:** `POST /delivery-guidelines/api/slack-events` is outside the sign-in gate and checked with
  `SLACK_SIGNING_SECRET`; it saves the message, then tells open pages over Server-Sent Events
  (`/api/stream`). Keys: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_CHANNEL_ID` (C099BUXTS84).
- **Nightly sync** (21:30 UTC = 03:00 IST, in the container; was a GitHub Action): enterprise list from
  ClickHouse (Metabase card 13259's SQL, `guidelines/sync.js`), Slack messages of the last 7 days and
  thread replies of the last 30, then re-tagging. By hand: `/delivery-guidelines/api/admin/sync?run=1`
  (`&full=1` = whole channel).
- **One-time copy from Supabase:** `/delivery-guidelines/api/admin/copy?run=1` (needs `SUPABASE_URL` +
  `SUPABASE_SECRET_KEY` in APP_SECRETS; remove them afterwards); GET without `run` shows progress and the
  row/image counts. Safe to run again. Admins: `GUIDELINES_ADMINS` (default kishor@spyne.ai).
- Optional `LOGIN_LOG_URL` / `LOGIN_LOG_SECRET`: guidelines sign-ins are posted to the Google Sheet as before.

## Production Efficiency (Userwise): /production-efficiency-userwise (efficiency.js)

- Moved here from the standalone AWS app `spyne-ai-agentic-dev/production-efficiency-userwise` (and before
  that GitHub Pages) on 2026-11-17, so it rides this app's working Google sign-in. Each signed-in user sees
  **their own** QC / Editor Tool / 360 QC (NK) / Video QC efficiency for the last 48 hours.
- **Page:** `public/production-efficiency-userwise/index.html` (self-contained, inline CSS/JS). It is served
  by `efficiency.mountPrivate` (not `express.static`) so a session limited to this page can reach it; it calls
  `/production-efficiency-userwise/api/me` and `/production-efficiency-userwise/api/data`.
- **Sign-in:** open to `@spyne.ai` + `@spyne.co.in` (`GUIDELINES_DOMAINS`), **no per-user list** — like Delivery
  Guidelines. A non-full-access user (e.g. any `@spyne.co.in`) who signs in here gets a session limited to this
  page (`efficiencyOnly`, confined the same way `guidelinesOnly` is). Full-access users can also open it.
- **Data (2026-11-18, ClickHouse, no Apps Script / Google Sheet):** the 5 cards of the **Efficiency tab of Metabase
  dashboard 1093** — QC 6480, Editor 6457, Data Annotation & Autopix 6450, Video QC 6454, 360 QC NK 9258. Their SQL is
  `sql/efficiency/*.sql`, **generated** by `tools/build_efficiency_sql.py` from the dashboard snapshot
  `sql/production/cards.json` (same filter filling as `production.js` buildSql; email left empty; date placeholders
  1999-01-01 / 1999-01-03). Two proven cost fixes (same rows as the originals, all users, 2026-11-18): Editor reads
  image_reedit once for its 4 re-edit reasons, only for the window's images (9.8 -> 2.8 GB/day); Video uses
  notEmpty(meta) and drops the Total row (11.4 -> 7.8 GB; video_qc_logs has no date key, so final=1 reads all of meta).
  `efficiency.js` runs them for ALL users over the last 3 UTC days, `SETTINGS final = 1` like Metabase, one at a time,
  at most hourly and only on demand (~14.7 GB / ~2.5 s per refresh), then gives each user the rows whose person column
  (QC / Editor / editor_name / qc / QC) equals their email. Every card is by IST hour (360 NK's DateValue is grouped by hour here,
  not by day; hours add up to the day within ~0.2%), so the page's Last 9/12/18/24/48 h windows are exact to the hour
  (an hour partly inside the window is included). Total Efficiency = QC + Editor + Video QC + 360 NK (DA & Autopix
  shown, not added). Checked vs Metabase 2026-11-18: omprakash QC 100.61, Editor 354.44, 360 0.67; DA anoop.rawat 409.44;
  Video dinesh.rawat 547.59; 360 mukesh.koli 151.5 — all equal. **If the dashboard cards change: refresh
  sql/production/cards.json, re-run the tool, commit.** `EFFICIENCY_DATA_SECRET` / `GAS_WEBAPP_URL` are no longer used.
- **Admin "View as"** (2026-11-18): `EFFICIENCY_ADMINS` (APP_SECRETS, comma-separated; default ranbir.manoranjan@spyne.ai) may
  call `/api/data?as=<spyne email>` (page shows a View-as box for them) and get that person's rows; logged as
  `[efficiency] admin X viewed Y`. Non-admins get 403 for `?as=`.
- **Data Annotation targets by team** (user, 2026-12-03): Editor card 6457 reads each Data Annotation (28733e36c) image's
  team from `ai_image` (CTEs `da_log` / `da_team`, ai_image bounded to 30 days before the window's first edit) and gives
  it its team's target ahead of the enterprise rows. Targets slot `editor.da_team` (type `team`, scope = team ID), rendered
  into the `editor.ent` multiIf via its `pre`; a team with no own target falls to the Data Annotation enterprise row.
  The 9 teams + Data Annotation 400 were added effective 2026-12-03 by `MIGRATIONS` in efficiency_targets.js (once,
  when no `editor.da_team` row exists). Proven equal to the user's Metabase query (30 Nov-3 Dec, 1,002 rows; 3.9 GB).
  Column `Team` (after Editor; team name from enterprise_team_details, empty for other enterprises) splits rows by team;
  totals unchanged. The page's Editor table shows it (SHOW.editor_efficiency.team).

## VIN Migration: /vin-migration (vinmig.js, vinmig/page.html)

- Moved from the GitHub Pages tool `nandmodi/vin-upload` (2026-11-09). Bulk VIN upload + enterprise
  migration; the page still calls that tool's backend (API Gateway `ylyqnhitu9` + Lambdas, ap-south-1).
- **Outside this app's sign-in gate:** anyone with a Spyne console login may use it (owner's rule).
  The page has "Continue with Google" only. The browser gets a Google access token (client
  `VIN_GOOGLE_CLIENT_ID`, default `public/config.json` clientId) and `POST /vin-migration/api/login`
  logs in to Spyne the way console.spyne.ai does: Google userinfo → `user-management/v1/user/user-exists-v2`
  (not a Spyne user → 403, never signs up) → `user/login-encrypted` (strategy GOOGLE) → the console's
  token `Bearer base64({authKey, deviceId, enterprise_id, team_id})`. Spyne sends `authKey` encrypted:
  `SPYNE_AUTHKEY_SECRET` (APP_SECRETS) decrypts it. The token lives in the tab (sessionStorage), never in the URL.
- 10 login tries per IP per minute. Logs `[vin-migration] <email>: signed in / not a Spyne console user`.
- **CRM Status** (button on the page, 2026-11-09): change `crm_status` by SKU IDs or Image IDs, the same calls as
  admin.spyne.ai CS Tools → CRM Status, made with the user's own Spyne token: per enterprise
  `console/v1/reprocess/get-sku-status` (Calculate SKUs) then `console/v1/sku/update-sku-crm-status`
  (`emailId` = the signed-in email). The enterprise comes from ClickHouse (`eventila.ai_sku`; images via
  `eventila.ai_image`, **last 90 days only**: unbounded it reads ~47 GB, query-doctor block). Statuses: qc_unassigned,
  qc_done, qc_rejected and editing_unassigned (the last two need a reason). Needs the `vm_sess` cookie set by
  `/api/login` (signed with AUTH_SECRET, 12 h); max 500 IDs per lookup. Logs `[vin-migration] crm …`.
- CRM speed/safety (2026-11-09, after the first live run): Spyne calls run 5 at a time (lookup) and the page
  sends 3 enterprises at a time; CRM has its own limit (120 calls/IP/min). Update per enterprise: SKUs already at
  the target status (Spyne's own get-sku-status) are left out ("already"), because Spyne refuses a whole batch for
  one such SKU; if Spyne still names some ("CRM status is already 'x' for SKU(s) …") they are dropped and the
  batch retried once; batches of 25; after a 504/timeout the status is re-read to report what really changed.
- CRM UI (2026-11-10, owner): opens inside the page above the Activity Log (no popup; `.main.crm-open` hides
  the Processing Queue), a **reason is required for every status** (page and server), and after a run a Done box
  shows one row per ID with a **Download result (CSV)** (id, enterprise, type, old_status, new_status, result,
  note, run_by, reason, run_at; made in the browser, nothing stored).

## Auth

- **Sign-in is required on every route except `/health` and the auth callback
  routes** (`/api/auth/login`, `/api/auth/callback/google`, `/api/auth/logout`).
- By default any `@spyne.ai` account with a verified email may sign in. If
  `ALLOWED_EMAILS` is set in `APP_SECRETS`, the signed-in address must be on it.
- `/health` returns `{ status, service, timestamp }`, is reachable without
  signing in, and never redirects.

### Per-page access (branches)

- The site has three **pages (branches)**, each with its own allow-list file under
  `public/`, declared in the `PAGES` map in `server.js`:
  - `main` → `public/access.json` — the whole dashboard and its data APIs
    (`/api/cost`, `/api/sheet/*`, `/api/360/*`, the SPA shell, static assets).
  - `catalog` → `public/access-catalog.json` — `/catalog-dashboard` only
    (`public/catalog-dashboard.html`, a self-contained static page that reads its
    Google Sheet directly via gviz; it uses **no** server-side `/api/*`).
  - `qc` → `public/access-qc.json` — `/qc_team_performance` only
    (`public/qc_team_performance.html`, a self-contained static QC team-efficiency
    page with its data embedded; it uses **no** server-side `/api/*`).
- `pageForPath()` routes `/qc_team_performance` to `qc`, any path under
  `/catalog-dashboard` to `catalog`, and everything else to `main`.
- **Sign-in** requires being on *at least one* page's list (the union). After
  sign-in a user is sent to where they were headed if they may see it, else to the
  first page they can (`firstAllowedPath`, main before catalog).
- **Per request**, `requirePageAccess` (right after `requireAuth`) checks the
  signed-in email against *that path's* page list. Not authorized: a bare `/` is
  redirected to a page they can open; any other page or data call returns 403. So
  a catalog-only user cannot read `/api/cost` etc., not just the main UI.
- **Managing access** = edit the relevant `access-*.json`, commit, redeploy
  (the lists are read once at startup, same as before). `access-catalog.json`
  started as just `praveen@spyne.ai`; add catalog viewers there.
- Each page's `failOpen` (in `PAGES`): `main` is `true` (a missing/unreadable
  `access.json` falls back to domain-only so nobody is locked out — pre-existing
  behavior); `catalog` is `false` (a missing file denies the page, keeping the
  scoped list closed). `APP_SECRETS.ENFORCE_ACCESS_LIST=false` disables all list
  checks (domain-only everywhere).

## VIN Assign staging: /vin-assign-admin-staging (2026-11-18)

- `public/vin-assign-staging.html` = copy of `vin-assign.html` + STAGING banner + a **Reported** card: pending VINs in
  `qc_unassigned` whose last move into `qc_unassigned` came from `qc_done` (QC done, then sent back). It's its own
  segment like Heavy / Instamotion (so those VINs leave the Live count); clicking it filters every section like the
  other cards. Data: `POST /api/vin-assign/reported` in `server.js` (sku_activity_log, last 30 days, per-SKU 5-min cache;
  ~0.5 GB / <0.1 s for 400 SKUs). Same admin access list (pageForPath maps /vin-assign-admin*). To promote: copy the
  card + `segOf` / `loadReported` changes into `vin-assign.html`, without the banner.


## Production Dashboard: /production-dashboard (production.js, 2026-11-18)

- Replica of Metabase dashboard **1093** ("Production Dashboard"): all 14 tabs, 66 cards, same grid layout, filters
  (Date Range — required, default 2025-01-24 as in Metabase — email ID, All Options) and chart types (table, scalar,
  line/bar/combo, pie, pivot). Page: `public/production-dashboard.html` (Chart.js); `#tab=<metabase tab id>` deep-links a tab.
- **All SQL stays on the server**: `sql/production/cards.json` is a snapshot (layout, card SQL, filter wiring, viz
  settings) made by `tools/build_production_cards.py` (needs MB_URL/MB_USER/MB_PASSWORD or `~/.mb.env`). Query-builder
  cards are stored as the SQL Metabase compiles them to. **If a card changes in Metabase, re-run the script, commit, deploy.**
- **Optimized SQL** (2026-11-19): `sql/production/optimized.json` `{cardId: {sql, proof, tag_cols?}}` replaces a card's
  SQL at load time (the Metabase SQL stays in cards.json as the reference; a re-snapshot doesn't touch it). Every entry is a
  query-doctor rewrite proven to return exactly the same rows on all history (`prescribe_fix` status `verified`, or
  `test_fix proof=full` for 9258, whose date/email filters were re-templated by hand; 6457 was left on Metabase SQL because its float totals made the filtered proof nondeterministic). `tag_cols` points a field filter at the
  column name the rewrite uses (e.g. a subquery alias). Each entry stores `metabase_sql_md5` of the SQL it was proven
  against; if a re-snapshot changes that card, production.js ignores the entry (logs a warning) and runs the new Metabase
  SQL until query-doctor proves a new rewrite.
- `production.js` fills `{{tags}}` like Metabase's ClickHouse compiler (date range -> `col >= parseDateTimeBestEffort(a)
  AND col < parseDateTimeBestEffort(b+1d)` UTC; contains -> `positionCaseInsensitiveUTF8` when the tag's
  `case-sensitive` is false, else `positionUTF8`; `[[optional]]` blocks dropped when a tag inside has no value) and runs it
  read-only with the container's `CLICKHOUSE_*`, **always with `final = 1`** — Metabase's ClickHouse connection applies
  FINAL; without it ReplacingMergeTree tables (e.g. `eventila.ai_sku`) return duplicates (16 vs 326 rows). Verified
  2026-11-18: every card's row count matches Metabase (filtered cards with explicit values too; pivot cards differ only
  by Metabase's subtotal rows, which the page computes itself).
- The two cards on Metabase's MySQL `db2-read` (8943 "Studio uses last 12 hrs", 12040 "console_vin_downloader_csv") are
  broken in Metabase itself (Access denied for `Prod-Metabase-1`); they run as ClickHouse translations (`CH_OVERRIDES` in
  the build script; same tables exist in `eventila`).
- **Refresh is manual**: each result is cached in memory per dashcard + filter values until someone presses Refresh
  (`?refresh=1`); max 3 concurrent ClickHouse queries; results cut at 2,000 rows like Metabase (`?format=csv` = full CSV).
- **Access**: page `production` (`public/access-production.json`) **plus** runtime approvals in RDS
  `vinassign.page_access_requests` (page, email; created on boot). Anyone else signed in gets "Request access"; the owner
  (`public/access-production-admin.json`, praveen@spyne.ai) sees an **Access** button on the page to approve / deny /
  revoke / give access directly; takes effect within seconds (cache refresh on decide + every 60 s).
- **The URL `/production-dashboard` is reserved for this page**: `production.mount` serves it explicitly before
  `express.static`, so a `public/production-dashboard/` folder (e.g. the Sheet-based attendance page in PR #25) can never
  take it over — such a page needs its own path.

## Production Throughput: /throughput (throughput.js, tools/throughput.html, 2026-11-22)

- Replaces the Shift TLs' Google Sheet (daily work log per person). No access list in the code or public/: admins =
  APP_SECRETS.THROUGHPUT_ADMINS (comma list); managers / TLs = RDS `throughput.access`, added by the admin on the page
  (Settings → Access, picked from the people list). server.js gates page `throughput` with `throughput.allowed()`.
  A TL sees and approves only rows where `tl_email` is theirs. TL names reach the page via /api/me (`staff`).
- The page has no sample data; the preview adds a separate demo script (`window.TP_MOCK`), not in the repo.
- Data in RDS schema `throughput` (people, rosters, daily, settings, audit). The shared PG_USER is read-only, so set
  `THROUGHPUT_PG_USER` / `THROUGHPUT_PG_PASSWORD` in APP_SECRETS (a login that owns schema `throughput`); the page
  says "Database not ready" until then and retries every 10 min.
- Days before `settings.auto_from` (2026-11-23) are the old sheet rows (`source = 'sheet'`), imported at first start
  from the sheet's CSV export and shown exactly as entered, read-only. Settings → Re-import refreshes only those rows.
- From `auto_from` on, rows come from **closed** rosters (date range; team → shift time → people with a Shift TL;
  `team_ranges` lets one team run on other dates). Work is read for each person's shift time with
  `buffer_before` / `buffer_after` hours around it and filed under the day the shift starts.
- Numbers = Metabase dashboard 1093 Efficiency cards 6480 / 6450 / 6457 / 9258 / 6454 from `sql/production/cards.json`
  (+ optimized.json while its md5 matches), date filter set to the window. Actual Working Mins = sum of the cards'
  target minutes. Checked 2026-11-21 against the sheet: same numbers for the same windows.
- Updates: `update_before_end` min before each shift ends (minute ticker) and the page's Sync from Metabase (TL 7 days,
  managers 31). Rows approved by a TL or at L2 are never re-read: they keep what is in RDS (user's rule, 2026-11-22).
  One run at a time (pg advisory lock).
- Actual Working can be typed over (`actual_override`, same edit rules) when someone worked outside the window; Metabase's
  number stays in `actual_mins` and the sync never touches the override.
- Total w/o OT = min(actual + extra, day_mins); OT = the rest (Holiday / Week Off: all of it is OT), or the manager's
  OT minutes; status ≥ full_from Full Day, ≥ half_from Half Day, else Leave, unless set by hand.
- Closing a team roster writes a row for every person and day of its range at once (`materialize`; no numbers until
  read, `synced_at` NULL). Rows not approved follow later roster / TL roster changes; empty untouched rows of people
  taken off are removed.
- TL roster (`throughput.tl_rosters`, live when saved) is a weekly pattern like the TLs' sheet: `slots` (a column per
  shift time), `week` {'1'..'7' Mon..Sun: [TL per slot, '' = no one]}, `overrides` {date: {slots, tls}} for single days.
  Only managers/admin edit it (incl. Copy to next period, Delete); TLs only view it. Weekly-grid edits wait in a draft
  until 'Update TL roster'; a 'Date wise' view lists each date (weekday row or that date's change). Rosters saved in the first
  shape (`base`/`days`) are converted at start (`weeklyFromOld`). A row's Shift TL = the TL on duty when the person's
  shift ends (start < end-time <= duty end; latest start wins); none on duty → the TL set in the team roster (`tl_source`).
- Roster / TL roster changes apply from today on by default ("Apply from"); only managers/admin may pick a past date,
  close a roster that starts before today, or change a past single day.
- Team roster: every TL/manager/admin sees all of it and edits it, closed rosters too (TLs from today on; only managers/admin
  reopen or change past days). Drag a person's chip onto another shift time / team to move them (same apply-from rule).
- Keka check: /api/rows adds `keka_code` per row from `public.keka_daily_status` (read with the shared read-only PG_*
  login, like keka_report.js). The page groups codes as the Keka report does (Present / Week-off / Holiday / Leave /
  Absent / Other) and flashes a status cell whose group differs (Full/Half Day = Present). Old sheet days are not
  checked; TLs get an "Approve anyway" prompt for mismatched days. Only people the Keka sync loads are checked.
- Reporting manager: `people.manager_email`, seeded once from tools/throughput_managers_seed.json (ClickHouse
  eventila.user_hierarchy_details l1_manager_id, corrected with the Keka org chart: Mukesh Koli -> Kishor, Ankul ->
  Nitin; the rest from the org chart; ajay.dev@spyne.co.in = ajay.dev@spyne.ai). Managers change it in the Roster person dialog
  (PUT /api/people/:emp). A TL sees and may fix (before approval) their reportees' rows; approving stays with the Shift
  TL. The bell's Keka section (/api/pending `keka`, last 14 days) goes to the reporting manager, or to the Shift TL when
  no manager is set; managers/admin see all.
- Managers/admin edit everything: any row incl. old sheet rows (`sheet_edited`: keeps the sheet's status / OT, then the
  page's rules; Re-import skips them), work counts (`count_override`, Metabase's stay in the columns), Shift TL, closed
  rosters, the TL roster and Settings. A change to a closed roster / a TL's usual hours asks "apply from": the roster
  is split there (old one ends the day before), so earlier days keep the old shift time / TL.
- Extra minutes: managers/admin only. A TL's Approve on a row whose remarks tag someone (`@name`) sends it to L2
  (`l2 = true`, `l1_by`); a manager approves it from there (no send-back). Until then the row stays pending for the TL too (bell, counts).
- After approval (or at L2) only managers/admin edit (approval kept, logged); the sync leaves such rows alone. The bell
  lists days not approved, from the day after.

## AI Accuracy (Images): /ai-accuracy-images (ai_accuracy.js, 2026-11-26; v2 same day)

- Page `public/ai-accuracy-images.html` (self-contained, inline SVG); same access list as the main dashboard (`pageForPath`
  -> `main`). Linked from /index. **Date filter = the user's standard range picker** (Quick select Today / Yesterday /
  Last 7 / Last 30 days; Months This / Last / Last 3 / Last 6 months; This year, All time, Custom range calendar with
  Cancel / Apply) — use the same picker on every new dashboard. Every number is compared with the previous period of the
  same length (none when the data held doesn't cover it). Trend by day / week / month (auto from the range length).
- Levels (filters + breakdown tabs): enterprise, rooftop (team), user (uploader), QC agent, region (rooftop's studioAi
  region from aggregated_product_line_details, else the enterprise's), customer segment (enterprise_details), source
  (ai_sku.source, labelled like the Images tab), image category, sub-ROI (ai_image.ai_tag), angle (Hero = exterior
  frame 1; other exterior images by ai_angle in 45-degree slices; else 'none'), vehicle type, VIN. Angle wheel, biggest
  movers, correction reasons, CSV for every table.
- Definition = Metabase dashboard 1711 card 11925: QC'd = qc_inprogress -> qc_done images (first QC done, IST day);
  AI accuracy = 1 - (QC-tool fixed + manual re-edit) / QC'd; After QC tool = 1 - manual / QC'd. Checked 2026-11-26:
  weekly 86-88.6% / 99.0-99.3%, same as the card (the card buckets by image created week, Sunday weeks).
- Data: `sql/ai_accuracy/images.sql`, ONE IST WEEK AT A TIME, **last 4 months incl. MTD** (user, 2026-11-26: 27 weeks
  was too heavy; ~17 weeks; "Last 6 months" / "This year" / "All time" start at the first day held), only when someone opens the page: this week (and last week until Tuesday) at most
  hourly, the 2 weeks before at most daily, older weeks at most weekly; one query at a time; a failed week not retried
  for 10 min; no timer. ~1.7 GB memory / ~6-7 GB read / ~3 s per week; Query Doctor pass as spyne_delivery_prod_account.
  `image_reedit` (sorted by id, no prunable time column) is bounded by an id from a day -> min(id) map (one binary search
  on id + one id-bounded query, daily); `dealerVinMapping` to 90 days. `final = 0` (the login's default is final = 1;
  the SQL de-duplicates with argMax). Rows are dictionary-encoded in typed arrays (~10 MB per week) and aggregated per
  request in JS (< 1 s). Region / segment / names come from small lookups (refreshed with the weeks).
- **Vehicle type**: VIN pattern (sku_name's first 8 chars + model-year char 10, valid 17-char VINs) -> NHTSA vPIC
  (DecodeVINValuesBatch, partial VIN `XXXXXXXX*Y`, same body class as the full VIN) -> mapped type (`mapBody`); not found
  online -> our database type (dealerVinMapping make+model -> vehicleTypes); neither -> Other. `sql/ai_accuracy/vin_patterns.json`
  is a seed (47k patterns, 82% found online, built 2026-11-26 by `tools/build_vin_patterns.js`), so after a deploy only
  NEW patterns go online (background, 3 x 50 per call). Re-run the tool now and then to refresh the seed.
- **Memory (v3, 2026-11-26)**: v2 parsed each week as one ~46 MB JSON body (~300 MB of objects) and restarted the
  container (the page then got the gateway's HTML page: "Unexpected token '<'"). Now `live.streamClickHouse` streams
  TabSeparatedWithNames line by line into growable typed arrays, ids use per-column Uint16 dictionaries, and a week is
  collapsed (VIN pattern -> type, identical rows merged) once its patterns are decoded: ~200 MB peak while loading,
  ~3.5 MB per week held. The page retries quietly (15 s) when it gets a non-JSON answer.
- Vehicle type filter / tab show where the type came from: **Internet** (online VIN lookup, always used first) vs
  **Spyne** (our database, only when the VIN isn't found online); VIN tab has both columns.
- **VIN tab** is not held in memory: `GET /ai-accuracy-images/api/vins` runs the same WITH chain with a per-SKU select for
  the chosen range (<= 31 days) + filters, top 20,000 by fixed images, one at a time, 10-min cache (~0.8 GB / 2.7 s for 7 days).
- **v4 (2026-11-26)**: v3 still restarted the task — adding up 27 weeks in one synchronous pass on every poll blocked the event
  loop for seconds (ALB health check). Aggregation now uses dense per-code arrays, yields after every week, and caches each
  answer until data / lookups change (5 weeks: 0.19 s first, 4 ms cached). Added **ARR** (enterprise / rooftop contracted
  Studio AI ARR from aggregated_product_line_details, as Image Insight 12135/12137; ARR column + ARR band level), angle wheel
  with the front (0°) at the bottom, and **What to fix next** (client-side): correction reasons grouped into AI phases
  (`PHASES` regexes) + a ranked list of reasons / below-average areas by gain = pp of overall accuracy if fixed / brought to
  the average, with trend, owner and a suggested action.
- **Area health** (below the KPIs, user's idea 2026-11-26): one tile per level (angle, sub-ROI, vehicle type, category, source,
  region, segment, ARR band, enterprises, rooftops, QC agents) with a status dot per item **vs the current view's average**, so
  every filter re-scores it (`healthOf`): red "needs work" = >= 1.5 pp below, or below and down >= 1 pp vs the previous period;
  amber "watch" = 0.5-1.5 pp below or down >= 1 pp; green = at / above; grey = < max(100, 0.2%) images. Dots carry a symbol
  (! • ✓), not colour alone. The Breakdown table has the same dot column (sortable).
- **Sequencing accuracy** (user's rule, 2026-11-26): VIN (SKU) level, kind 's' rows of the chunk SQL. A VIN QC'd in the
  chunk fails if a QC user (Spyne-internal account @spyne.ai / @spyne.co.in; image_activity_log.user_id is who reordered —
  qc_user_id is never set on these rows) changed the position of ANY of its images (image_extra_data initialSequenceNo !=
  updatedSequenceNo), window chunk ± 3 days. Only VINs with sequencing ON count: rooftop spyne_dev.teamConfig
  sequence_object.auto_sequencing ON / OFF, else (ENTERPRISE_DEFAULT / none) spyne_dev.enterpriseDataNew
  sequence_object.is_active (live Mongo mirror). Week of 16 Nov: 84,124 VINs, 46 reordered by QC = 99.95%. Adds ~0.6 GB to
  the week query (~2.3 GB). KPI card + "Sequencing accuracy" section + Area health tile; category / sub-ROI / angle filters
  don't apply to it.
- **No QC agent level on the page** (user, 2026-11-26): no QC-agent tab, filter, mover or health tile. The server still
  carries `qcu` (unused by the page).
- **2026-11-26 (later)**: Area health removed (user); Sequencing accuracy moved below Breakdown. Page tabs **Overview** /
  **Analytics** (`#pg=analytics`). Analytics = `GET /api/cohorts` (`cohorts()`): rolls the range + filters into a cube over
  8 criteria (source, region, segment, ARR band, category, sub-ROI, angle, vehicle type), scores every 2- and 3-criteria
  combination (min 1,000 images or 0.5%), returns up to 10 cohorts at >= 95% AI accuracy (score = images x lift, triples
  x1.15) and 8 at >= 3 pp below average (score = pp of overall accuracy they cost); no parent/child of a pick, a value (a
  sub-ROI counts as its category) in at most 2 picks, the same criteria types at most twice; top 2 correction reasons each.
  ~0.4 s for 30 days, cached.
- **Live / Onboarding only** (user, 2026-11-26): every number (overview, sequencing, cohorts, VIN list) counts only rooftops
  whose Studio AI product-line stage (aggregated_product_line_details) is Live or Onboarding; no Studio AI row -> the rooftop's
  own stage (enterprise_team_details), else the enterprise's (enterprise_details). Stages / ARR / names re-read daily.
- **Warm-up**: the server loads the data once ~30 s after it starts (every deploy restarts it and empties memory — e.g.
  another PR's deploy), so the first visitor doesn't wait. One load per start, not a timer. Filters never re-read
  ClickHouse: answers are computed in memory (and cached in the browser per filter set).
- **Image / VIN switch** (user, 2026-11-26; `level=vin`): kind 'v' rows of the chunk SQL = per VIN (SKU, first QC-done
  day): VINs, VINs with a QC-tool fix and no manual re-edit, VINs with any manual re-edit. VIN AI accuracy = VINs with no
  fixed image ÷ VINs (week of 16 Nov: 73.6% vs 87.9% per image). Category / sub-ROI / angle don't apply at VIN level (chips,
  tabs, wheel hidden); reasons stay per image. Some accounts send one image per SKU (IM Marketplace), so VIN = image there.
  Week query now ~3.1 GB.
- **Saved weeks** (2026-11-26): collapsed weeks are saved to RDS `vinassign.ai_accuracy_chunks` (shared PG_* login, owner of
  schema vinassign; gzip of the typed arrays ~1.5 MB/week + a `_dicts` row), keyed by `ver` = md5 of the chunk SQL. At start
  the server restores them (seconds), re-reads names / stages, then loads from ClickHouse only the weeks past their TTL.
  A changed SQL file makes the saved weeks stale automatically. Without PG_* it just loads from ClickHouse.
- **VIN pass rule incl. sequencing** (user, 2026-11-27): in VIN view a VIN also fails when (sequencing on) a QC user reordered
  any of its images. 'v' rows have `seqf` = VINs with no image fix but a sequencing error; the page counts them with the
  QC-tool failures ("Failed – QC tool or sequencing") and shows how many were sequencing only.
- **Hide single-image VINs** (user, 2026-11-27; VIN view, on by default, `multi=1`): 'v' rows carry the VIN's image-count band
  in `ab` ('1', '2-5', '6-20', '21+'); single-image VINs (~75% of VINs, e.g. IM Marketplace / Rawian / carvago2) pass or fail
  on one image and lift the rate (last 7 days: 75.8% all VINs vs 23.5% for 2+ images). Level "Images per VIN" in VIN view.
- If card 11925's logic changes, change `sql/ai_accuracy/images.sql` too.

## Keka attendance (RDS `keka_daily_status`): report + ingest

- **Report:** `keka_report.js`, page `tools/keka_report.html` at `/qc_team_performance/keka-report` (read-only, QC list).
- **Ingest** (`keka_ingest.js`, 2026-11-24): `POST /api/keka-ingest` with `Authorization: Bearer <token>` and
  `{"rows":[{status_date, emp_no, emp_name, status, in_time, premise_in, out_time, email}]}` (max 5000) upserts into
  `keka_daily_status` (same ON CONFLICT statement as the old bastion paste; one transaction; no deletes);
  `GET /api/keka-ingest/ping` checks the token + DB login. Mounted before the Google gate, so it has its own check.
  APP_SECRETS keys: `KEKA_INGEST_TOKENS` (comma-separated, each >= 24 chars; one per TL so one can be revoked alone;
  unset = endpoint answers 404), `KEKA_PG_USER` / `KEKA_PG_PASSWORD` (the restricted `keka_sync` login; host/db reuse `PG_*`).
  The Mac jobs (`shift-adherence-report/scripts/keka_daily.py`, the `keka-rds-sync` kit) call it and fall back to the bastion paste.
