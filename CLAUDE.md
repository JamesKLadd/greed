# Greed — working notes

A push-your-luck 5-dice game. TypeScript monorepo: a pure rules engine that the
local UI, the bots, the authoritative online server, and both timed challenges
all share. Read this before exploring — most of what a session re-derives by
reading files is written down here.

## Commands

```bash
npm run dev          # client at localhost:5173
npm run server       # ws + http server on :8787
npm test             # vitest, whole repo
npm run typecheck    # tsc --noEmit per package
npm run lint         # eslint
npm run format:check # prettier (CI runs this — run `npm run format` first)
npm run build        # production client
```

CI (`.github/workflows/ci.yml`) runs typecheck → lint → format check → test →
build on every push. Node 20.

## Layout

- `packages/core` — the engine. Pure, no rendering, no network, seeded RNG
  threaded through state. `run.ts` + `zone.ts` are the pieces the daily and
  weekly challenges share; `daily.ts` and `weekly.ts` are just calendars on top.
- `packages/bots` — exhaustive next-throw model using the real scoring and held
  mat, plus a cached dice-count DP approximation for later throws.
- `packages/protocol` — client↔server message contracts.
- `packages/server` — authoritative WebSocket server + the REST API for
  accounts, friends, leaderboards and both challenges.
- `packages/client` — React + Vite. Plain CSS in `src/styles/*.css`.

## Settled rules (easy to get wrong — do not re-litigate)

- Scoring: 1 = 100, 5 = 50, three of a kind = 100 × face, straight = 500.
  Five of a kind = 1000. Both take all five dice, both **replace** what those
  dice were paying rather than adding to it, and both are **built across several
  throws** — the one place the engine reads the MAT rather than the throw. The
  die that completes either often pays nothing alone (any 2, 3, 4 or 6), so
  scoring the throw on its own busts the best hands in the game. `heldHand` and
  `throwCompletesHand` in `core/src/turn.ts` are the single answer; five of a
  kind had it first and the straight was still busting.
- Per face the engine takes max(triple, all-individual) — three 1s = 300,
  four 5s = 550, five 1s = 500.
- An award broken by putting some of its dice back — a triple as much as a
  straight or five of a kind — still pays what its surviving dice earn alone
  (`standing` / `awardsAfterRethrow` in `turn.ts`). Three 5s with two put back
  leaves a 5 worth 50; dropping it to nothing once stopped that mat ever going hot.
- **Default goal is 3000** (`GOAL_DEFAULT`). It was 2000 once; that was wrong.
- Turn order comes from an opening roll-off: lowest pip total goes FIRST,
  highest goes LAST. **The last seat is the anchor** — it takes the final turn.
  If the last seat is first to the goal it wins outright; otherwise the round
  plays out through the last seat and the highest total wins. Ties → sudden death.
- Scoring dice auto-lock, and the player may overrule that by tapping a die.
  **Once anything has been thrown, at least one die must stay held** — releasing
  the last one is refused, or a throw would be free. The single rule is
  `canToggleLock` in `core/src/turn.ts`; four callers ask it rather than
  restating it.
- Bots have ONE skill level. What differs is temperament
  (cautious/balanced/reckless). There is no difficulty setting.
  Local and online play share `decide`: targets rise with the deficit and the
  leader's proximity to the goal, including shared team totals. Ordinary catch-up
  targets are bounded for custom goals; desperate final-round turns still chase
  the opposing score. A lead is guaranteed only after the last opposing response
  in the active order (sudden death uses its contenders, not the original anchor).
  The next-throw model includes straights/five of a kind built from held dice and
  replacement awards. Never inspect the RNG or seed to choose a bot action.
- Online seats and connections (`server/reconnect.test.ts`): a player is often
  back on a new socket before the old one is missed, so a resumed seat lets go of
  its old socket at once, closing it with 4001, which tells a second tab to stand
  down instead of chasing the seat. A drop or a return reschedules play only when
  it is THAT seat's turn: anyone else's would restart a running clock, and during
  the roll-off it cancelled the timer that starts the game. Closing a room goes
  through `closeRoom`, which also releases its watchers.
- Daily challenge: one run per day, 10 turns. The server generates a secret seed,
  owns the move list, and replays it to derive the score. The client never sees a
  seed and never reports a score.
