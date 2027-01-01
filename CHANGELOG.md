# Changelog

## [Unreleased] — gaps left by the three fixes below

### Fixed

- **A retry no longer skips an alert it was waiting to send.** A run that finds another sender's claim
  waits for it to expire. Node can wake a moment early, and that one look read "still being sent": in
  a real-clock test 268 of 2,000 such alerts were dropped. It now asks again until the claim is settled,
  free, or a minute has passed.
- **A stalled sender can no longer undo someone else's delivery.** Once its claim has been taken over, it
  cannot delete or reopen it, which would have sent the alert again.
- **A run killed right after a push no longer loses the signal's history row.** The row is written
  first. If that fails the alert still goes out and the write is tried again.
- **A source that is late with the day no longer hides it from the scan.** Prices cached between the
  close and the scan also expire at 06:05 and 22:05 UTC, two minutes before the scans.
- **A download without the index's price on the signal day no longer replaces a stored benchmark.** The
  symbol's own result already had this check.
- **Two outcome runs at once: the one that could not download no longer puts old values back.** A row is
  written only if nobody wrote it since it was read.

### Changed

- A history row now means the signal happened, not that the push succeeded.

## [Unreleased] — 5/10/20-day results are corrected, not frozen

### Fixed

- **A wrong 5/10/20-day result no longer stays wrong.** Values were never touched once stored. On
  2026-12-31, 7 of 118 rested on a mid-session price: all three results of HOOD 04-30 and LEU 05-07,
  and PYPL 11-04 at 20 days (stored -0.02%, really -2.01%). The daily job now downloads each symbol
  and recomputes every cross 10 to 120 days old, replacing what disagrees and logging it with ✎.
- **A stock split after a signal no longer shows as a crash.** Both ends of the calculation come from
  the same download instead of dividing a restated price by the one in the alert.
- **A hole in the data is left empty** instead of being priced from a bar weeks later.

If a symbol cannot be downloaded, the cache fills empty fields only.

### Notes

- The first run after deploying corrects PYPL 11-04. HOOD 04-30 and LEU 05-07 are past 120 days and
  are not reached.
- The manual and help page now say how the days are counted: the close 7, 14 or 28 calendar days
  later. The calculation itself has always worked this way.

## [Unreleased] — a running session's price is not a close

### Fixed

- **Stock signals no longer read the price of a session still being traded.** Yahoo returns today's
  candle from the opening bell with the latest trade as its close. Opening a chart mid-session stored
  that price and scored crosses and proximity on it. Five such closes were still stored on 2026-12-31,
  up to 2.9% from the real one. The adapter now returns a stock's day only once its session is over:
  a trade at the bell, or 30 minutes past it. Crypto already worked this way.
- **Cached prices expire when a market closes** (06:00, 08:30, 20:30, 21:30 UTC) instead of only at
  05:30 UTC. Otherwise a chart opened mid-session would have handed the scan after the bell a series
  ending yesterday.

### Changed

- During market hours the chart ends at the previous close. The dashboard still shows the live price.
- The trade form says which day's close it has filled in as the entry price.

Closes already stored are not rewritten.

## [Unreleased] — signal alerts: not lost when cut off, not doubled when the answer is lost

Adds one nullable column, `SignalNotification.pending_since`, applied by the Render build.
Existing rows need no change and are never sent again.

### Fixed

- **An alert cut off mid-send is no longer lost.** The row that means "sent" was written before
  sending, so a restart in between silenced that alert for good. The message is now composed first,
  and the row stays pending until the platform accepts it. A claim left pending for 30 seconds is
  taken over by the next run that still sees the signal, and a run that meets a fresh one waits for
  it, so the scheduler's own retry (20 seconds after a failed scan) picks it up.
- **A lost answer no longer sends a LINE message twice.** Signal alerts and reminders carry LINE's
  retry key, so LINE delivers one message per key for 24 hours. An unanswered push is repeated once
  in the same run.
- **Telegram has no such key.** When its answer is lost, the next run sends the alert again with
  「🔁 上次送出後沒收到平台回應，補送一次（可能重複）」. Previously it was sent again without a word.

### Changed

- The late-cross line now ends in 「（補送）」. It used to blame missing data, which is no longer the
  only reason.

### Known gap

- Telegram reminders and the morning summary do not use the pending state. A Telegram reminder whose
  answer is lost can still be repeated without the 🔁 line.

## [Unreleased] — Taiwan closed days, and no hit rate on 強確認死叉

### Fixed