- A move that ENDS a challenge run makes exactly as many database trips as any
  other move. A roll ends a run only by busting it, so each extra query (~65 ms:
  Render and Neon are far apart) delays precisely the turn-10 bust, and players
  read the wait. Everything a finished run writes therefore rides in ONE
  statement (`settle` in weekly.ts, the `daily_runs` update in daily.ts);
  `challenge.integration.test.ts` counts the trips.
- Daily challenge streaks count `daily_completions`, a permanent record of
  completed dates. The final move writes it in the same transaction as the run,
  and migration/pruning copy completed dates from retained runs before cleanup.
  Never count a streak from `daily_runs`: those expire after 30 days, which is
  what capped streaks at 31. If copying completions fails, skip daily-run pruning.
  The weekly streak is the same, on `weekly_completions` (`weekly-streaks.ts`):
  counted from `weekly_runs` it stopped at about five weeks. Written with the
  attempt in `settle()`; backfilled from runs, `weekly_scores` and
  `weekly_champions`; weekly-run pruning is skipped if that copy fails.
- Weekly challenge: same 10-turn run, resets **Monday 00:00 America/Chicago**,
  best attempt of the week stands. Every attempt gets a fresh secret seed, and
  only one attempt may be open at a time. Unlike the daily, this week's board is
  public from the start.
- Past weekly winners come from `weekly_champions`, retained for the previous
  52 closed weeks. Summaries copy the winner from `challenge_wins` and their
  score before the 30-day replay cleanup. Recovered older winners may have a
  null score; never invent one. If archiving fails, skip weekly-run pruning.
- All-time Daily and Weekly score boards read `daily_scores` / `weekly_scores`,
  compact results retained forever. Completion/settlement writes the score and
  best-turn tiebreak in the same transaction as the run. Migration and pruning
  backfill surviving runs before replay cleanup; skip pruning a kind whose
  scores could not be copied. Never derive an all-time board from replay logs.
  Keep all score summaries so the top 25, personal bests, ranks and run counts
  stay accurate. Daily results still hide today until the viewer completes it.
- Every leaderboard row shows the account's currently equipped avatar / Locker
  portrait, not a look frozen at the time of the run. New personal-best markers
  compare against known all-time history read before play; failed or late history
  must neither invent a record nor block playing a challenge.
- Locker unlock progress is preview information only. A career best turn can
  come from challenges without granting a solo-game badge; never grant rewards
  from a progress counter, or invent exact challenge streaks from earned badges.
- Both challenges order their standings on **score, then the run's best turn,
  then who got there first**. `server/src/ranking.ts` holds the one copy of each
  — `DAILY_ORDER`, `WEEKLY_ORDER` and their aliased and all-time variants — and
  all board, own-rank, placings, champion, tally and all-time queries
  interpolate one of them. They were copies once, and a copy that drifted is
  what credited a weekly win for a week that had not finished.
- Challenge WINS are a ledger, not a count. `challenge_wins` holds one row per
  closed day/week naming its winner, written once when the period closes and
  **never pruned**; `career_stats.daily_wins`/`weekly_wins` are its running
  totals, added to by `refreshCareerChallengeWins`. Never derive a win count
  from `daily_runs`/`weekly_runs`: those are pruned after 30 days, so any count
  of them is a count of the last month. That is what froze a player at four
  wins while they kept winning — and a "recount" from the runs is what erased
  real wins once already. A closed period's result stands, even under a later
  rule change.
- The weekly's `settle()` stores a new attempt when it beats the standing one BY
  THAT ORDER, not merely on score, or the board would rank a player on the
  weaker of two runs they had played. `best_at` is the exception and still moves
  only on a higher score — it means "when this total was first reached". The
  daily needs none of this: a day is one run, updated in place.
- The weekly's ration has changed twice and every week still reports the rule it
  was played under — `weeklyAllowance(week)` in `core/src/weekly.ts` is the one
  answer: unlimited before `WEEKLY_CAP_FROM`, 50 for that single week, 10 A DAY
  from `WEEKLY_DAILY_CAP_FROM` on. A ration change always lands on a Monday, so
  nobody's terms change mid-week. `weekly_runs.attempts` is the week's total
  (what "best of N attempts" means); `weekly_attempts` is the per-day count the
  cap reads. Neither derives from the other.

- Holidays: ONE calendar, `core/src/holidays.ts` (Chicago), shared by client
  and server. Seven holidays — New Year's, Valentine's, St. Patrick's, Summer,
  Halloween, Thanksgiving (4th Thursday), Christmas — and three questions with
  different answers: whose decorations are up (`seasonOnDate`; New Year's takes
  Dec 31–Jan 5 from Christmas), whose gifts can be earned (`holidayOnDate`: the
  day itself, New Year's Eve or Day, or any day of summer), and which challenge
  is the holiday's (`trophyDay`: Jan 1 for New Year's, Jul 4 for Summer).
- Holiday sets (`client/src/game/holidayDice.ts`): each holiday's badge unlocks
  shaped dice, a Classic emoji face, a hat (new look) and a felt. Every piece is
  gated on the BADGE, so holders get pieces added later. Earned by signing in
  on the day or finishing any game or run on it; announced by `HolidayGift.tsx`.
  Sign-in claims before or after the profile reconcile, never during it: the
  reconcile replaces the local profile with the server's reply, which would
  erase a badge granted mid-flight.
- Holiday TROPHIES (`<holiday>-champion`, `holidayTrophy`) are the server's:
  `withChallengeWins` (accounts.ts) adds one for every `challenge_wins` row whose
  day is a `trophyDay` or whose week holds one, on every profile read and write.
  Never let a client grant one. Each unlocks that holiday's gold dice; Past
  winners rows for those periods are themed (`HolidayHall.tsx`).
  `holidayOfChallenge(kind, period)` is the one answer to "what does this
  period play for" — the server's grant, Past winners, and the lobby popup
  (`useChallengeStake` + `HolidayGift stake`, once per account, period and
  device, and `ChallengeStakeBanner` all period) all ask it. A week can be given a holiday's trophy by hand in
  `EXTRA_TROPHY_WEEKS`; add it before the week starts, never to a closed one.
- Gifted cosmetics (`cosmetic_gifts`, `profile.gifts`): a piece given to one
  account by hand, with NO badge — a gift must not claim a win. Server-owned,
  laid over the profile by `withChallengeWins` like the trophies, so a client
  can neither add one nor lose one; `isUnlocked` honours it. Grant by a
  one-time `applyOnce` naming the account as it stands on that deploy, never
  retried (a later sign-up with the name is not the one meant). Announced as
  "gift:<id>" through the holiday popup queue.
- Holiday runners-up (`server/holidayRunnersUp.ts`): when one player wins a
  holiday's Daily AND a holiday Weekly, second place on that Weekly is GIFTED
  the gold dice (`HOLIDAY_GOLD_DICE` in core) — never the trophy — unless they
  already hold it. Decided once per holiday week as it is banked
  (`refreshCareerChallengeWins("weekly")`), while its runs still say who was
  second, and written to `holiday_runner_ups` whatever the answer, so pruning
  can never re-decide it. `holidayDailyOfWeek` pairs a week with its Daily.
- Hats ride in the visual identity (`HATS` in protocol/visual.ts, "none" first
  so old identities clean bare-headed). Drawn once each in `Hats.tsx` and set
  on every head by measured skull-top anchors; check placement at `?hat-review`.
- Advent calendar (`client/src/game/advent.ts`): Dec 1–24, an item behind every
  door. A finished game or run opens the next door, never past today's date
  (so a late start can catch up). Never at sign-in. `profile.advent` is doors
  per year, merged by the higher count (`protocol/src/advent.ts`, both sides).
- Big hands in season (`SeasonalBigHand.tsx`) reuse `readCelebration`, so a
  straight or five of a kind bursts once, never on a reconnect; Classic theme
  gets none.
- A skin's shape travels with its colours as the `--dice-shape` custom
  property (`diceSkinVars`), and `Die.tsx` reads it back off the cascade. Every
  skin states its shape, cubes included, or a nested cube inherits a pumpkin.
  Shaped dice draw inside the cube's 1em square, so they never move layout.
  Scoring pips light up pale, which vanishes on a pale skin: those skins set
  `litPips: "dark"` (carried as `--dice-lit` beside `--dice-shape`, never a
  seventh `--die-*` colour) and keep their dark pips with a glow behind them.
  Check every shaped skin, resting and scoring, at `?dice-review`.