- **A day the Taiwan market never opened no longer counts as a trading day.** On unscheduled
  closures (2026-07-10, 2026-10-23; checked against TWSE's calendar) Yahoo still returned a bar:
  previous close, volume 0. The extra bar shifted every moving average after it, which produced a
  2330.TW golden cross on 2026-09-07 that never happened and dated 2308.TW's death cross 10-30
  instead of 11-02. A day is now ignored when at least two Taiwan symbols are flat with no volume
  and none traded. One quiet stock is not enough: 8937.TWO really had no trades on some open days.
  Applied when prices are read (scan, chart, backtest, AI, morning summary, outcomes), so no
  database change is needed. Signals and outcomes already stored are not rewritten.

### Removed

- **「回測5日精準度83%」 is gone from the alert, the help page and the manual.** It was 19 of 23
  crosses in the same sample the five conditions were chosen on, and no live 5/5 had been recorded
  to check it against. The help page also said accuracy rose steadily with the factor count; it did
  not (47% → 40%). The count (X/5) is still shown.

## [Unreleased] — front Worker: cron at :07/:37, 429 hand-off to GitHub

Front Worker and the seven job workflows; the Render app is unchanged, so no version bump.
Merging does not deploy the Worker: deploy it by hand, away from a cron slot.

### Changed

- **The cron fires at :07 and :37 instead of :00 and :30.** The Worker reaches Render from
  the one IP every Worker shares (Cloudflare: `2a06:98c0:3600::103`), and Render's edge
  answered with a 429 challenge on 2026-12-16 and 12-18 at 22:00Z — both backends at once.
  Off the top of the hour is a guess at a quieter moment (unproven). Slots are picked from the
  minute, so each job keeps its slot and runs 7 minutes later.
- **A job turned away with a 429 is handed to its GitHub workflow with `via=primary`.** The
  runner calls Render directly instead of through the Worker. Only a 429 (the app never
  answers one, so the job did not run); a timeout or 5xx may have run it and is not handed
  off. A 🟡 notice replaces the 🔴 alert when the hand-off was accepted; the workflow alerts
  on its own if it fails. Needs the Worker secret `GH_DISPATCH_TOKEN` (fine-grained, Actions
  read/write on this repo only); without it the 🔴 alert says so.
- Each job workflow takes `via` = worker (default) | primary | standby. The URLs are fixed
  in the workflow and must equal `cf-worker/wrangler.toml` (a test checks), so whoever can
  dispatch cannot send `INTERNAL_SECRET` elsewhere.
## [Unreleased] — weekly free AI check

Workflow and script only; the Render app is unchanged, so no version bump.

### Added

- **`ai-free-check.yml`: every Monday, a Telegram report on the free AI models.** No API keys.
  Workers AI: the configured model is ✅ while its docs page answers 200 (a retired model's page
  redirects), and the last 8 days of Workers AI changelog items that mention deprecation are
  listed for a human to read — not judged, since a deprecation notice also names the
  replacements. OpenRouter: free models diffed against last week (state kept as this
  workflow's artifact), each new one with its serving provider; Google AI Studio and NVIDIA are
  flagged because their free tiers may train on prompts. Groq has no keyless model list and its
  deprecations page names every model, retired or not, so it is reported as not checked.
## [1.10.0] — 2026-12-19

### Changed

- **AI voices: NVIDIA and OpenRouter out, Cloudflare Workers AI (Gemma 4 26B) in.** NVIDIA's
  `nemotron-3-super` answered 410 (end of life). Its NVIDIA API Trial Terms also let NVIDIA use
  prompts and outputs "to improve NVIDIA products and services, including AI models" (§3.3(iv))
  and allow trial use only (§1.2), and OpenRouter's `gemma-4-31b-it:free` is served only by
  Google AI Studio's unpaid tier — both against the owner's rule of no free tier that trains on
  our data (2026-09-12). Workers AI does not train on customer content. The chain is now Groq
  gpt-oss → Groq Qwen3 → Workers AI Gemma (thinking off), and the same three in parallel.
  Needs `CF_ACCOUNT_ID` and `CF_AI_TOKEN` (a token with only the Workers AI permission); with
  either missing the provider is skipped. `NVIDIA_API_KEY` / `OPENROUTER_API_KEY` are no longer
  read.
- **Workers AI waits 30 s; Groq keeps 15 s.** Measured 2026-12-19 over REST with the real system
  prompt and max_tokens 1000, thinking off: 15.8 / 9.3 / 10.4 s for ~500–630 tokens, so one call
  in three would have been cut off. Thinking really is off over REST (control with it on: 2242
  characters of reasoning, budget used up, answer cut off).
- **multiChat keeps waiting when nobody answered within its 13 s window**, until each call's own
  timeout. Before, Groq failing fast plus a 15 s Gemma reply made `/api/ai/analyze` answer
  "所有 AI 服務均失敗" just before Gemma replied. When someone has answered, unchanged.

## [Unreleased] — front Worker: fail over on an edge 429

Front Worker only (`cf-worker/worker.js`); the Render app is unchanged, so no version bump.
Merging does not deploy the Worker: deploy it by hand, away from a cron slot.

### Fixed

- **A 429 challenge in front of the primary backend no longer fails the request.** On
  2026-12-16 at 22:00Z the US scan got `HTTP 429` and Cloudflare's "Just a moment..." page
  twice (the retry too); the Render log shows nothing at that time, so the app never saw it.
  The 2026-11-03..12-01 outage looked the same. The Worker failed over only on a Render
  routing answer (`x-render-routing`), so it returned the 429. It now also replays on the
  standby a 429 that Cloudflare marks as a challenge (`cf-mitigated`) or that no origin made
  (no `x-render-origin-server`, which every app answer carries). The app never answers 429
  itself, so a replay cannot run a job twice; an edge 429 that looks like an app answer is
  still returned as before. Both backends were blocked in November, so this does not help
  every time.

## [1.9.1] — 2026-12-16

### Fixed

- **A job could fail when Render and Neon woke up together.** On 2026-12-16 at 00:30Z the
  Cloudflare cron (punctual, so it often arrives after both have gone idle) started the
  Render backend; 9 s after boot the first query failed with `PrismaClientInitializationError:
  Can't reach database server`, and the remind job returned HTTP 500 (nothing was due, so no
  reminder was lost). Neon's docs name the cause: Prisma gives up before a suspended compute
  is active again. `src/db.ts` now adds `connect_timeout=15` and `pool_timeout=20` to
  `DATABASE_URL` when it sets neither, appended as text so nothing else in the string is
  re-encoded. Both are needed — measured against an address that never answers: no
  parameters failed at 5.0 s; `connect_timeout=15` alone still failed at 10.1 s (the pool's
  own 10 s limit); both together waited 15.0 s. A value already in the URL wins.

## [Unreleased] — front Worker cron trigger (Phase 0: shadow)

Front Worker only (`cf-worker/`); the Render app is unchanged, so no version bump.

### Added

- **A Cloudflare Cron Trigger that can replace the seven GitHub Actions schedules.** GitHub
  ran them 5–17.5 h late in 12-05..12-12 (the US pre-open reminder arrived after the close),
  and disables schedules in a public repo after 60 days without activity. One
  `*/30 * * * *` trigger; `cf-worker/cron.js` maps the firing's *scheduled* UTC time to one
  of seven slots, so a late firing still runs the right job. Jobs go through the Worker's
  own fetch handler and get the existing primary → standby failover.
- Ships in **shadow**: unless `CRON_MODE` is exactly `"live"`, each firing only logs its
  scheduled time, lag and jobs. Two or three days of logs answer what the docs do not —
  how late triggers fire and whether one ever fires twice (the morning summary has no
  dedupe, so a double firing would mean two summaries). Going live is a separate PR that
  first makes the GitHub schedules no-op; the steps are in `cf-worker/README.md`.
- Live mode mirrors the workflows: the same `/health` wake-up, timeouts and failure rule
  (`ok !== true`), alerting to the same Telegram chat. Only scans retry, once instead of
  twice, so the worst case (~11.5 min) stays under the 15-minute cron limit.

### Fixed before it shipped

- The first cut exported constants from `worker.js`. workerd treats every named export of
  the main module as an entrypoint and refused to start ("Incorrect type for map entry
  'ALERT_TIMEOUT_MS'"), which would have taken the whole front door — LINE and Telegram
  webhooks included — down on deploy. Node tests and `wrangler deploy --dry-run` both
  passed; only `wrangler dev` caught it. The cron code now lives in `cron.js`, and a test
  fails if `worker.js` exports anything but functions.

### Tests

- `tests/cf-worker-cron.test.ts` (20): slot times and weekdays, a drift guard that parses
  `.github/workflows/*.yml` and must match the slot table, the wall-time budget, shadow
  touching no backend (including a firing 31 minutes late), retry and no-replay rules,
  missing secrets, and failover. 14 guard mutations, each killed by its named test.
- Runtime checks in workerd (`wrangler dev`): the Worker starts, the scheduled handler runs
  in both modes, and a throwaway probe Worker drove `runJob` through the real front-door
  fetch (wake-up, POST with the secret, timeout signals).

## [1.9.0] — 2026-12-12

### Added

- **US cross notifications now say when the next earnings report is expected.** A cross is
  judged on its 20-trading-day return (`WINDOW_CAL_DAYS.d20` = 28 calendar days); one that
  lands a few days before a report is mostly a bet on the report, not on the moving
  averages. The line is `⚠️` inside that window and `📅` beyond it, and on report day it says
  the report is today rather than "next" — the US scan runs after the close, so the report is
  already out or landing.

  Source: Nasdaq's public analyst endpoint (Zacks data, no key). The date only exists inside
  an English sentence; the parser is pinned to wordings captured live on 2026-12-12. What the
  asterisk in "expected\*" means is not stated anywhere we could read, so no date is ever
  presented as confirmed: every line says 預估, and Zacks' algorithmic projections add
  依歷史推算. Any wording other than "expected" is treated as a projection.

  Coverage is partial. Of the 13 US symbols on watchlists on 2026-12-12, 5 had a date (all
  projections, 38–52 days out) and 8 had none; SPY has no earnings. Symbols reporting within
  the week (MU, NKE, ACN) did carry dates with a session, which suggests dates fill in as
  companies announce — an observation, not verified.

  Failure policy: the lookup is an extra line, never a reason to lose the notification. It
  runs alongside the AI insight call (no added latency), times out at 5 s, returns null on
  any failure (timeout, non-200, an HTML block page, a reworded sentence), and the scan
  wraps it in a second catch. Concurrent watchers of one symbol share a single request; a
  failure is not cached. Crypto and Taiwan crosses never look it up.

  Unverified until the first US cross after deploy: whether api.nasdaq.com answers Render's
  data-centre IPs. A block shows up as `[earnings] SYM: …` warnings in the Render log and
  the line is simply absent.

### Tests

- `tests/earnings.test.ts` (22): parser against verbatim live responses, the window edge
  (day 28 warns, 29 does not), past dates, report day, the New York calendar, and the fetch
  wrapper's failure, sharing and no-cache-on-failure rules.
- `tests/scan-run.test.ts` (+5): the line reaches a US push in the right place; crypto,
  `.TW` and `.TWO` never call it; no date and a throwing lookup both still deliver.
- All 11 guard mutations are killed by their named test. One first-cut test survived a
  mutation: `alertFor()` hard-codes `asset_type: "crypto"`, which `getMarket()` checks first,
  so the "Taiwan never looks it up" case was really testing crypto. Taiwan cases now use
  `asset_type: "stock"`.

Note: entries for 1.7.8–1.8.1 were never written here; this entry does not backfill them.

## [1.7.7] — 2026-09-09

The three follow-ups the Phase 1 NO-GO decision left behind, in the order they were listed.
The decision itself does not change: every cell is still 資料不足, and no tier is drifting.

### Fixed

- **The Phase 1 re-trigger was unreachable.** It was "n ≥ 20 matured crosses", but measured
  accrual says `death ≥4/5` needs ~87 months and `death 5/5` accrues at a rate of zero — so for
  the only two tiers that carry a quoted statistic, the gate could never ring. It is now a date
  (2026-12-15) **or** the first strong-death 5/5 ever firing, which is the event that actually
  changes something: the moment 「回測5日精準度83%」 is sent to a user for the first time. A new
  §3 prints both conditions' live status, so the trigger no longer depends on anyone remembering
  the criteria.

- **`MIN_CELL_N = 20` was under-powered, and the A/E band did not fit half the cells.** The
  verdict no longer keys off a flat sample-size threshold; it asks whether the 95% Wilson
  interval actually **excludes** the expected. Covering it with enough data to have caught a
  band-edge deviation is 一致; covering it without that much data is 資料不足, and the report now
  prints how many more observations are needed instead of leaving the reader to guess.

  Measured: to push an A/E of 1.30 — the script's own ⚠️出界 edge — outside the interval takes
  n≈40 for `death all` and n≈37 for `golden all`. At the old n=20 the interval still spanned the
  whole band, so the gate printed `A/E=x.xx ✓` at a size where ✓ and ⚠️ were not distinguishable.
  For `death 5/5` the high edge is **arithmetically unreachable** — 0.83 × 1.3 = 1.079 is not a
  probability — so a symmetric ±30% band never applied to that cell at all; only the low edge
  (n≈9) is testable, and the report now says so.

  A first cut of this estimate rounded the target to an integer count and was **not monotone in
  n**: it answered n≈6 for the 5/5 low edge while n=7, 8 and 10 did not exclude at all. The
  figures above come from the exact rate, and a test pins the floor by checking that every larger
  n still excludes.

- **§1 checked only the 20d horizon while §2's 資料不足 gate ran on the 5d denominator** — the
  field that was verified was never the field that decided the verdict. All three horizons are
  now checked, each against its own maturity rule, with offending rows named per horizon.

  Two same-root defects fell out of that: the 20d maturity line was `age > 28`, the *nominal*
  window, but the value is the first close on or after +28d and `WINDOW_END_CAL_DAYS = 33` exists
  precisely because that bar can arrive as late as +33d — so rows aged 29–33 days were reported as
  "matured but empty" when they simply had no bar yet. The line is now derived from a 5-day slack
  rather than chosen. This gate has already cried wolf twice (2026-09-02, 2026-09-08), and on the
  first occasion the false alarm was accepted as "data availability" while masking a real defect
  underneath. Separately, rows past `STALE_AGE_DAYS` are counted apart, because the cron has
  deliberately abandoned them and a permanent warning is an ignored warning.

  `ELIGIBLE_AGE_DAYS` and `STALE_AGE_DAYS` moved into `outcome-math.ts` so the cron and the
  report reason about one copy of the numbers rather than two.

### Added

- **`src/utils/ae-stats.ts` + `tests/ae-stats.test.ts`** — 32 tests, 13/13 mutants killed, no-op
  control survived. Expected values come from analytic identities, including the **defining
  property** of the Wilson interval (its bounds solve (p̂ − p)² = z²·p(1−p)/n). That test is
  load-bearing: mutation testing showed a margin missing its `/denominator` factor still passes
  mirror symmetry, still contains its point estimate, and still narrows with n — only the
  definition catches it. The same run exposed the `n<=0` guard in `wilsonIntervalFromRate` as
  unreachable dead code, since `wilsonInterval` carried a duplicate; there is now one guard.

## [1.7.6] — 2026-09-09

Clears the last seven items the 2026-09-07 review had deferred, and puts a test file on the
three source files that still had none. The review found P0 bugs in exactly the untested files,
so this closes that gap rather than adding coverage for its own sake.

### Added

- **Tests for `engine/indicators.ts`, `src/auth.ts` and both webhook handlers** — 54 new tests
  across three files, the last untested source in the app. 13/13 mutants killed; the no-op
  control mutant survived. Expected values are derived by hand or from an identity that holds
  analytically (RSI's mirror symmetry: a series and its negation sum to exactly 100), never by
  recording whatever the code happened to emit.

  Two fail-open behaviours are now **pinned rather than changed**, because both are load-bearing
  and neither is currently exposed: the `Bearer dev` backdoor is open whenever `NODE_ENV` is
  unset, and the Telegram webhook is open whenever `TELEGRAM_WEBHOOK_SECRET` is unset. Verified
  behaviourally against production — `Authorization: Bearer dev` on `/api/watchlist` answers 401.
  Note that the Render dashboard is *misleading* here: its env-var API lists `NODE_ENV` as absent
  on the live service, because it returns only user-defined variables while Render injects
  `NODE_ENV=production` into a Node service at runtime.

### Fixed

- **The Telegram Mini App's initData HMAC is now compared in constant time.** `25cc284` hardened
  `INTERNAL_SECRET`, the LINE webhook signature and the Telegram webhook token, but missed this
  one — leaving the Mini App's own auth as the only secret comparison still using `!==`. Needs an
  explicit length guard, because `timingSafeEqual` throws when the buffers differ in length; a
  short forged hash was previously a 500 rather than a 401.

- **`GET /api/signals` no longer reports a database fault as "you have no signals."** Both catches
  returned `{signals: []}` / `{outcomes: []}` with HTTP 200, so an outage was indistinguishable
  from an empty account — the graceful-degradation-hides-outage pattern. They now return 500.
  Both callers already handled it: `reminders.js` renders 「載入失敗，請稍後再試」 and `stats.js`
  omits the section.

- **`/pulse` now prints the as-of date** (「收盤 YYYY-MM-DD」) under each price. The page serves the
  last cached bar, so during a Taiwan session it was showing the previous close with nothing to
  say so. A live-quote overlay still needs a rate-limit story first — the page is unauthenticated.

- **A nonexistent Taiwan code is no longer re-probed on every request.** `resolveTwSuffix` now
  distinguishes "both exchanges gave a definitive no" from "the source was unreachable", and
  `resolveSymbol` memoises the former. The distinction already existed inside `ProbeFn`'s
  false-vs-null; it just was not plumbed out. An inconclusive probe is still never memoised, so a
  Yahoo outage cannot pin a wrong answer until the next deploy. This matters because
  `/api/chart/:symbol` and `/api/backtest/:symbol` are public and unauthenticated, and v1.7.1 had
  made each miss cost two probes plus a fetch.

- **`engine/structure.ts` no longer allocates a reversed copy of the MA array** on every
  `analyzeChart` / `notifyInsight` / `morningInsight`. The Round-6 `lastNonNull` rewrite had
  missed this call site. No behaviour change.

## [1.7.5] — 2026-09-09

Four reminders the user set had been sitting in production since **April 2026**, never delivered
and never going to be.

### Fixed

- **A missed reminder is no longer permanent and silent.** `runRemind` queried only reminders due
  TODAY, so one day the cron did not run — or one failed push — left the row `sent = false`
  forever: never retried, never expired, and still listed as pending by `GET /api/reminders`.
  Found in production: four rows due 2026-04-10, 04-15 and two on 04-28. Reminders on 04-21 and
  04-22 had sent fine, so the cron itself was working; the April root cause is not recoverable
  from here, and does not need to be — the structural flaw is the same whatever caused the miss.

  The query now covers everything still outstanding up to and including today. Anything within a
  **3-day grace window** is delivered, labelled 「原訂 YYYY-MM-DD，補送」 so a late reminder does
  not masquerade as one scheduled for today. Late beats never.

- **Anything past the window is expired, not marked sent.** A five-month-old "check X" is noise,
  so it is abandoned — but recorded as `expired_at`, never as `sent`. Clearing a stuck row by
  setting `sent = true` would make an undelivered reminder indistinguishable from a delivered
  one, which is the exact failure mode this codebase keeps turning up. Same rule for a reminder
  addressed to a recipient who can never receive again: expired, not sent.

- **`GET /api/reminders` excludes expired rows**, so the app stops showing reminders that will
  never fire.

Expiry is scoped to the running market filter: `remind.yml` handles tw+crypto and `remind-us.yml`
handles us at a different hour, so a tw run must never abandon a US reminder before its own cron
has had a turn at it. Pinned by a test.

### Migration

`20260909060000_add_remind_expired_at` — one nullable column, applied to production **before**
this code deploys.

282 tests (+7), `tsc --noEmit` clean, 8/8 mutants killed — including reverting to the today-only
query, disabling the grace window, unbounding it, marking expiry as `sent`, and letting one
market's run expire another's reminders.

## [1.7.4] — 2026-09-09

The first morning digest after v1.7.0 made push failures visible reported `failed=2` of 6
recipients — and would have kept reporting it every single day. A dead-man alert that cries wolf
daily is one that stops being read, which would have quietly undone the point of making failures
visible at all.

### Fixed

- **Permanent delivery failures no longer fail the run — the recipient is switched off instead.**
  Reading the live backend's own log named both failures exactly:

  | recipient | error | why |
  |---|---|---|
  | one user (telegram) | `403 Forbidden: bot was blocked by the user` | the user blocked the bot |
  | `dev-user` (line) | `400 The property, 'to', in the request body is invalid` | not a LINE id at all |

  `dev-user` is the identity `src/auth.ts` hands out for the `Bearer dev` development backdoor.
  It has held an active BTCUSDT alert since **2026-04-11** and has been failing silently for five
  months — the app shares ONE Neon database, so a local dev session writes straight into
  production data.

  All three crons now go through `cron/notify.ts::deliver`, which returns `"deactivated"` for a
  recipient who can never receive again. Their alerts are flipped to `active: false` (reversible,
  nothing deleted), the fact is reported in the result body and the run stays green. A transient
  failure still throws and still turns the run red, which is the whole point.

### The classification is deliberately narrow

Calling a transient fault permanent would silently switch off a real user's alerts, so only two
things count as permanent, and both are pinned by tests:

- an id that is not addressable on its platform, decided from the id's **shape before any request**
  — so it can never depend on an error string;
- **Telegram HTTP 403** on `sendMessage`, which always means blocked / kicked / deactivated.

Everything else is transient, and the tests that matter most are the negative ones:

- **LINE 401/403 means OUR channel access token is wrong, not that the recipient is gone.**
  Treating it as permanent would deactivate every LINE user the moment a token rotation went wrong.
- **LINE 400 is ambiguous** — bad recipient or bad message — so it is never grounds for
  deactivation. The recipient half is already covered by the shape check, without guessing.
- 429 / 5xx / timeouts are what retries are for.

`PushError` now carries the HTTP status so classification never parses a message.

275 tests (+15), `tsc --noEmit` clean, 7/7 mutants killed — including "any 4xx is permanent" and
"LINE 400 is permanent", the two mistakes that would have been most expensive.

## [1.7.3] — 2026-09-09

Fixes a defect **introduced by v1.7.0's own benchmark-index refresh**: it stored the session's
still-forming bar, permanently.

### Fixed

- **`bulkInsertOHLCV` now writes settled days only.** Its premise is that historical bars are
  immutable, so `createMany({ skipDuplicates: true })` is safe — but a bar dated TODAY is not
  historical. Yahoo's chart API returns the session's still-forming candle, and skipDuplicates
  then makes that snapshot permanent: a later fetch of the settled close is *skipped*, never
  applied. Nothing could repair it.

  Measured in production. The daily outcome cron is scheduled for 10:00 UTC, but GitHub started
  it at **14:12 UTC** — 42 minutes after the 13:30 US open — and its previous three starts were
  13:26, 15:33 and 14:12, so landing inside the US session is the normal case, not bad luck.
  Result:

  | | cached | actual settled | |
  |---|---|---|---|
  | `SPY 2026-09-08` | 766.395 | 765.960 | mid-session snapshot, frozen |
  | `0050.TW 2026-09-08` | 109.900 | *no such bar* | provisional bar; the source no longer reports it |
  | `BTCUSDT` | — | — | clean: `normalizeKrakenBars` already drops the uncommitted candle |

  The consequence was not cosmetic: `benchmark_*` values were computed against an intraday
  price, and the strong-death `market` factor reads the same series for its MA200.

- **`upsertOHLCV` deliberately does NOT do the same**, and a test now pins that. The scan reads
  the cache and fires on the last bar's transition, so today's settled bar has to be there; that
  path updates on conflict, so an intraday write is corrected by the next read —
  `isCacheStale` gives a today-dated stock bar a 30-minute TTL precisely so it is. Applying the
  settled-only rule there would stop the scanner ever seeing the day it is meant to act on.

The cut is the UTC day boundary, which is conservative: a US bar is settled from 20:00 UTC yet is
still dropped until midnight. That costs the benchmark at most one day of lag and is pinned by a
test as a deliberate choice — a late number beats a wrong one, and there is no per-market close
time available here.

### Repair

`scripts/repair-forming-index-bars.ts` (dry-run by default) removes the two poisoned rows and
clears the six benchmark values derived from them, so the next outcome pass recomputes from
settled data — that pass only ever fills nulls and never overwrites, which is why they must be
nulled rather than left.

258 tests (+10), `tsc --noEmit` clean, 6/6 mutants killed.

## [1.7.2] — 2026-09-08

### Tests

- **`engine/backtest.ts` now has a test file** — 23 cases. It had none, while producing the win
  rate, profit factor, max drawdown and by-confidence table the user reads straight off the app,
  and the 2026-09-07 review found its P0 bugs concentrated in exactly the untested files.
  Every fixture is MA2/MA3 on a short series so each expected value is worked out by hand in the
  assertion (`(15−12)/12 = +25%`, equity `1 × 1.25 × 0.60 = 0.75`, drawdown
  `(1.25−0.75)/1.25 = 40%`) rather than pinning whatever the code happened to emit.
- **12 of 12 mutants killed.** The suite passed on its first run against previously-untested
  code, which is the classic shape of a suite that tests nothing — so it was checked by mutating
  the engine: inverted profit factor, drawdown measured from 1.0 instead of the peak, equity
  added instead of compounded, confidence thresholds shifted, volume read at the wrong bar,
  return sign flipped, the bar guard relaxed, the loop start moved. **One survived on the first
  pass** — dropping the no-pyramiding guard — because that test's series contained only one
  golden cross, so removing the guard changed nothing. Replaced with a series where the fast MA
  touches the slow one and turns back up (`isGolden` accepts `<=`, `isDeath` needs a strict `<`),
  which is a second entry signal with the position still open; the mutant now dies.

### Changed

- `engine/backtest.ts` gained a comment explaining why the loop starts at `slowPeriod + 1`:
  it keeps the slow MA's very first value out of the `previous` slot. The cost — a genuine cross
  at index `slowPeriod` is never taken, so a backtest can miss one signal the live scanner would
  act on — was undocumented. No behaviour change.

Three reporting quirks the tests surfaced are recorded in TODOS rather than silently fixed, since
each moves numbers the user has already seen: `profit_factor`/`expectancy` returning `null` for
both "infinite" and "no trades"; the skipped first cross above; and `by_confidence` grading a
short-history cross lower than the live engine (only reachable via the custom short periods the
route allows — the default 25/60 always has all four factors).

248 tests, `tsc --noEmit` clean.

## [1.7.1] — 2026-09-08

v1.7.0 canonicalised symbols on every **write** path but not on the **read** paths, so the
alias it had just merged away could grow straight back. Reproduced against production, not
inferred: a single `GET /api/chart/2330` recreated **66 cache rows** under the bare key `2330`,
hours after the migration had folded them into `2330.TW`.

### Fixed

- **The public read routes now canonicalise before using a symbol as a cache key**
  (`/api/chart/:symbol`, `/api/signal/:symbol`, `/api/backtest/:symbol`,
  `/api/ai/analyze/:symbol`). All four take the symbol from the URL and then write
  `OhlcvCache` under it. The exposure is not theoretical: every notification sent before
  v1.7.0 carries a deep link of the form `?symbol=2330`, and those messages are still in the
  user's chat history — one tap regrew the alias. Only `OhlcvCache` was affected (these routes
  never write `Watchlist` or `SignalHistory`), so the cost was duplicate rows and a duplicate
  upstream fetch rather than duplicate notifications. Note this was **not a regression in
  v1.7.0** — `2330` was the key before it too; the fix was simply incomplete.
- **`/api/ai/analyze/:symbol` was silently analysing with the wrong MA periods.** It matched
  the watchlist row on the un-canonicalised symbol, so after the migration a request for
  `2330` no longer found the now-`2330.TW` row and fell back to the default MA25/60 instead of
  the periods the user had configured. Same one-line cause, found while wiring the above.
- **`resolveSymbol` now probes the suffix the caller already typed first.** Without it every
  OTC symbol on the chart path would pay a wasted `.TW` round trip before the `.TWO` hit —
  the fix above would have added two probes to the hot path instead of one. A wrong typed
  suffix still falls through to the other exchange, and an inconclusive FIRST probe still
  refuses to name the other one (a rate-limited request must never mislabel a listing).

`resolveSymbolForRead` deliberately never rejects — a chart has to render even when the data
source is unreachable — and on an unresolved probe returns the RAW input rather than a guess,
because the raw form is what `fetchOHLCV` handles best (it carries its own `.TW`→`.TWO`
fallback) whereas persisting a guess would create exactly the alias this prevents.

225 tests (+8), `tsc --noEmit` clean; both new behaviours confirmed by mutation testing.

## [1.7.0] — 2026-09-07

窮盡式審視的修復批次。每一項都以生產 Neon 唯讀查詢、真實 API 探測或實跑驗證，不是
讀碼推論；每一項都補上會失敗的測試（171 → 217 測，含突變測試確認新測試會咬人）。

### Fixed

- **同一檔台股存成兩檔（別名重複）**。`getAdapter()` 是同步的，只能轉大寫，所以純
  數字代碼被原樣寫入，而 Yahoo adapter 在抓取時「內部」才決定 `.TW`。同一支股票因此
  有兩個 key：`OhlcvCache` 同時存在 `2330`（503 根）與 `2330.TW`（503 根）且 503 根
  收盤價逐日相同；`SignalHistory` 把每一次 2330 事件記兩遍，勝率統計把一檔當兩檔；
  同一位使用者同時追 `5230` 與 `5230.TW`，一次交叉推兩則。存進去的後綴甚至
  可能本來就是錯的——實際探測 Yahoo：`5230`、`8937`、`3176` 都在**上櫃（`.TWO`，其
  `.TW` 回 404）**，而 watchlist 存的是 `5230.TW` / `8937.TW`。新增
  `src/utils/symbol.ts::resolveSymbol()`，在所有**寫入**路徑（watchlist / 提醒 / 交易
  記錄 / TG `/追蹤` `/移除`）先對真實資料源解析出唯一代碼；探測「無法判定」時拒絕
  寫入而不是猜。既有資料由 `scripts/migrate-canonical-symbols.ts` 合併。
- **大盤指數序列沒有任何東西在維護**。benchmark 欄位只**讀** `OhlcvCache`，而指數 bar
  只有在死叉觸發 `evaluateStrongDeath()` 時才會被抓進來——於是指數在該市場停止出現
  死叉的那一刻就凍結。實測 2026-09-07：SPY 最後一根 2026-07-21（48 天前）、0050.TW
  最後一根 2026-08-14（24 天前），而 19 筆缺 `benchmark_20d` 的交叉**全部**落在各自
  指數的終點之後（美股在 07-21 後、台股在 08-14 後），分界完全吻合。這正是 09-02
  擋住 Phase 1 §1 覆蓋閘門的原因，先前被判定為「資料可得性」——不是。`runOutcome()`
  現在每天先刷新三檔指數（200 天視窗）再進填補迴圈。
- **加密貨幣永遠不會出現在早報**。早報只讀快取（00:00 UTC 刻意不抓，避免冷啟動），
  而 crypto 的快取判準是 15 分鐘的**抓取** TTL；scan-crypto 在 01:00 UTC 寫入，所以
  早報看到的永遠是 ~23 小時前的寫入 = 恆為 stale → 每個 crypto 標的都被跳過，使用者
  在 BTC 出現交叉的那天收到「今天自選股全部平靜」。新增 `getCachedOHLCVByBarAge()`：
  報告類介面改用「最後一根 K 棒的日期」判斷（上限 7 天），訊號層的抓取新鮮度不動。
- **Telegram 通知會被自己的 `parse_mode` 吞掉**。實測真實 Bot API：帶
  `parse_mode: "HTML"` 的 `"RSI<50 動能轉弱"` → `400 can't parse entities: Unsupported
  start tag "50"`，且在解析 chat 之前就被拒 = 整則消失（`&`、`>` 沒事）。推播路徑的
  throw 被 `runScan` 的 `Promise.allSettled` 吞掉、workflow 照樣綠；bot 回覆路徑的
  `sendMessage` **連 `res.ok` 都沒檢查**，完全無聲。推播不再帶 `parse_mode`；bot 指令
  回覆保留 `<b>` 但所有插值（代碼、使用者自訂 label、AI 回覆）過 `escapeHtml`；
  Telegram 與 LINE 的送出都補上狀態檢查與 log。`clampMessage` 改為不會切斷代理對。
- **交叉去重是全域的，動作卻是 per-user**。`signalHistory.findFirst({symbol, date,
  signal})` 沒有 user 維度：第一個被處理的 alert 寫下那筆列，其餘追同一檔的人一律被
  跳過。目前只是靠「所有 alert 並行且都在第一次寫入前讀完」活著——生產有 **BTCUSDT
  在 LINE 兩位、在 Telegram 兩位不同使用者**。新增 `SignalNotification` 帳本
  （migration `20260907150000`），用唯一鍵當 idempotency key：先 claim 再送，送失敗
  則歸還 claim 讓下次重試。`SignalHistory` 維持「全域市場事實」不變。
- **抓不到資料 = 當天交叉永久消失，且無任何訊號**。cron 用 lookback=1，只認最後一根
  轉折，所以一次 Yahoo 逾時不只是延後，而是隔天那根已不是最後一根 = 永遠偵測不到；
  而原本只有一行 `console.warn`，端點仍回 `{ok:true}`。`runScan` 現在回報
  `fetchFailed` / `alertFailed` / `insufficientData`，OHLCV 抓取對 429/5xx/網路錯誤
  自動重試一次（`src/adapters/http.ts`；404 不重試，上市/上櫃探測靠它快速失敗）。
- **`/internal/outcome` 與 `/internal/morning-summary` 讓 workflow 結構性恆綠**。兩者
  先回 200 再背景執行，GH Actions 的 curl 只量到 HTTP 交握，`if: failure()` 告警在
  應用層失敗時**永遠不可能觸發**；且 Render 閒置 15 分鐘休眠，200 之後沒有 inbound
  流量，背景工作可能被中途砍掉而無人知曉。四個 `/internal/*` 端點現在一律 await 並
  回報實際結果，workflow 用 `jq` 判 `.ok`（實測失敗 payload → exit 1），`--max-time`
  一併拉到 240（順帶解決 TODOS 的 scan 餘裕項）。
- **Yahoo「200 但零根 K 棒」被當成成功**。`8215.TWO` 實測回 HTTP 200 且 `timestamp`
  為空，而 `fetchOHLCV` 的 `if (bars) return bars` 中 `[]` 是 truthy → 直接回傳空陣列，
  從不嘗試另一個交易所。`_tryFetch` 現在把空結果視為 miss，並把「確定沒有」（404）與
  「無法判定」（429/5xx/網路）分開丟出。
- **`getAdapter` 用前綴比對，會吃掉真實美股**。實測 `SOLV`（Solventum, NYSE）、`BTCS`
  （BTCS Inc., Nasdaq）、`ADAP`（Adaptimmune）全被路由到 Kraken，永遠無法解析。改為
  精確比對（`isCryptoSymbol`：`…USDT` 或 `PAIR_MAP` 成員）。
- **記憶體快取繞過了「今日未收盤 K 棒 30 分鐘 TTL」**。`_memTTL()` 重寫了一份新鮮度
  規則卻漏掉 today-bar 分支，對股票一律給「下一個 05:30 UTC」——2026-09-07 14:44 UTC
  實測是 **885 分鐘**，正好擋在為此而寫的 DB 修法前面。改為直接委派 `isCacheStale`，
  兩層不可能再分岔。
- **`OhlcvCache.source` 存的是資產類型不是資料源**（實測 `stock` 11157 列 / `crypto`
  994 列，schema 註解卻寫 `"yahoo" | "binance"`）。改由 `MarketAdapter.getSource()`
  提供，既有列由 migration 腳本回填。
- 其餘一致性：早報改用共用的 `fetchDaysFor`（原本自己手寫 1.45，實際 1.4484）；早報
  降級行與 `notifyInsight` prompt 改用 `fmtPrice`/`fmt`（原本直印 Yahoo 原始浮點，而
  prompt 又要求 AI 逐字引用）；四處「是否有 AI 可用」的判斷改為單一
  `hasAnyProviderKey()`（其中三處還在認已於 09-02 移除的 `CEREBRAS_API_KEY`，LINE
  webhook 則指名 `GROQ_API_KEY`，等於 OpenRouter-only 部署沒有 LINE bot）；提醒失敗
  現在會計數並讓 workflow 失敗（原本靜靜消失、永不重試也永不過期）。

- **A/E 報表的覆蓋閘門用錯了成熟度定義**（`scripts/ae-report.ts`）。它把「>10 天」當成熟，
  然後要求 20d 欄位——但 20d 視窗是 **+28 個日曆日**，所以每一筆 11–27 天的訊號都被算成
  「已成熟卻缺值」。這個假警報正是 09-02 那次誤判的來源：警告被讀成「管道沒問題，只是
  資料還沒到」，而底下真正的缺陷（沒人維護大盤指數序列）就被蓋過去了。改成**逐視窗**
  計算成熟度，並把真正逾期未填的列**逐筆點名**（只給數字，沒人會去查）。
  修正後同一份資料：假警報從 6 筆降為 1 筆真缺口。

### Migration — ✅ 已於 2026-09-08 對生產 Neon 執行完畢

```
npx prisma migrate deploy                              # 建 SignalNotification 表
npx tsx scripts/migrate-canonical-symbols.ts --apply   # 合併別名 + 回填 source
npx tsx scripts/seed-notification-claims.ts --apply    # 避免部署當天重複通知
```

實際結果：10 個別名合併（`5230.TW` 因與 `5230.TWO` 同使用者重複而被移除 = 重複推播的
來源）、24 筆重複訊號列摺疊（cross 型 3 筆，總交叉數 29 → 26）、`source` 欄位 10,842 列
回填、通知帳本種下 12 筆。`✅ no alias symbols remain`。

**⚠️ 前置條件（本機）**：`.env` 原本沒有 `DIRECT_URL`，而 `schema.prisma` 宣告了
`directUrl = env("DIRECT_URL")`，所以任何 `prisma migrate` 都會 P1012 失敗。已在 `.env`
補上（值同 `DATABASE_URL`——該 Neon host 無 `-pooler`，本來就是 direct 連線；Render 兩邊
早已同時設好兩個）。**不要**用 `DIRECT_URL=$DATABASE_URL` 這種寫法：`DATABASE_URL` 含
未跳脫的 `&`，shell 展開會得到空字串。

執行後的實測驗證：
- P2002 語義在真實表上驗過：重複 claim 回 `false` 不 throw、不同使用者可同時 claim
  同一次交叉、release 後可重試、無殘留列。
- `runOutcome()` 實跑：三檔指數刷新（SPY `2026-07-21 → 2026-09-04`、0050.TW
  `2026-08-14 → 2026-09-08`），`benchmark_20d` **10 → 16 筆**，`failed=0`。
- 現在 outcome 與 benchmark 的缺漏集合**完全一致**（各自單獨缺漏皆為 0）——修法前有
  多筆「有 outcome 卻無 benchmark」，指數不再是限制因素。
- 尚未部署的線上 v1.6.1 實測可正常讀取改名後的 `5230.TWO` / `8937.TWO`，遷移沒有打壞
  生產環境。

## [1.6.1] — 2026-07-17

### Fixed（排程報告內容極致審視）
- **死叉通知教人買進**：金叉/死叉共用同一行「進場區 X–Y，跌破 Z 停損」——死叉是賣出訊號
  卻附買進進場區。抽出 `crossActionLine()`：金叉保留進場區＋停損；死叉改為
  「死叉為出場訊號：反彈至 X–Y（MA快線）視為減碼壓力區」。
- **AI 分析把美股標成「台股」**：`analyzeChart` 的資產標籤只分 stock/crypto，AAPL 被以
  台股語境分析。改走 `getMarket` bucket（台股/美股/加密貨幣），早報與圖表 AI 共用。
- **早報自相矛盾且有整則丟失風險**：morning summary 呼叫 analyzeChart，prompt 要求
  「一到兩句話」但 task 強制六點結構化 → 每標的膨脹成全文，多標的可衝破 Telegram 4096
  字上限（超限 = 400 = 整則沉默丟失）。新增 `morningInsight()`：精簡 prompt + 單模型
  chat() 鏈（原 5 模型 multiChat×N 標的），每標的 1–2 句（實測 66 字），並在標頭標明
  「資料至 {date}」（GH cron 常延遲 2–4h，早安可能盤中才到，須可辨識依據是昨收）。
  AI 失敗時降級為原始資料行，不再整標的消失。
- **推播長度防護**：`clampMessage()` — LINE 5000/Telegram 4096 硬上限，超限截斷加省略號，
  取代 API 400 整則丟失。
- **MA 標籤寫死**：analyzeChart prompt 寫死「MA25/MA60/進場區（MA25±1%）」，自訂均線
  用戶（如 5/20）收到的分析全文標錯線。改傳實際週期。
- **通知價位格式化**：`收盤 ${close}` 直印 Yahoo 原始浮點（333.260009765625）→ `fmtPrice()`
  （≥1 兩位小數、<1 六位、千分位）。
- **AI 數字幻覺硬化**：dry-run 實測 AI 引用 MA 值時自行改寫數字 → 兩個通知 prompt 加
  「引用價位必須使用上方提供的數值」。

## [1.6.0] — 2026-07-17

### Changed
- **即時價位改為純手動：只有按「⚡ 掃描」才抓當下報價，平時不更新**。移除 WebSocket
  即時推送整條鏈（`/ws` 端點、`routes/ws.ts`、前端 client、`ws` 依賴）——它每 10 秒
  對每個標的打一次 TWSE/Kraken/Yahoo，是使用者沒要求的常駐輪詢。掃描結果現在會同步
  就地更新自選清單列（價位/均線方向/訊號徽章），清單價格語義=「上次掃描當下的即時價」。
  舊快取前端連 `/ws` 會收到 404 並自然停止。
- **掃描延遲極小化**：① `/api/scan` 每標的的報價與 K 線改並行抓（省一個 RTT）；
  ② TWSE 依後綴直達交易所（`.TW`→tse、`.TWO`→otc，不再序列誤探另一邊；純數字代碼
  兩邊並行探測取有值者）——`.TWO` 最壞情況從 2 次序列請求降為 1 次。實測單標的報價
  60–380ms（台股）/140ms（美股）/Kraken 首發 1.2s，全標的並行。
- in-app 使用說明同步更新（掃描=唯一更新現價的動作、與券商 App 同源）。

## [1.5.1] — 2026-07-17

### Fixed
- **掃描/即時價位對不上券商 App（台股整個交易時段顯示昨收）**：`/api/scan` 的 `close` 直接回
  快取日線 bar 收盤。settled-day 快取為了 scan-tw 正確性維持新鮮到次日 05:30 UTC（= 台北 13:30
  收盤），正好罩住整個台股交易時段——scan-tw 前一天收盤後寫入的序列，隔天盤中被視為新鮮，
  掃描「現價」因此整天顯示昨日收盤（實測 2026-07-17 盤中：2330 顯示 2470 vs 台新即時 2365、
  2308 顯示 1905 vs 1775）。快取節奏是訊號層的正確設計，不動；改為顯示層疊加即時報價：
  `/api/scan` 與 WS 共用新的 `liveClose()` overlay（TWSE tick / Kraken ticker / Yahoo v8 meta），
  報價源不可用時才回退 bar close。crypto 同理修正（掃描原顯示前一 UTC 日結算收盤）。
- **美股從未有即時報價（Yahoo v7 quote 已被 crumb 閘死）**：`v7/finance/quote` 對無 key 呼叫
  一律 401 Unauthorized，`_yahooQuote` 每次靜默回 null——美股 WS「即時價」實際上永遠是快取
  bar close，台股的 Yahoo 備援也同樣失效。改打 v8 chart `meta.regularMarketPrice`（免 key，
  已實測 AAPL/2330.TW）。
- **TWSE 快照 `z`="-" 時過早降級**：盤前試撮/成交空窗/冷門股的 `z` 常為 "-"，原本直接落到
  Yahoo（延遲源）。新增快照內降級鏈 `z`（成交）→ `pz`（前一筆）→ `b` 頭（最佳買價），
  抽成純函式 `parseTwseSnapshot` 並補測試。

## [1.5.0] — 2026-07-10

### Fixed
- **Outcome cron no longer one-shot — outcome_10d/20d were permanently null**: eligibility was
  keyed on `outcome_computed_at: null` and rows became eligible at +10 calendar days, when only
  the 5d window had matured — the stamp then excluded them forever, so every historical row had
  10d/20d = null (verified in production: RDW 2026-04-23 still null at +77 days). Eligibility is
  now data-driven (any golden/death cross aged 10–120 days whose 20d outcome or benchmark is
  missing), each pass fills only fields that are still null and never overwrites a stored value,
  and rows older than 120 days keep whatever they have so a delisted symbol isn't re-scanned
  daily forever. All 7 mature production rows backfilled and verified.

### Added
- **Strong-death score persisted per signal** (`strong_passed`/`strong_applicable` on
  `SignalHistory`): the 5-factor count was computed for the notification and then thrown away,
  which made the backtested 83% claim unverifiable against live experience — there was no record
  of which death crosses fired at which tier. The scan now persists the score at signal time;
  the 5 historical death crosses were backfilled best-effort by re-scoring today's bars truncated
  to each cross bar (PYPL 4/5, NI 3/5, LUNR 3/5, LEU 2/5, 2308.TW 2/5).
- **Market-benchmark outcomes** (`benchmark_5d/10d/20d`): the regime index return (BTC / SPY /
  0050.TW per market bucket, same mapping as the strong-death market factor) over the same
  windows as each signal's outcome. Raw outcome alone conflates "the signal worked" with "the
  whole market moved" — a death cross looks broken in a rally and prescient in a crash; the
  benchmark column is what lets future signal stats separate the two. Base = index close at (or
  first trading day after) the signal date, null on a >5-day cache gap rather than fabricated
  from a late base.
- Pure window math extracted to `src/utils/outcome-math.ts` (`getMarket` moved to
  `src/utils/strong-death.ts`, re-exported from scan); 12 new tests cover window targeting,
  holiday/gap handling, benchmark routing, null-preservation on re-passes, and batch isolation.

## [1.4.1] — 2026-07-09

### Fixed
- **Deep-history write-back no longer stalls the scan**: post-deploy audit dry-ran today's real
  death cross (2308.TW) through the production path and caught the strong-death cache write-back
  taking minutes — `upsertOHLCV` issues one round trip per bar (~500 sequential queries for a
  2-year series), measured 75× slower than a single bulk statement against production Neon. Deep
  backfill now uses `bulkInsertOHLCV` (one `createMany … skipDuplicates`); historical bars are
  immutable so insert-or-skip semantics are exact, and the shallow scan path keeps refreshing the
  newest bars via upsert. Without this, a multi-death-cross day could delay notifications by
  minutes per symbol and trip the workflow dead-man alert.

## [1.4.0] — 2026-07-08

### Added
- **強確認死叉 (5-factor strong-confirmation death cross)**: death-cross notifications now carry a
  confirmation score checking five bearish factors at the cross bar — Vegas tunnel bearish
  alignment (EMA144 < EMA169), MACD histogram < 0, slow-MA 5-bar slope down, RSI(14) in 35–50,
  and the market index (BTC for crypto, SPY for US, 0050.TW for TW/HK) at or below its MA200.
  All five pass → `⚡ 強確認死叉 5/5`; otherwise `死叉確認 X/5` with the failed factors listed,
  and missing history reported as 資料不足 rather than counted as a failure (fail-closed: a cross
  can only be "strong" when all five factors are computable and pass). The 83% precision claim
  is only shown for alerts on the backtested MA25/60 pair — custom-period alerts get the
  confirmation count without the unvalidated statistic. Golden crosses are deliberately left
  unfiltered — backtests show their value is in return magnitude, not directional precision.
  - Evidence (16 symbols × ~9y daily, 577 crosses, time-split validated train <2024 / test ≥2024):
    5/5-confirmed death crosses showed ~83% 5-day precision (n=23) vs 52% for all death crosses;
    precision rises monotonically with factor count (36→47→40→62→66→83%), ≥4 factors held 78%
    in the out-of-sample period. Small n — treat as strong evidence, not a guarantee.
  - Implementation: pure scoring in `src/engine/strong-death.ts`; fetch orchestration in
    `src/utils/strong-death.ts` pulls ~2 years of deep history lazily, only on the bar where a
    death cross actually fires — deep enough that EMA169 is converged like the backtest's (at
    ~250 bars the EMA seed still carries ~38% of the value), reading the DB cache directly (the
    shared in-process OHLCV cache would serve/memorize shallow 90-day windows and the deep
    factors would silently never compute) with adapter fallback, deduped through a promise memo
    so a symbol that is also the market index (BTC/SPY/0050) shares one fetch. All series are
    date-aligned to the cross bar: factors are never scored on yesterday's close, and a market
    index lagging the cross bar (e.g. an HK cross on a TW holiday) degrades to 資料不足 instead
    of silently using a stale close. Runs concurrently with the AI insight call, and any data
    failure degrades to the plain notification (never blocks it).

### Fixed
- **Taiwan-market crosses can no longer be silently dropped by the cache freshness window**:
  the settled-day OHLCV cache rule ("fresh until 08:00 UTC the day after fetch") outlived the
  06:00 UTC scan-tw schedule, so a series fetched by yesterday's scan was still served to
  today's scan — the scan scored yesterday's bars, and because cross detection only fires on
  the last bar transition, a cross landing on today's bar was permanently missed once the next
  day's refetch moved past it. The horizon (DB cache and the in-process mirror) is now the NEXT
  05:30 UTC after the fetch, expiring just before the earliest daily scan; overnight consumers
  (morning summary 00:00 UTC, reminders 00:30 UTC) keep riding the buffer. Regression-tested
  against the exact scan-timing scenario.

## [1.3.4] — 2026-07-05

### Fixed
- **Crypto crosses now fire on settled daily closes, not the forming candle**: Kraken returns the
  current, not-yet-closed UTC-day candle as the last OHLC row. The daily crypto scan (01:00 UTC)
  was detecting crosses on a candle barely an hour old (~⅓ of a day's volume), and the chart's
  last MA point jittered intraday. `normalizeKrakenBars` now drops any candle past Kraken's own
  `result.last` (last-committed marker), so MA and cross detection see settled closes only. The
  live price is still shown via the quote overlay. Verified against live Kraken data.
- **Stock chart no longer freezes an intraday price for hours**: `isCacheStale` kept a stock bar
  dated *today* fresh until 08:00 UTC the next day, so a chart opened mid-session pinned that
  moment's price as the last MA point through the real close. Today-dated stock bars now get a
  30-minute TTL (settled past days keep the overnight buffer), so interactive reads refresh the
  forming bar. The nightly scan was already correct (it runs post-close).

## [1.3.3] — 2026-07-03

### Fixed
- **Interactive/live surfaces now suppress signals on thin history**: the chart, scan, WebSocket,
  and AI-analysis routes computed a signal even when there weren't enough bars for the slow MA to
  settle. Combined with the cache returning as few as `min(days, 60)` rows, a large `slow_period`
  on a thinly-cached or freshly-listed symbol could show a phantom cross off the just-initialized
  MA. All four now gate on a shared `hasSufficientBars(barCount, slowPeriod)` (`slow_period + 5`)
  and return `signal: none` + `insufficient_history: true` instead. The cron scan, backtest, and
  morning-summary already had this guard inline; they now share the same helper so the rule lives
  in one place.
- **Yahoo partial bars no longer corrupt high/low**: `normalizeYahooBars` used `high ?? 0` /
  `low ?? 0`, so a bar with a valid close but null high/low was kept as `high=0, low=0`. That put
  a phantom support level at price 0 (`sr.ts`) and blew up ATR (`structure.ts`). Bars with no
  usable close are now dropped, and a missing or non-positive open/high/low is backfilled from the
  close (a doji), keeping the close series intact for MAs while fixing the downstream math.

## [1.3.2] — 2026-07-03

### Added
- **Deploy verifiability**: `/health` now reports `version` (from `package.json`) and
  `sha` (the running commit, from Render's `RENDER_GIT_COMMIT`, 7 chars; `dev` locally).
  Previously `/health` returned only `{ok, service}`, so a deploy couldn't be confirmed
  from outside — a `200` proved the service was up but not which commit was serving.

## [1.3.1] — 2026-07-02

### Fixed
- **Signal confidence no longer under-scores short-history symbols**: `scoreSignal`
  now computes confidence as the fraction of *applicable* factors that pass
  (`passed / applicable`) rather than a raw count out of 4. RSI needs ≥15 bars and
  MACD needs ≥34 bars, so on small custom MA pairs (`slow_period` can be as low as 3)
  or freshly-listed symbols those factors have no data — previously they were counted
  as failures, systematically capping an otherwise strong cross at `medium`/`low`.
  With full history all four factors apply and the thresholds reduce exactly to the
  original `3+→high / 2→medium / ≤1→low`, so established symbols are unchanged. `high`
  additionally requires ≥2 applicable factors, so a lone surviving factor (e.g. a
  zero-volume symbol where only proximity applies) can't reach top confidence on 1/1.

### Added
- **CI unit-test gate** (`.github/workflows/test.yml`): runs `tsc --noEmit` + `vitest`
  on every push/PR to `main`. Previously no workflow ran the test suite, so a stale
  `signal.test.ts` (left on the 2-factor model after the engine moved to 4 factors)
  failed silently. Also refreshed the `scoreSignal` tests to cover the applicable-ratio
  model for both short and full history.

## [1.3.0] — 2026-04-27

### Added
- **Signal Pulse public page** (`/pulse`): a public, no-login page showing the top-watched
  symbols across all app users, their current MA25/MA60 signal status, watcher count, and
  latest closing price. Requires ≥2 watchers per symbol to appear (privacy threshold). Updates
  live on each request with a 60-second server-side cache and `Cache-Control: public, max-age=60`.
- **Share button per symbol row**: tap 分享 to send a pre-written LINE message via
  `navigator.share()`, with clipboard fallback and a "已複製！" toast for older browsers.
- **UTM acquisition tracking**: LINE and Telegram CTA links carry `?ref=ptt` and `?ref=line`
  params so you can measure which channel drives signups after posting on PTT or LINE groups.

## [1.2.0] — 2026-04-26

### Added
- **Swing point markers on chart**: the chart now shows the last 4 swing structure
  points (HH = Higher High, HL = Higher Low, LH = Lower High, LL = Lower Low) as
  colored arrows. Tap the "擺動結構" toggle button to show/hide. Uptrend structure
  (HH/HL chain) shows in green; downtrend (LH/LL chain) in red. A legend inside the
  analysis card explains the notation.
- **Signal outcome tracking**: each golden/death cross in the alert history now shows
  its actual % return at 5, 10, and 20 trading days after the signal. While the result
  is being calculated, a "結果計算中" note appears. A daily GitHub Actions cron job
  (`outcome.yml`) computes outcomes automatically and writes them back to the database.
- **Per-symbol proximity threshold**: the proximity alert (how close price must get to
  MA25 to trigger) is now configurable per symbol. Open the settings sheet from the
  watchlist and use the slider (0.5% – 10%). Shows a live hint in absolute price terms
  (e.g., "目前等於 MA25 185.00 ± 2.78"). The slider is disabled when golden cross
  notifications are off since proximity alerts only apply to the golden cross flow.
- **Price action structure engine** (`src/engine/structure.ts`): detects pivot highs/lows,
  labels swing structure (HH/HL/LH/LL), classifies trend phase (impulse_up,
  impulse_down, correction, range), computes ATR(14), and determines bias
  (bullish/bearish/neutral). Used to ground the 5-point AI analysis in actual price
  structure rather than only MA crossover wording.

### Changed
- **AI analysis upgraded to structured 5-point format**: the Groq prompt now receives
  recent 15 candles, swing structure, and current trend phase, producing five distinct
  analysis points per symbol.
- **Design system additions**: new `.badge-compact` CSS class for dense inline badges;
  cross-browser range slider styling (`-webkit-slider-thumb`, `-moz-range-thumb`).
- **Outcome badge formatting**: badges use consistent `+/-` sign notation and the shared
  `.badge-compact` class rather than ad-hoc inline styles.

## [1.1.2] — 2026-04-24

### Added
- **Real-time price quotes**: prices now update every 10 seconds using live market data.
  Taiwan stocks pull from TWSE `mis.twse.com.tw` (the same source 台新/玉山 Securities
  display) during trading hours, with Yahoo Finance v7 as fallback when the exchange
  is closed. Crypto uses Kraken's Ticker endpoint for live last-trade price. US stocks
  use Yahoo Finance v7 real-time quotes.

### Changed
- **WebSocket update interval**: reduced from 30 s → 10 s for near-real-time price
  refresh. OHLCV history (used for MA25/MA60 calculations) is still cached daily —
  only the displayed price refreshes more frequently.

## [1.1.1] — 2026-04-24

### Added
- **Font size toggle**: tap `A⁻ / A / A⁺` in the watchlist header to cycle 13 px / 14 px / 16 px.
  Your pick persists in localStorage and loads before first paint — no size flash on reload.

### Changed
- **Mobile watchlist layout**: signal badge now stacks above the ⚙ and 移除 buttons on narrow
  screens so rows no longer overflow. Symbol name truncates with ellipsis instead of wrapping.
- **Signal date**: now renders in a block element, giving consistent spacing on all screen widths.

### Fixed
- **Stale 無訊號 badge**: when the server sends `signal: "none"` or any unrecognized value over
  the WebSocket, the badge now resets to 無訊號 rather than keeping the previous cross stale.
- **Symbol ID collisions**: `BTC/USDT` and `BTC_USDT` no longer share a DOM element ID.
  Non-alphanumeric characters are encoded as `_<charCode>_` (e.g. `/` becomes `_47_`),
  so price and signal updates always hit the right row.
- **WebSocket reconnect race**: the pending reconnect timer is cleared at the start of
  `connectWs()`, preventing a dangling timer from closing a freshly-opened connection when
  the watchlist re-renders within 5 s of a disconnect.
- **Font size poisoning**: the raw localStorage value is validated against `["sm","md","lg"]`
  before being written to `document.documentElement.dataset.fs`. Invalid values fall back to
  `"md"` in both the inline head script and `currentFs()`.
- **`signal_date` XSS**: the date string is now escaped before insertion into `innerHTML`,
  consistent with all other server-sourced fields.
- **Font size button null guard**: the `wl-fs-btn` click listener is guarded so it won't throw
  if the container renders in a detached DOM node.

## [1.1.0] — 2026-04-23

### Added
- **Proximity alert**: daily scan now fires when price is within 1.5% of MA25 in a golden cross
  environment (`proximity_golden` signal type)
- **Zone exit alert**: fires when price exits the entry zone (>3% from MA25) after a proximity
  alert in the preceding 3 days (`proximity_exit` signal type)
- **AI-generated cross messages**: golden cross and death cross notifications now include a
  Groq-powered analysis; falls back to raw template on API failure
- **Deep-link in alerts**: all push notifications append a `?symbol=` URL that opens the Chart
  tab directly in the app
- **Morning summary** (`cron/morning-summary.ts`): 8am Taipei time GitHub Actions cron sends a
  filtered AI digest — only symbols with an active cross signal; "all quiet" message when none
- **Alert history UI**: new section in Reminders tab shows last 30 signal events from
  `GET /api/signals`
- **Deep-link routing in app.js**: `?symbol=` query param on page load auto-navigates to Chart
  tab; `history.replaceState` strips the param after processing
- **`GET /api/signals` endpoint**: returns last N signal history entries scoped to the
  authenticated user's watchlist symbols (no user_id on SignalHistory — queries via watchlist)
- **`tests/signals-route.test.ts`**: 7 unit tests for limit-parsing logic (default, clamp, NaN,
  empty, boundary, minimum)

### Migration
- Added `proximity_golden` and `proximity_exit` to `SignalType` enum
- Run: `npx prisma migrate deploy`

### Infrastructure
- `.github/workflows/morning-summary.yml`: new cron workflow (00:00 UTC = 08:00 Taipei)
- `INTERNAL_SECRET` and `APP_URL` GitHub secrets required for morning summary workflow

## [1.0.0] — initial release