- Roll statistics (`bots/src/throwStats.ts`, `server/src/rollStats.ts`): every
  throw a player makes, kept ROLL_DATA_DAYS (100) in `roll_games` — one row per
  game or run with its throws, choices and a summable tally. Games left
  unfinished are kept too (`finished` false) or only the kind-dice games would
  remain; scores and win rates read finished ones only. A throw's odds
  depend only on the held faces, so "expected" is exact for the player's own
  positions. Daily/weekly are recorded by replaying the run after its
  transaction commits (`afterCommit`); online by watching `applyAndBroadcast`;
  solo games are uploaded from the device (`rollRecords.ts`, which is also a
  guest's only copy). EVERY weekly attempt is recorded, never just the best —
  best attempts are the lucky ones. Online, only actions taken while the seat is
  connected count; auto-played ones were not the player's. Decisions are scored
  by `rollEdge` — expected points, not win chance — and per-game decision figures
  divide by `decGames`, since rows from before decisions were kept have none.
  A tally field added later is backfilled from each row's stored throws in
  `migrateRollStats` (`THROW_BACKFILLS`, keyed on the field being absent),
  never left at zero: zero reads as "never happened". Luck is a SCORE, not
  points: `luckScore` ranks each throw among everything its dice could have
  done (bust worst; then points; hot dice break ties), mid-rank less ½, ×100 —
  −50..+50, exactly zero on average, equally rare outcomes equally weighted.
  Points-over-expected was lopsided (a bust cost ~200, five of a kind earned
  ~800). Summed as `luckQ`, judged against `vLuckQ` ((1 − Σp³)/12 per throw),
  shown PER THROW with a verdict, never as a bare total.
  `dice_audit` holds every die thrown at a table, bots' included, once per game.
  The all-players view is granted by account id in `stats_admins` (snapshot of
  James and Jimmy), never by name. That view can also open one account's own
  report (`/api/stats/user`, `/api/stats/accounts` for the name suggestions),
  both behind the same admin check. Run files are written after the move that
  finished them returns, so integration tests `await statsSettled()` before
  `TRUNCATE users` — without it the two race into a deadlock. `fileQuietly`
  starts that work on `setImmediate`, never inline: filing replays the whole
  run, and done before the reply it froze the run-ending throw — a turn-10
  bust — before the dice rolled, giving the result away.

- Run recap (`bots/src/recap.ts`, `RunRecap.tsx`): how a finished daily or
  weekly attempt went. Dice (luck score) and choices (`decisionCost`) are judged
  APART; the verdict must never blame a choice for how it turned out. Fetched by
  its own request (`/api/recap`), never sent with the move that ends a run: see
  the database-trips rule above. The client drops a recap whose score is not the
  run on screen.
- Watching a run (`server/src/replays.ts`, `RunReplay.tsx`): the server replays
  the seed and moves and sends the board after each move, never the seed. Today's
  dailies stay locked until the viewer has finished their own. A run that no
  longer replays to its stored score (a rule changed since) is refused, not shown
  wrong. Winners' runs are kept for good as FRAMES in `winner_replays`, so a rule
  change cannot rewrite them; if copying them fails, skip pruning that kind.
  Turn buttons keep each turn's result hidden until it has been watched.
  `weekly_last` holds each player's last finished attempt, best or not, written
  inside `settle`'s one statement. Sharing it copies the frames to `shared_runs`
  under a random id (`/?run=<id>`, open to anyone, 90 days); nothing is public
  until the player presses Share.
- Reminders (`server/src/reminders.ts`, `net/push.ts`, `public/sw.js`): opt-in
  web push. One evening message until the Daily AND all of the day's Weekly
  attempts are done, titled with the most urgent thing (a 3+ day streak, a 2+
  week streak on Sunday), and none after 7 days without playing; the holiday
  Daily in the morning; losing first place in the weekly EVERY time it happens.
  The other two go at most once a day (`push_sent`). The server sleeps, so
  Vercel's schedule calls `api/remind.ts`, which wakes it; `sendDue` alone
  decides what is due, which is why `/api/push/due` needs no password. Vercel's
  free plan runs a job once a day, at some point in its hour, in UTC: hence one
  job per possible hour, summer and winter (`remind.test.ts`). Render can refuse
  the waking call with a 429 and not start the server, so it is retried. Each
  round logs what was due and delivered; Settings can send a test. The signing keys
  live in `server_secrets`; replacing them silently strands every device.
- Rate limits read the caller's address from `cf-connecting-ip` first: the first
  entry of `X-Forwarded-For` is whatever the caller wrote. Wrong passwords are
  also counted per ACCOUNT (`loginAllowed`), which no forged address gets round.

## Deploying — both halves ship on a push to `main`

- **Client → Vercel.** Auto-deploys on every push to `main`. Public URL
  `playgreed.vercel.app`.
- **Server → Render.** **Also auto-deploys on every push** — `render.yaml` sets
  no `autoDeploy: false`, so Render's default applies. `greed-server.onrender.com`.
  Free plan, so it sleeps after ~15 min idle (~30-50 s cold start) and its build
  takes a few minutes.
- **A server Render cannot wake restarts itself.** The free plan sometimes fails
  to start a sleeping server and then answers every request 503 with
  `x-render-routing: hibernate-wake-error` until it is redeployed. When the
  client cannot reach the server (`net/serverRecovery.ts`) it asks
  `api/wake-server.ts`, a function on the Vercel site, which looks for itself,
  twice, and calls Render's Deploy Hook only on that exact failure. Needs
  `RENDER_DEPLOY_HOOK_URL` on Vercel (Production); without it nothing is
  restarted. Never turn it into a timer: a timer that checks the server keeps it
  awake.
  More often Render just turns the first requests away from a sleeping server (a
  429, or a request held open) without starting it. No redeploy helps; asking
  again does, so the client polls `/health`, says the server is waking, and
  reloads the failed screen through `useServerBack`.
- **Database → Neon Postgres.** Credentials only in the gitignored `.env.local`
  and in Render's env. `migrate()` runs on the server's boot and is idempotent,
  so schema changes land with the deploy that carries them.

Nothing here needs doing by hand. **Do not tell the user a redeploy is
outstanding, or that a server change is waiting on them** — an old note claimed
Render was manual and it is not.

The two do not finish together, though: Vercel is quick and Render's free-tier
build plus boot is not, so for a few minutes after a push the new client is
talking to the old server. Hence:

> Any screen reading a field the deployed server has not sent yet must survive
> getting `undefined`. Normalise once at the network boundary rather than
> guarding at each use — `fill()` in `net/daily.ts` and `net/weekly.ts` are the
> worked examples. A whole feature the running server has never heard of should
> say so plainly (`WeeklyUnavailable`), not throw.

It is a short window rather than an open-ended one, but it is every push, it
covers the slowest half of a deploy, and a cold start widens it.

## Releases

The user drives them. They name the version and the date and supply the
update-log bullets **already written**. Paste those verbatim into
`RELEASES[0].notes` in `client/src/game/changelog.ts` — do not rewrite them, and
do not invent a version or date.

Bump the version in the root `package.json` and all five `packages/*/package.json`,
then regenerate the lockfile with `npm install --package-lock-only` (it records
workspace versions; a stale one once caused a Render `E404`).

If a change lands in an already-named version that their bullets don't cover,
add a line for it **and say so**. It is their list.

## Verification depth

Match the effort to the change. The repo's history rewards thorough checking,
but it is easy to spend far more than a change is worth.

- **Small / local** (a predicate, a string, a style): the affected test files,
  plus typecheck. Full suite once before committing.
- **A feature**: full suite, and drive the real app — `npm run dev` plus a
  browser. Vitest runs in node with no DOM, so nothing renders in tests; the
  dev-only UI gallery at `?ui` and a real browser are the only things that can
  check layout.
- **Anything touching the database**: a real Postgres is worth standing up.
  `DATABASE_URL` unset degrades to guest play, which is also a useful test.
- Don't re-run the whole suite after every edit — it takes ~30 s, most of it the
  bots' win-rate tests.

## Contract tests that catch omissions

These exist because each of them shipped broken once. If one fails, it is
telling you about a missed step, not asking to be edited:

- `i18n.test.ts` — every English key exists in `es` and `fr` with the same
  `{placeholders}`, and every id-built key (`ach.*`, `cosmetic.*`) exists.
  Adding an achievement, cosmetic or avatar means adding catalog entries in all
  three languages.
- `steam.test.ts` — every achievement maps to a distinct `ACH_*` Steam name.
- `changelog.test.ts` — `RELEASES[0].version` must equal the client's
  `package.json` version.
- `styles.contract.test.ts` — cosmetic CSS variables, no malformed hex.
- `tableGeometry.test.ts` — the seat pods don't collide or leave the screen, at
  2-8 players across several screen sizes. Keep it in step with `game.css`.

## Conventions

- Comments explain _why_, especially where a simpler-looking approach was tried
  and failed. Commit messages do the same at length.
- Player names are data and are never translated. Release notes are deliberately
  untranslated too — they are a record of what was done on a date.
- `.claude/` and `.env*` are gitignored. Never commit credentials.
