# Oasis Rig Agent

The lightweight app that runs on each simulator. It knows the rig's identity,
shows the current driver, reads completed laps out of iRacing, and reliably
ships them to the backend even across network drops and restarts.

## Status

Built and verified end-to-end against the live backend:

- ✅ Per-rig config + bearer-token auth
- ✅ Heartbeat (rig shows online on the staff dashboard), and since `0.4` the
  rig's whole status report to the server-side monitor, once a minute, from a
  process running below normal priority - see
  [Heartbeat and footprint](#heartbeat-and-footprint)
- ✅ Current-driver display (polls the assignment)
- ✅ Durable, idempotent lap outbox (SQLite) — survives outages and restarts
- ✅ Capture-time attribution: every queued lap carries the `rigAssignmentId`
  the rig had when the lap was detected, so a lap that waits out an outage is
  still credited to the driver who drove it (agent `0.2` and later; the backend
  stores a lap from an older agent unattributed rather than guessing)
- ✅ Deferred stamp for laps captured before the agent has ever reached the
  backend - a rig PC that reboots during an outage cannot say who is in the
  seat, so those laps are held **unresolved**: durable, but unsendable until the
  first successful assignment poll stamps them. Sending an explicit null there
  would tell the backend the rig was empty and lose a checked-in driver's laps.
  An outbox left behind by a pre-`0.2` build upgrades the same way: nothing in it
  carries a stamp, so its whole backlog is held unresolved until that first poll
- ✅ "Switch driver / sign out" - the stint ends on the rig the moment the
  button is pressed, whether or not the backend can be reached. A press the
  venue link swallowed used to do nothing at all, leaving the departed driver in
  the seat and stamping the next person's laps with them; now the checkout is
  queued durably (it survives a rig reboot) and re-sent on the next successful
  poll. It names the assignment it is ending, so a checkout that lands after the
  next driver has checked in closes the stint it was pressed for and never
  theirs. In the meantime laps on that rig carry no owner and land unclaimed on
  the staff dashboard. Two presses have nothing durable to be delivered from:
  one made by an agent that has never completed an assignment poll, which cannot
  name a stint to close and so has nothing to queue at all, and one whose outbox
  write failed - that retry runs for as long as the agent does, but a restart
  before the link returns would lose it. Both say so on the press instead of
  promising a delivery; the failed write is the one that leaves a retry
  outstanding, so it says it again on the rig's status line until the backend
  accounts for it, while the press that named no stint has nothing to show
  there. Either way a stint the backend still holds open on that rig has to be
  cleared from the staff dashboard
- ✅ A lap the backend **refuses** is quarantined, not retried forever. The
  body is validated whole, so one lap it will not accept 400s the entire batch;
  the agent reads the zod issue paths, which name events by their position in
  the batch, parks exactly those rows in the outbox with the reason the backend
  gave, logs each once, and flushes the rest of the queue. The lap is kept and
  never sent again - the outbox holds the only copy of it there has ever been -
  and it is counted apart from the queued laps on the status line, because it is
  waiting for a person rather than for the link to come back. Before this any
  non-2xx threw, which the agent could not tell from the venue's network being
  down, so it marked the rig offline and re-sent the identical oldest-first
  batch every five seconds: one bad lap held every lap queued behind it for the
  rest of the night. Only a refusal that NAMES events quarantines anything; a
  401 from a rotated rig token, a 429, or a proxy's error page names no lap, so
  those still count as unreachable and everything is retried
- ✅ **Lap detection from iRacing** (`"telemetry": "iracing"`) - reads the
  sim's shared memory on the rig PC and posts each completed lap with the
  track, layout and car exactly as iRacing names them. See
  [iRacing telemetry](#iracing-telemetry) below, including what has and has
  not been verified against the real sim.
- 🟡 **Live race position** (`rig-agent/0.8-neon`, which also carries the redesigned window) - every few seconds
  while iRacing is in a session, the rig reports its own car's place, lap and
  gap to the leader for the league-night race board. Built and unit-tested;
  **not yet run against real iRacing**. See
  [Live race position](#live-race-position), and its checklist before
  2026-10-07.

- ✅ **Sign-in window** (`0.6`): on the rig the walk-up sign-in and driving
  screens are a WinForms window over the same Core and the same server routes
  as the console screens, which stay one flag away (`--console`). See
  [Walk-up mode](#walk-up-mode-the-rig-is-the-check-in).
- ✅ **The venue's look, name first** (`0.8-neon`, one exe with the live race position): the window is drawn in the
  wall's and the website's colours and faces with the Oasis mark; the driver
  types a name and the rig works out whether they are new or returning
  (`GET /api/auth/name`), so "Raced here before?" is gone; the driving screen
  carries their best lap tonight and their place on tonight's board, off the
  feed the wall reads. Mockups of every screen are in
  `docs/images/rig-window/` (the window only runs on a rig PC).

One host, two builds. The `net8.0` build is a console program that runs on
macOS, Linux and Windows, so the whole agent can be tested anywhere (the
iRacing source itself only reads on Windows); the `net8.0-windows` build is the
same program plus the sign-in window, and is what the rig runs. Both are
`OasisRigAgent/Program.cs` over `OasisRigAgent.Core`.

## iRacing telemetry

`OasisRigAgent.Core/Iracing/` is the real telemetry source. It opens iRacing's
shared-memory map `Local\IRSDKMemMapFileName` **read-only** and its data-ready
event with `SYNCHRONIZE` only, exactly the way the Phase 1 spike recorder does
(`spike/OasisSpike`), and never writes to the sim. The parser is the spike's,
ported rather than replaced by a package: it is repository-owned, has no
dependencies, treats every header field as untrusted, and already had
synthetic-buffer tests. The candidate libraries (IRSDKSharper, irsdkSharp,
iRacingSdkWrapper) are permissively licensed but bring YAML and reflection
machinery this agent does not need, and none has been run on an Oasis rig
either, so a dependency would have bought nothing the spike had not proven.

**How a lap is detected** (`LapDetector`, pure and unit-tested with hand-built
tick sequences):

- `LapCompleted` going up by one is a crossing of the timing line. Its time is
  `LapLastLapTime` (seconds), which iRacing may publish a few ticks after the
  counter moves, so the detector waits for that channel to change from the
  previous lap's value, or for three seconds of ticks to pass, before it trusts
  it.
- The track, layout and car are `WeekendInfo.TrackDisplayName`,
  `WeekendInfo.TrackConfigName` (null when empty, i.e. a single-layout track)
  and the player's own `CarScreenName` from `DriverInfo.Drivers`, read from the
  session-info YAML with a line scanner (`SessionInfoParser`). **The backend
  matches the featured combo by exact string equality** against these, which
  is why the agent logs them verbatim on every lap and the diagnostic prints
  them with the SQL to copy.
- Incidents are the change in `PlayerCarMyIncidentCount` across the lap. If
  the sim does not publish that channel the lap is posted with no incident
  count and the backend treats it as clean.
- Skipped, with the reason logged: a crossing made while the driver's own car
  was not on track (`IsOnTrack` false - spectating, a camera on another car),
  no lap time (`LapLastLapTime` at or below
  zero - an out lap or an invalid lap), a lap that touched the pit lane
  (`OnPitRoad`, which also drops the out lap after a stop), a reset, tow or
  trip to the garage mid-lap (`Lap` going down, `EnterExitReset` changing,
  `PlayerTrackSurface` -1, `IsOnTrack` dropping), a lap during which a replay
  was playing, a counter jump of more than one (missed ticks), a time over
  thirty minutes (the backend's bound), a lap that completes before the
  session info has named a track and car, and a lap still showing the lap time
  that was on screen when the counter last went down (stale).
- `LapCompleted` going DOWN (exit to the garage, reset, tow, session restart)
  is a resync, not a lap and not a jump: the next rise of any size - iRacing
  briefly putting the old count back, seen on a real rig, or the out lap after
  a garage exit or reset, which is never timed - quietly re-baselines with no
  lap line, and the log prints one `lap counter resynced` line. The first
  crossing after a drop is therefore never timed; the one after it is, and the
  stale-time rule above keeps it from re-posting the lap time shown before the
  drop.
- A new session (`SessionNum`, `SessionUniqueID` or `PlayerCarIdx` changing),
  iRacing dropping out of a session, or
  iRacing closing and reopening all re-baseline the detector with no lap
  emitted, and the last lap time shown before it counts as stale, so a new
  session still displaying the old one's last lap does not post it. iRacing
  not running is the normal idle state: the source retries
  once a second and the status line says `sim idle`.
- Pause needs nothing: no line is crossed and the lap time is the sim's own.

**What has and has not been verified against real iRacing.** Lap detection
is verified on the owner's rig with the diagnostic below (2026-09-26, test
drive, FIA F4 at COTA Grand Prix): it connected, read the session strings
`"Circuit of the Americas"` / `"Grand Prix"` / `"FIA F4"`, timed each lap, and
exposed the garage-exit counter drop that is now a resync (its tests replay
that log). The other trap sequences in
`OasisRigAgent.Tests/Iracing/LapDetectorTests.cs` - pit lane, tow, replay,
session change - are still written from the SDK's documented behaviour. At
the 2026-09-27/28 event the rigs posted laps to the hosted app automatically,
through internet drops that the outbox and retry path absorbed; run the
diagnostic on every rig before trusting the wall.

### Diagnostic mode - run this first on a rig PC

```text
OasisRigAgent.exe --diagnose
```

Reads only. Posts nothing, saves nothing, needs no `agent.config.json`. Start
iRacing, join a session, get in the car and drive; it prints:

```text
[19:41:02] iRacing CONNECTED
[19:41:02] SESSION track="Circuit of the Americas" config="Grand Prix" car="FIA F4"
           iRacing ids: TrackName="cota gp" TrackID=218 CarID=137 PlayerCarIdx=0
           featured-combo SQL for the wall (copy exactly):
           insert into featured_combos (combo_date, track_name, track_config, car_name, incident_limit)
           values (venue_today(), 'Circuit of the Americas', 'Grand Prix', 'FIA F4', 0)
           on conflict (combo_date) do update set ...;
[19:44:10] LAP 1  -> would NOT post: iRacing reported no lap time for it (out lap or invalid lap)
[19:46:45] LAP 2  2:32.340  incidents=0  -> would POST  track="Circuit of the Americas" config="Grand Prix" car="FIA F4"
```

If it sits on `iRacing NOT RUNNING or not in a session`, the sim is not
publishing telemetry: check that iRacing is in a session (not the menus) and
that the agent runs as the same Windows user. `shared memory NOT READY: ...`
with a `raw header:` line is normal for a few seconds while a session loads -
iRacing sets the connected bit before it fills in the rest of the header (the
first real rig showed `tickRate=0` at that moment) - and it clears by itself;
the reader never stops on it, it retries every second. If it never clears,
the raw header line is what to send. The one `NOT READY` reason that is not
a session loading is `tickCount N has not advanced in 30s`: the connected bit
is still set but iRacing has stopped updating the block, which is a hung or
crashed sim - it clears when the tick count moves again, so restart iRacing if
it does not. `HEADER ver=2 status=1 tickRate=60 ...`
is printed once the block is usable. A `WARNING this iRacing build does not
publish: ...` line names channels the detector expected and did not find.
Press Enter to stop.

### Setting the featured combo from what the rig reports

The wall only ranks laps whose strings equal tonight's `featured_combos` row.
Paste the `insert ... on conflict` statement the diagnostic printed into the
database (Neon's SQL editor, or `psql`), replacing `venue_today()` with the
event's date as `'YYYY-MM-DD'` when setting it the night before. The same
strings appear on every lap the running agent queues:

```text
[telemetry 19:46:45] lap 2 2:32.340 incidents=0 queued as track="Circuit of the Americas" config="Grand Prix" car="FIA F4"
```

A lap whose strings differ from the row is stored but marked invalid
(`WRONG_TRACK_CONFIGURATION` / `WRONG_CAR`) and does not rank; fix the row, not
the agent.

## Live race position

For the league-night race board: when two cars swap places in a hosted
iRacing race, the wall shows it within seconds. Every rig reports only its own
car. The server keeps the latest row per rig, joins it to whoever is signed in
on that rig, groups rigs by iRacing's `SessionUniqueID` and puts them in race
order (`GET /api/race/live`; how it orders them is the web side's
`docs/live-race.md`). So identity comes from the rig's assignment exactly as a
lap's does - there is no mapping of iRacing accounts to people - and a car
driven from a PC without this agent does not appear.

**What it reads.** Beside the lap detector's channels, every frame:
`SessionState`, `SessionFlags`, `SessionTimeRemain`, `SessionLapsRemainEx`,
`PlayerCarPosition`, `PlayerCarClassPosition` and `LapDistPct` (scalars, read
the way every other channel is), plus the player's own element of three
64-car arrays - `CarIdxF2Time`, `CarIdxLastLapTime`, `CarIdxBestLapTime` - each
one 4-byte read at `offset + PlayerCarIdx * 4`
(`IracingMemoryParser.ReadElement`), never the whole array. The session type
("Practice", "Open Qualify", "Race") is `SessionInfo.Sessions[SessionNum].SessionType`
from the session-info YAML, scanned when iRacing bumps its update counter, as
the track and car already are - and, while the running session has no type in
it yet, once a second under the same counter, because iRacing can publish the
sessions list after the track and car. Everything is read-only, like the rest
of the agent.

**What it sends.** `RaceStatusReport` (`OasisRigAgent.Core/RaceStatus.cs`)
mirrors `raceStatusEvent` in `apps/web/src/lib/events.ts`; both change
together. One ~500-byte JSON object to `POST /api/agent/race-status`, built by
`RaceStatusSampler` (`Iracing/RaceStatusSampler.cs`, pure, unit-tested like
`LapDetector`), which also turns iRacing's sentinels into nulls (position 0,
lap time -1, 32767 laps, 604800 s) and clamps the rest to the contract's
bounds, because one value past them is a 400 and the car vanishes from the
board. `gapToLeaderS` is `CarIdxF2Time[PlayerCarIdx]` as read: seconds behind
the leader in a race, a lap time in any other session - the server only reads
it as a gap when the session type says Race.

**When.** Sampled every 2.5 s, and only while there is a row: iRacing
connected, `SessionState` 1-6, a session id and a car index, no replay
playing, and a tick within the last 5 s (a sim that stops ticking stops
reporting, so the board dims it rather than freezing it in place). A row goes
when it differs from the last one sent in anything but its sample time and the
session clock; an unchanged one - a car parked in the pits - goes again after
7 s, inside the feed's 15 s dim. Nothing is sent between sessions.

**Failure.** No outbox and no retry: a position is worth something for
seconds. A report the site does not take is dropped, cut off after one
interval if the site is slow, and a fresh sample goes in its place on the
next interval - one timeout or 5xx mid-race costs one sample, not a dimmed
car. Only a 404 (a site without the route) or three failures in a row hold
the rig back for 30 s (`RaceStatusReporter.FailureBackoff`), so a site that
cannot take the reports hears from each rig twice a minute, not every 2.5 s.
It never changes the rig's online/offline status line - a site without the
route yet would otherwise flap it - and prints one notice when it starts
backing off (`live race position is not reaching the site (HTTP 404)`), not
one per attempt. Laps are unaffected either way.

**What it costs.** One more `RunLoop` in `AgentService` - the poll and flush's
timer pattern, on the thread pool, no new thread - in the same below-normal
priority process. On the telemetry thread, about fifteen more small reads per
frame from memory it already maps and two small objects (the tick and its
timestamp wrapper); the row is built only when the loop asks for it, every
2.5 s.

### The race line in the diagnostic

`--diagnose` prints the row once a second while it would report one, read off
the same sampler the agent posts from:

```text
[20:14:03] RACE P2 (class P2)  type="Race" state=racing(4)  CarIdxF2Time=1.284s  SessionUniqueID=187643 SessionNum=2  |  lap 5 done 4 at 37.2%  last 1:42.341 best 1:41.900  pit=no inc=2 car=7 flags=0x00040000  left 0:23:41 / 12 laps
```

and, when it would not, why - once per change:

```text
[20:31:40] RACE not reported (not in a live session): SessionState=0 replay=False SessionUniqueID=187643 PlayerCarIdx=7
```

### Verify on a real rig before Wednesday 2026-10-07

Nothing in this repository has read `PlayerCarPosition`, `SessionState`, a
`CarIdx*` element or `SessionInfo.Sessions` on a real rig yet; every rule above
is pinned against synthetic shared memory built from the SDK's documented
layout. Do this with the `0.8-neon` exe, before trusting the board:

1. **One rig, any session.** `OasisRigAgent.exe --diagnose`, get in the car.
   `RACE` lines appear once a second, with no `WARNING this iRacing build does
   not publish` line (one would name a race channel this build lacks), and
   `type=` names the session as iRacing's own session screen does.
2. **A hosted session with at least two rigs**, both running `--diagnose`:
   - `SessionUniqueID` and `SessionNum` are the **same number on both rigs**.
     If they differ, the server cannot put the two cars in one race.
   - `type="Practice"` in practice, the qualifying type (`"Open Qualify"` or
     `"Lone Qualify"`) in qualifying, and `type="Race"` in the race.
   - `state=` steps through the race start: get in car (1), parade laps (3),
     racing (4), then checkered (5) and cool down (6) at the end.
   - In the race, both rigs' `P` match iRacing's own standings, and the two
     never show the same position.
   - **Overtake mid-lap**, well away from the start/finish line, and watch
     when `P` changes on both rigs: at the pass, or only when the cars next
     cross the line. The web feed orders a race under green by `done N at
     NN%` (laps completed, then lap distance) on the assumption that `P`
     moves only at the line, so also check that those two count up smoothly
     and that a car just across the line never reads as further back than
     one that has not crossed it. Write down what was seen and tell the
     developer before Wednesday.
   - `CarIdxF2Time` reads `0.000s` on the leader and the other car's seconds
     behind it, growing and shrinking with the gap; compare it with iRacing's
     own relative or timing screen. In practice it holds a lap time instead,
     which is expected.
   - `pit=yes` on pit road; `last` and `best` match iRacing's timing screen
     after a lap; `lap` and the `at NN%` lap distance count up.
   - Open a replay: the line turns to `RACE not reported ... replay=True`, and
     comes back on returning to live. Leave the session: the `RACE` lines stop.
3. **The running agent against the hosted site** (the web route
   `POST /api/agent/race-status` deployed first), two rigs signed in to two
   drivers, in a hosted race: no `live race position is not reaching the site`
   line on either rig; `GET /api/race/live` lists both rigs in one session,
   in race order, each with its signed-in driver; an overtake shows on
   the feed within about five seconds; closing one agent dims that rig after
   about 15 s and drops it after about 60 s.
4. **Footprint:** the [FPS check below](#checking-the-footprint-on-a-rig-with-iracing)
   on one rig during that race, agent running versus closed.

Write what was seen into [Verified](#verified), as was done for lap detection.
If it cannot be done by Tuesday, the night still runs on the fastest-lap
format: install the `0.8-neon` exe anyway and set `"raceStatus": false`
in each rig's `agent.config.json` (or `OASIS_RACE_STATUS=0`). The agent then
reads none of the race channels and posts nothing to the race route, so laps,
sign-in and the heartbeat run as they did on `0.5-monitor`, and the rig
monitor sees the current version instead of warning about every rig. Do not
leave `0.5-monitor` on the rigs: from the deploy that expects `0.6` the
monitor's outdated-agent warning (rule 11) opens on each of them.

## Un-parking a quarantined lap

Quarantine is one-way. The agent parks a lap the backend refused and nothing in
the agent ever un-parks it: no retry, no timer, no restart, no command. Getting
a parked lap moving again is a hand edit of the rig's outbox, and this is how
you do it.

Nothing is lost while it sits there. The lap stays in the outbox with the
reason the backend gave, and the status line counts it apart from the queued
laps (`n lap(s) the backend rejected - kept, not sent`), so the rig tells you
the condition exists rather than reading the way it read while the wedge was
live.

**Know which case you are in before you touch anything.**

- *One lap, or a few.* The backend refused those specific laps and accepted the
  rest. This is the ordinary case: a 36-minute pit-box in-lap past the ingestion
  bound, a payload a build produced wrong. The queue drains, the count stops
  growing, and it can wait until morning.
- *The count climbs and never stops.* Every batch is being refused by name. That
  is a web-side validation **tightening** - a deploy that narrowed what
  `/api/agent/events` accepts, the shape of commit `2adf3cc`, which added the
  `lapTimeMs` bound - now 400s every batch and names every lap in it, so the
  agent parks the night's laps as fast as it flushes them. Fix or roll back the
  backend first. Un-parking before the backend accepts those laps parks them
  again on the next flush.

**Recovery, in order:**

1. Stop the agent on that rig.
2. Open its outbox: `outbox.db`, beside the executable
   (`AppContext.BaseDirectory` - the same folder as `OasisRigAgent.exe` and
   `agent.config.json`).
3. See what is parked and why. `rejected_reason` is the whole story: null means
   the row is still sendable, non-null means it is parked and holds the line the
   backend gave for it.

   ```sql
   select event_id, created_at, rejected_reason from outbox
   where rejected_reason is not null order by created_at asc;
   ```

4. Confirm the backend now accepts what it refused. Read the reason, and check
   the deploy actually changed: a raised bound, a reverted validator, a fixed
   payload. If nothing changed, stop here - the next flush will park these rows
   again with the same reason.
5. Clear the reason on the rows you want back. They become ordinary queued laps
   and go out on the next flush, oldest first.

   ```sql
   -- one lap
   update outbox set rejected_reason = null where event_id = '<event-id>';
   -- everything parked, after a backend fix that covers all of it
   update outbox set rejected_reason = null where rejected_reason is not null;
   ```

6. Start the agent. The parked count drops to zero and the queued count picks
   those laps up. If they are refused again, they park again with the current
   reason, and nothing is lost.

Laps that are genuinely invalid and are never going to be accepted can be left
parked. They cost one row each and keep the record of what the rig captured.

## Projects

```text
OasisRigAgent.Core    # cross-platform: config, queue, backend client, orchestrator, iRacing source,
                      #   and WalkUp/ - the sign-in state machine, lap board and window model
OasisRigAgent         # the host: console screens (+ --diagnose) in every build; Windows/ adds the
                      #   WinForms sign-in window to the net8.0-windows build only
OasisRigAgent.Tests   # xUnit (queue reliability, client contract, lap detection, session-info
                      #   parsing, the sign-in rules, the window's model, the console as a process)
```

The rules of walk-up mode live once, in `OasisRigAgent.Core/WalkUp/`:
`SignInFlow` is the sign-in state machine (`SignInStep` documents every step and
move), `SignInAttempt` maps the check-in client's answers, `LapBoard` is the
driver's laps as queued/posted rows, `WalkUpRules` holds the warnings, the
log-out wording and the seat-emptying on start, and `WalkUpViewModel` is
everything the window draws. The console loop (`DriverPrompt.cs`) and the
window (`Windows/WalkUpForm.cs`) are both thin fronts over them, so a rule
changes in one place and `SignInFlowTests` pins it for both.

## Configure

Copy `OasisRigAgent/agent.config.sample.json` to `agent.config.json` beside the
executable, or use env vars (which override the file):

| File key | Env var | Meaning |
|---|---|---|
| `backendBaseUrl` | `OASIS_BACKEND_URL` | e.g. `https://oasis-race-control.vercel.app` (must be `https://`; `http://` only for localhost) |
| `rigToken` | `OASIS_RIG_TOKEN` | the rig's secret bearer token |
| `rigNumber` | `OASIS_RIG_NUMBER` | e.g. `1` |
| `telemetry` | `OASIS_TELEMETRY` | `iracing` (read the sim), `simulated` (fake laps, testing only), `none` (heartbeat and driver display only) |
| `rigQrToken` | `OASIS_RIG_QR_TOKEN` | this rig's check-in slug (the `/r/<token>` on its QR code). Set it to run [walk-up mode](#walk-up-mode-the-rig-is-the-check-in) - the sign-in window on the rig build, or the console screens with `--console`; leave it out for the staff console |
| `simulateTelemetry` | `OASIS_SIMULATE=1` | older spelling of `telemetry: "simulated"`; ignored when `telemetry` is set |
| `raceStatus` | `OASIS_RACE_STATUS` | `false` (or `0`) turns the [live race position](#live-race-position) off: none of its channels are read and nothing is posted to the race route. On when absent |

Two rigs against the hosted app, each with its own token
([how to set one](#change-a-rigs-token)):

```json
{ "backendBaseUrl": "https://oasis-race-control.vercel.app", "rigToken": "<RIG 1 TOKEN>", "rigNumber": 1, "rigQrToken": "demo-rig-1", "telemetry": "iracing" }
```

```json
{ "backendBaseUrl": "https://oasis-race-control.vercel.app", "rigToken": "<RIG 2 TOKEN>", "rigNumber": 2, "rigQrToken": "demo-rig-2", "telemetry": "iracing" }
```

`rigQrToken` is the slug in the rig's `/r/<token>` check-in URL
(`rig_qr_tokens.token`); the seed's are `demo-rig-1` and `demo-rig-2`. If new
slugs were inserted for the event, use those.

### Protect the rig's token

`agent.config.json` is plain text, and `rigToken` is what the backend knows the
rig by, so set up each rig PC with these in place:

- **Limit who can open the folder.** Keep the agent in a folder of its own, not
  on the desktop or in a shared folder. In the folder's Properties > Security,
  leave access only to administrators, SYSTEM and the Windows account that runs
  iRacing and the agent. That account needs Modify, not just Read: the agent
  keeps its lap queue (`outbox.db`) in the same folder.
- **Keep the desktop closed to customers where practical.** The agent runs as
  the account that is signed in, so that account can always open the folder.
  Have staff start iRacing and the agent, and leave customers with the sim and
  the sign-in window.
- **Give every rig its own token**, and keep no copies of the file in shared
  drives, chats or screenshots.

### Change a rig's token

Do this when a rig PC is replaced or leaves the venue, when a copy of its file
may have gone elsewhere, and after an off-site event. The backend stores only
the token's SHA-256, one per rig, so the old token stops working the moment the
new one is saved. Do one rig at a time, with nobody driving on it:

1. On the rig, log the driver out and close the agent, so its sign-out goes out
   with the old token. Leave `outbox.db` where it is: laps still queued in it
   carry no token and are sent with the new one.
2. On your own computer, make a token and its hash:

   ```bash
   token=$(openssl rand -hex 32)
   echo "token: $token"
   printf %s "$token" | openssl dgst -sha256 -r   # the 64 characters before the space
   ```

3. In the database, save the hash, never the token itself, for that rig number.
   It should report one row updated:

   ```sql
   update rigs set agent_token_hash = '<hash>' where rig_number = 1;
   ```

4. In that rig's `agent.config.json`, replace `rigToken` with the new token and
   save. If `OASIS_RIG_TOKEN` is set on the PC, change it there instead, because
   it overrides the file.
5. Start the agent, which reads the file only at start-up. `/staff/rigs` should
   show the rig `online` within a minute. If the agent stays offline, the
   token in the file and the saved hash do not match; its laps stay queued until
   they do.

## Walk-up mode: the rig is the check-in

With `rigQrToken` set, the rig runs the loop the owner asked for: "the user
types their name and then as they make laps it assigns it accordingly. When
they are done, they just exit out the program and then it waits for the next
person." Since `0.6` it is a window, and since `0.8-neon` it wears the venue's look
and asks for the name first; the same flow in a console window is the
window's fallback, one flag away.

### The sign-in window

`OasisRigAgent.exe` on the rig opens one ordinary window - resizable, centred
on the screen, never on top of iRacing and never full screen, so staff can
reach anything else beside it - in the venue's look: the near-black of the
wall and the website, the cyan and pink accents, Orbitron for headings,
Rajdhani for text and Windows' own Consolas for lap times, the Oasis helmet
in the header over the site's gradient rule (`Windows/Brand.cs` takes the
colours from `apps/web/src/app/globals.css` by name; the two faces travel
inside the exe under the Open Font License and are registered
process-private, nothing is installed on the rig). Type is
sized to be read from the seat and scales with the window when a resize ends.
Under the header: the warnings standing right now in orange, one prompt at a
time in large type with its notice on the line above (red for a problem,
green for the last driver's thank-you), and the last few lines the console
would have printed in small grey type at the bottom (lap skipped and why,
iRacing connected, the status line when it changes). Every screen is drawn in
`docs/images/rig-window/` as an HTML mockup with the same layout, colours,
sizes and wording, with a PNG of each, because the window itself only runs on
the rig.

**Sign in.** The name, Enter or Next, and nothing else until the backend has
said whether that name is already somebody's (`GET /api/auth/name`; the
window shows "Looking up Mike..." meanwhile). A taken name shows "WELCOME
BACK" over it and asks for the PIN - a masked field that takes four digits
and nothing else, Enter or Sign in - with **Not you? Pick a different name**
(Escape does the same) for a newcomer who happened to type a name that is
somebody else's. A free name shows "NEW DRIVER" and has its owner pick a PIN
and type it again before anything is registered. A refused sign-in - wrong
PIN, two tries used, a name taken between the lookup and the sign-up, backend
unreachable, the previous log-out still owed - comes back with the reason on
the red line; the rules are the console's exactly (below), and so are the
words. The window takes no input while the backend is asked.

**Driving.** "DRIVING AS" and the driver's name in cyan, the welcome line,
and a card with the two numbers the owner asked for: their **best lap
tonight** in the largest type on the screen (gold when it leads) and their
**place on tonight's board** ("P2", "of 3 drivers tonight"), read off the
same public feed the wall's tonight board polls
(`/api/leaderboard/tonight?limit=all`), so the rig and the wall agree by
construction - a lap in the wrong car or over the incident limit is on
neither, and the card says "No valid lap yet in <combo>" until the first
clean one. The feed is read every 20 seconds while a driver is seated, once
more about a second after one of their laps posts, on a thread-pool loop
that never touches the window's thread, and not at all once they log out; a
feed that cannot be reached keeps the last answer and says so once in the
grey lines. Below the card, their laps as a list - lap number, time,
incidents, and `queued` until the backend has the lap, then `posted` - and
the **Log out** button at the top right. Only laps stamped with this
driver's stint are listed; a lap read while nobody was signed in appears in
the grey lines as "lap not counted - sign in first", as on the console. Log
out ends the stint here at once, tells the backend now or when it can be
reached, and returns to the sign-in screen, which thanks the driver and says
what the backend has been told.

**Closing.** The window's close button, Alt+F4, Task Manager's End task and a
Windows shutdown all run the same exit work as the console's Ctrl+C, close
button and shutdown: the seated driver's sign-out and the goodbye heartbeat,
each waited for up to three seconds. The sign-out is recorded in the outbox
before the network is touched, so a backend that does not answer gets it on
the next start. An ordinary close shows "Signing out..." and the window
closes itself once the work is done; it never freezes while waiting. A
Windows shutdown reaches the window as `FormClosing` while Windows is still
waiting for the answer, and that one close waits in place, which is what
gives the sign-out its three seconds. A sign-in still in flight when the
window closes is waited for out of the same bound: an answer that arrives
seats the driver and signs that stint out by id; one that does not leaves a
durable record (`AgentService.UnknownStint`) that the next start settles by
ending whatever is open on the rig, and the status line says a sign-out is
owed until then.

The window is deliberately light: plain WinForms controls, no web view, no
timer, no animation, a redraw only when something changed and fonts rebuilt
only when a resize ends, one small GET every 20 seconds for the standing card
while someone is driving, in a process that already runs below normal
priority - iRacing keeps the CPU and the frame rate
(see [Heartbeat and footprint](#heartbeat-and-footprint)). Everything it
shows comes from `WalkUpViewModel.Snapshot()` in Core, and the agent's loops
never wait on the window.

### The console screens (`--console`)

`OasisRigAgent.exe --console` runs the same mode in a console window instead -
the fallback for the window itself, over the same state machine and the same
server routes, so it asks for the name first too and needs the same backend. The `net8.0` build (macOS, Linux) is console-only and
treats `--console` as given. On Windows it always opens a console window of
its own, even when started from a command prompt, so nothing a driver types is
read by the prompt instead; a shortcut to `OasisRigAgent.exe --console` is the
easiest way to run it.

The console is two screens, and it is cleared whenever it moves between
them.

**Sign in.** The name first; it is looked up, and a taken name is asked for
its 4-digit PIN while a free name has its owner pick one - typed twice. Each
prompt is its own screen. The PIN shows as it is typed (the rig keyboards are
hard to type on blind), and the screen is cleared the moment Enter is
pressed, so it is gone before the next person sits down. Enter alone at any
prompt after the name goes back to the name - "not you?" for a newcomer who
typed somebody else's name. A refused sign-in comes back to the name with the
reason.

```text
============================================================
  OASIS RACE CONTROL - RIG 01 - SIGN IN
============================================================

Type your name for the leaderboard and press Enter:
Mike
```

```text
============================================================
  OASIS RACE CONTROL - RIG 01 - SIGN IN
============================================================

Welcome back, Mike
Type your 4-digit PIN and press Enter (not you? Enter alone goes back to the name):
4821
```

**Driving.** The signed-in name and one instruction. Enter is the log-out
button: it logs the driver out and clears back to the sign-in screen, which
thanks them. Below it the driver sees each lap: queued as soon as it is
read, and posted once the backend has it. A lap not timed (pit lane, reset)
says why. A lap driven while nobody is signed in says "lap not counted - sign
in first": the backend keeps it as an unclaimed lap, and it never ranks.

Both screens open with a warning line for each problem still standing -
the backend unreachable, iRacing not running or not in a session, laps the
backend refused, a log-out that could not be saved, lap reading stopped, an
iRacing build that does not publish what laps are read from (the last two
stand until the program is restarted) - so clearing the screen never hides
one. The driving screen redraws itself when
that set changes. The sign-in screen does not, because clearing it would hide a
half-typed name or PIN; a new warning is printed below the prompt instead. A
status line is printed when the
connection or the sim changes, or laps are waiting or refused, not on every
poll.

```text
============================================================
  RIG 01 - DRIVING: Mike
============================================================
Welcome back. Your laps post automatically.

Press Enter to log out.

[20:05:11] Lap 2  2:17.217  incidents 0 - queued
[20:05:13] Lap 2  2:17.217  incidents 0 - posted
[20:07:30] Lap 3 not counted: the lap went through the pit lane (out lap or pit stop) - not timed
```

A name and a 4-digit PIN are the driver's for the whole event: the same name
and PIN on either rig, on either day, come back to the same driver, so every
attempt at a fast time lands on one leaderboard row.

How it works, with one small route of its own on the server: the typed name
is looked up (`GET /api/auth/name?displayName=...`, one bit - taken or not,
the same bit the leaderboards and a 409 from register already gave away),
then a returning driver's name and PIN are logged in through the backend's
own driver sign-in (`POST /api/auth/login`), and a new driver's are
registered (`POST /api/auth/register`) once the PIN has been typed the same
twice; then `POST /api/checkin` with this rig's QR token and the takeover
confirmed - the same requests the phone pages send. A backend older than the
lookup answers it 404, which the rig reports as such at the name; `--console`
on the same build is no help there, since both fronts share the flow. The next lap is stamped with the new
stint at once. Logging out goes through the agent's existing
switch-driver (durable: a sign-out the backend cannot be told about now is
delivered later, and until then this rig's laps carry no owner). A sign-in
delivers any such sign-out first and waits for the backend to take it, so the
same driver signing straight back in gets a fresh stint rather than the one
being closed.

Closing the program signs the driver out too, by every way it can close:
Ctrl+C, the window's close button, a Windows shutdown, or its input ending.
The sign-out is recorded in the outbox first and the agent then waits up to
three seconds for the backend to take it. Closed with nobody signed in, it
sends no sign-out (only the goodbye heartbeat): with no stint of its own to name, a checkout would end
whatever is open on the rig, such as a phone check-in. And every start empties the seat
before it asks for a name: it ends whatever is open on this rig - a stint
whose sign-out never landed, or a phone check-in - and in walk-up mode the
agent only ever stamps a lap with a stint its own check-in created, so a lap
driven before anyone signs in on this run is nobody's, never the last
driver's.

- The rig looks the name up instead of guessing from a failed login, and
  instead of asking "Raced here before?" as the first window did (the owner
  had the question dropped). The guess is what went wrong at the 2026-09-28
  event: a returning driver's wrong PIN was tried as a new sign-up and they
  were told to use a different name. The lookup is deliberately one bit:
  whether the name exists, which the leaderboards show anyway; not whether it
  is a guest's, banned, or without a PIN.
- A taken name: the PIN is asked once, and a wrong one once more. After the
  second wrong PIN: "That PIN does not match. Ask staff to reset your PIN, or
  press Enter to try a different name." A name that has used its two tries
  gets the same message immediately if it is typed again, in any case, without
  asking the backend (or looking it up), until someone signs in. So one
  sign-in makes at most two failed logins for a name, and someone typing a
  name that is not theirs cannot lock the real driver out (the backend locks
  a name at five). This path never registers anything. Staff reset a PIN on
  `/staff`; there is no PIN reset on the rig. A newcomer who typed somebody
  else's name goes back to the name (Not you? / Enter alone) and nothing was
  tried for it.
- A free name: the PIN is typed twice, and two that differ are both asked for
  again on the rig, without a backend call. A PIN mistyped once at sign-up is
  one its owner can never sign back in with. A name taken between the lookup
  and the sign-up (two rigs, one name, the same minute) says so and goes back
  to the name, where typing it again finds it taken and asks for the PIN.
  This path never logs in. A check-in that fails after the sign-up says the
  driver is signed up and goes back to the name, which is theirs now.
  Names are unique across everyone the app has ever stored, not only this
  event's drivers.
- Five wrong PINs lock that name for 15 minutes; the console says until when,
  and to ask staff to reset the PIN, which clears the lock.
- The PIN is exactly 4 digits; anything else asks for it again and never
  reaches the backend.
- The backend allows about ten sign-ups a minute per network address, and the
  two event rigs share one, so a run of new names (taken ones too) on either
  rig can make both wait a minute.
- Names are 2 to 24 characters: letters, numbers, spaces and `. _ ' -`.
- A rig whose QR token is not registered says so at the first name and asks
  again; fix `rigQrToken`.

## Heartbeat and footprint

The owner's rule for anything that runs on a rig: "it is very crucial that
iracing takes priority to maintain high performance and high FPS". So the
agent reports and the server judges. Every rule, alert and summary runs on the
backend; the rig only says what it already knows.

**What it sends.** One `RIG_HEARTBEAT` every 60 seconds, about 600 bytes, on
the wire the agent already posts laps on (`HeartbeatReport` in
`OasisRigAgent.Core/Heartbeat.cs` mirrors `heartbeatEvent` in
`apps/web/src/lib/events.ts`; both change together): the agent version, the
rig clock (the server derives clock skew from it), when the process started
and how many times it started in the last 24 hours (the outbox's `start_log`
table), OS uptime, the telemetry mode, whether iRacing is connected and in
which session - track, layout and car in the strings laps are posted with -
whether lap reading stopped and which variables the iRacing build does not
publish, the assignment laps are being stamped with, queued and parked lap
counts with the age of the oldest queued lap, whether a sign-out is still
owed, when the last lap was captured and posted, walk-up sign-in failures and
agent notices since the previous heartbeat, the agent's own CPU and memory,
and a `sequence` number counting up from 1 in each process. The server does
not use `sequence` yet: PR 38 (heartbeat storage) stays as it is and strips
it, and the next monitoring PR (PR 3, the evaluator) will accept it. It
carries no driver name: the server knows the driver from the assignment.

**What it costs.** It is built from state the agent already holds; the only
file it reads is the outbox counts. No new thread and no new timer: the
heartbeat is one `Task.Delay` loop in place of the 30-second one it replaced.
No GPU. The process runs at **below-normal priority** (set first thing in
`Program.cs`, after `--diagnose`, which is unchanged), so whenever iRacing and
the agent both want the CPU the scheduler gives it to iRacing. The telemetry
thread keeps waiting on iRacing's data event as before; the lap detector
already tolerates a late tick.

**Offline.** Only the heartbeat backs off. Every 60 s while it gets through;
after one that does not (unreachable, timed out, or answered with any error)
it is retried once 10 s later, so a blip stays well inside the monitor's
two-minute silence rule. If that fails too, the gaps are 120, 240 and then at
most 300 seconds, each within 10% jitter, back to 60 on the first heartbeat
that gets through. The heartbeat keeps this schedule on its own: its outcome
never changes the connection status, which the assignment poll and lap flush
own and which therefore cannot flap on a heartbeat's answer. The poll and
flush keep their intervals, because they carry the laps and the sign-out.
Notices and sign-in failures raised while the
backend is away are kept (the newest ten notices) and arrive with the first
heartbeat that gets through. A backend that refuses the report as invalid input
gets the bare `{type, agentVersion}` heartbeat instead, so a schema mismatch
costs the monitor detail and never makes the rig read as silent.

**Goodbye.** Every way out - `q`, input ending in walk-up mode, Ctrl+C, the
window's close button, a Windows shutdown - sends one last heartbeat with
`shuttingDown: true`, in parallel with the walk-up sign-out and under the same
three-second bound, so a rig that was closed reads differently from one that
lost power. Pulling the plug sends nothing, which is the case the monitor's
silence rule is for. The goodbye is the last heartbeat the process sends: only
one heartbeat is ever on the wire, the agent awaits an ordinary one already
in flight and cancels it once half the budget has gone, and none starts once
the goodbye has begun. A cancelled request may still have reached the server
and be stored after the goodbye. The server does not order heartbeats by
`sequence` yet - PR 38 (heartbeat storage) stays as it is and strips it -
and that ordering arrives with the next monitoring PR (PR 3, the evaluator),
which will accept `sequence` and ignore an ordinary heartbeat that arrives
after a goodbye with a lower sequence.

**Sign-in failures** are counted from the answers the check-in routes give
(`SignInFailureWatch`, handed to `DriverCheckInClient` as its HTTP handler), not
from the prompt's exceptions: `wrong_pin_or_name` (a returning driver's wrong
PIN - a login answering 401 - or a name that is already taken or not allowed,
including one the name lookup refuses), `locked`, `rate_limited` (also the
lookup's shared-address limit), `unreachable`, `other`. Only the returning
path logs in and only the new path registers, and a refused lookup stops the
driver before either, so each refused answer is one failed sign-in. A
failure stays in every heartbeat until one is answered, so from
`rig-agent/0.5-monitor` each heartbeat also carries every reported failure's
own sequence number (`signInFailureSeqs`, the newest ten), and the monitor
counts a failure re-reported after a lost answer once.

### Checking the footprint on a rig with iRacing

The live number is on every heartbeat (`agentCpuPercent`, `agentMemoryMb`). To
confirm iRacing's frame rate is unaffected, run this on the rig, with nothing
else running:

1. **Setup.** An iRacing test session, FIA F4 at COTA Grand Prix, a fixed
   graphics preset. Install [PresentMon](https://github.com/GameTechDev/PresentMon)
   or [CapFrameX](https://www.capframex.com/) to record `iRacingSim64DX11.exe`
   frame times.
2. **Baseline, three runs.** Agent not running. Drive five timed minutes per
   run; record average FPS and 1% low.
3. **With the agent, three runs.** `OasisRigAgent.exe` in walk-up mode (the
   sign-in window), a driver signed in, backend reachable. Same protocol. One
   more run with `--console` tells the window's share from the agent's.
4. **Agent footprint during step 3** - in PowerShell, one sample every 5 s for
   5 minutes:
   ```powershell
   Get-Counter '\Process(OasisRigAgent)\% Processor Time','\Process(OasisRigAgent)\Working Set - Private' -SampleInterval 5 -MaxSamples 60 | Export-Counter -Path agent-footprint.blg -FileFormat blg
   ```
   In Task Manager > Details, the `OasisRigAgent.exe` row must show priority
   "Below normal" and 0 in the GPU column (add the columns with a right-click
   on the header). The console's first lines, and the window's grey log
   lines, also print `Priority: below normal (iRacing comes first)`.
5. **Offline, one run.** Unplug the rig's network for five minutes mid-run:
   the agent's CPU must not rise and the FPS capture must not change.
6. **Pass when** the agent averages at most 1% of one core, its private working
   set stays at or under 60 MB with `--console` (the window build has not been
   measured on a rig yet - record its number on the first run and set its bar
   from that; WinForms adds memory, not CPU), the with-agent average FPS and 1% low sit within
   the spread of the three baseline runs, no lap in the agent log is skipped
   for missed ticks, and the heartbeat's `agentCpuPercent` agrees with the
   counter within half a point (both are percent of one core).

### Measured on a Mac (no iRacing)

Not a substitute for the procedure above - there is no iRacing here, so it
says nothing about frame rate - but it bounds what the agent itself costs.
Machine: Apple M1 Pro (10 cores, 16 GB), macOS 26.2, .NET 8, a Release
`osx-arm64` build of `0.4-monitor` in the staff console, simulated telemetry
emitting a lap every 8 seconds (far busier than a real driver), against a
local stub backend, on 2026-09-28. 18 minutes: 10 online, 5 with the backend
killed, 3 back online. CPU is from the process's cumulative CPU time (`ps`),
the rest from `dotnet-counters` (`System.Runtime`, 5-second samples).

| | Online | Backend down | Back online |
|---|---|---|---|
| CPU, share of one core | 0.40% | 0.23% | 0.22% |

- The heartbeat's own `agentCpuPercent` read 0.21-0.43% once warm (0.9% on
  the minute that included start-up JIT), agreeing with `ps`.
- Working set 38-55 MB in steady state, 66 MB peak at start-up; managed heap
  3.5 MB on average, 7.2 MB at most.
- About 13 KB allocated per second across the whole agent (lap flushes and
  assignment polls included); three garbage collections in 18 minutes, none
  of them gen 2.
- Process nice value 10 (below normal) throughout.
- Each heartbeat was 720 bytes on the wire (596 before the first poll).
- Offline, the heartbeat backed off: after the last answer at 601 s, the next
  that got through was at 1019 s, about 100 s after the backend came back,
  instead of one a minute. That run predates the current schedule (one retry
  after 10 s, then 120, 240, 300 s); after a long outage the next heartbeat
  can still land up to 300 s (plus 10%) after the backend returns.
- SIGTERM with the backend up sent the goodbye (`shuttingDown: true`) after
  the queued laps had drained, and the process exited 0.

## Run (from source)

```bash
export PATH="$HOME/.dotnet:$PATH"
cd apps/rig-agent
dotnet test                          # unit tests (net8.0 build; runs on a Mac)
dotnet format --verify-no-changes    # CI fails on any formatting drift; drop the flag to fix
OASIS_BACKEND_URL=https://oasis-race-control.vercel.app \
OASIS_RIG_TOKEN=dev-rig-1-secret OASIS_RIG_NUMBER=1 OASIS_TELEMETRY=simulated \
  dotnet run --project OasisRigAgent -f net8.0 -c Release
```

`-f net8.0` is needed because the project builds two targets; `dotnet build`
of the solution compiles the `net8.0-windows` window too, on any OS
(`EnableWindowsTargeting` fetches the Windows Desktop reference pack), but it
only runs on Windows: there, `dotnet run --project OasisRigAgent -f
net8.0-windows` opens the window with `OASIS_RIG_QR_TOKEN` set.

`s` + Enter switches driver, `q` quits.

## Build the Windows exe

```bash
cd apps/rig-agent/OasisRigAgent
dotnet publish -c Release -f net8.0-windows -r win-x64 --self-contained -p:PublishSingleFile=true
# → bin/Release/net8.0-windows/win-x64/publish/OasisRigAgent.exe  (no .NET install needed on the rig)
```

Copy `OasisRigAgent.exe` and `e_sqlite3.dll` from that folder to the rig PC,
put `agent.config.json` beside them, and run the exe (a shortcut, or a command
prompt in that folder). With `rigQrToken` set it opens the sign-in window; a
second shortcut to `OasisRigAgent.exe --console` is the fallback. It must run
as the same Windows user that runs iRacing, because the shared-memory map is
per session. Run `OasisRigAgent.exe --diagnose` first on any new rig (it opens
a console window of its own, which closes when Enter stops it - copy any lines
to send before pressing Enter). A configuration error is printed to the command
prompt the exe was started from, or shown in a message box when double-clicked.

### Verify the window on a rig

The window cannot run on the Mac that builds it, so these are checked on the
rig before the night, with the hosted backend and the rig's real
`agent.config.json`:

1. **Start.** Double-click the exe. One ordinary window, centred, no console
   behind it, in the venue's colours with the helmet and "RIG NN" in the
   header; headings in Orbitron and text in Rajdhani (if everything is in
   Segoe UI the embedded faces did not register - the grey lines say so at
   start-up); "Connecting to Oasis Race Control..." then "Type your name"
   within a few seconds; `/staff` shows the rig's seat empty even if someone
   was checked in before. Drag the window larger and smaller: the type
   follows when the drag ends, nothing overlaps, and the window can be moved
   aside and iRacing clicked.
2. **Returning driver.** A known name: "Looking up <name>..." then "WELCOME
   BACK" with the name in cyan and the PIN masked as dots; **Not you? Pick a
   different name** returns to the name. A wrong PIN says "That PIN does not
   match "<name>". Type it again." with the name kept; a second wrong one
   says to ask staff; the right one shows "DRIVING AS <name>" and `/staff`
   shows them checked in on this rig.
3. **New driver.** A free name: "NEW DRIVER" with the name in pink, a PIN
   typed twice (two that differ are both asked again, nothing registered);
   the driver appears in `/staff` and the name is taken from then on - type
   it again on the other rig and it asks for the PIN.
4. **Laps and the card.** With no valid lap the card reads "--:--.---" and
   "No valid lap yet in <tonight's combo>". Drive one: the row appears
   `queued` and turns `posted`, and within a couple of seconds the card shows
   the time and "P<n> of <m> drivers tonight", matching the wall's tonight
   board and `/leaderboards`; a time that leads is gold. Pull the network,
   drive one, the orange warning appears and the row stays `queued`; plug it
   back and it posts and the card catches up.
5. **Log out.** The button returns to sign-in with "Thanks <name>, you are
   logged out."; `/staff` shows the seat empty.
6. **Every way out.** With a driver signed in: close button; Alt+F4; Task
   Manager End task; a Windows restart. After each, `/staff` shows the seat
   empty and the rig monitor shows a goodbye, not a silent rig. Start the exe
   again each time and check step 1 clears a seat left open.
7. **Fallback.** `OasisRigAgent.exe --console` from a shortcut opens a console
   window with the same name-first screens; closing it signs the driver
   out the same way.
8. **Footprint.** Task Manager > Details: priority "Below normal", GPU 0,
   and the window idle at 0% CPU with a driver signed in; iRacing's frame
   rate as in [Checking the footprint](#checking-the-footprint-on-a-rig-with-iracing).

The project owner lifted the Phase 0 venue-safety gate for this project's
software on Oasis computers on 2026-09-26 ("disregard that rule we are past
that. We need this to run"); its guidance - read-only access to iRacing, no
elevation, no writes to the sim - stays as recommendations this agent follows.
See [docs/venue-safety.md](../../docs/venue-safety.md).

## Verified

Run end-to-end against the live Vercel + Neon backend: the agent connected,
polled and displayed the checked-in driver, queued simulated laps, flushed them
(pending count returned to zero), and the laps appeared on the production
leaderboard. Queue reliability (idempotency, oldest-first, restart survival),
capture-time stamping across a checkout, the deferred stamp across an outage and
restart, the offline switch-driver and its queued checkout, the backend
client's result mapping, the shared-memory parser's bounds checks, the
session-info scanner, and every lap-detection trap listed above are covered by
the xUnit suite (`dotnet test`).

The offline switch-driver was also run against a real `next start` backend on a
throwaway Postgres: with the backend killed mid-session the driver's press left
their assignment open and every following lap credited to them as a valid,
ranking lap; with the fix the same run leaves those laps unclaimed and delivers
the checkout when the backend returns. The departing driver's own laps, driven
before the press, are still credited to them.

The quarantine was run the same way, against `next start` on a throwaway
Postgres. Seeded with a four-lap backlog whose second lap is a 36-minute pit-box
in-lap (iRacing's `LapLastLapTime` includes time parked in the box, so this is a
real lap, not corrupt data), the agent before the fix flapped between online and
offline and held all four laps indefinitely with none stored. After it, the rig
stays online, the bad lap is named once on the console and parked, and the three
good laps land attributed and valid on the leaderboard. Restarting the agent on
that outbox does not re-offer the parked lap; pointing it at the same backend
with a rotated token quarantines nothing and keeps retrying, which is what stops
a bad token from retiring a night's laps.

A lap the backend cannot attribute - nobody was checked in when it was captured,
it was driven outside the window of the assignment it names, or it names an
assignment this rig has never had - comes back as
`accepted_unattributed`: the backend stored it with no driver, so the agent
settles it and the outbox drains. Only laps the backend did **not** store (an
error, or a status this agent is too old to recognise) stay queued, because the
outbox holds the only durable copy. See the event model in `docs/plan.md`.

On macOS the iRacing source runs only as far as it can: the parser and
detector against synthetic shared-memory blocks and tick sequences, and the
whole agent against a local backend with the simulated source. Against the real
sim, lap detection is verified on the owner's rig with the diagnostic above,
and at the 2026-09-27/28 event the rigs posted laps to the hosted app
automatically.

The live race position (`0.8-neon`) is covered the same way and no
further: the array-element read, the session-type scan, every sampler rule,
the send cadence, the drop-on-failure loop and its 30 s backoff on a 404 or
three failures in a row by the xUnit
suite. On 2026-10-01 the report's JSON - an ordinary row, every sentinel,
every upper and lower bound, values past them, non-finite and unknown
channels - was parsed by hand with `raceStatusEvent` as it stands on the web
lane `fm/oasis-race-status-web` (`80c7008`, zod 4.6.5): every row passed
with exactly the schema's keys, and that check is what found the sampler
letting `sessionNum` 64 through where the schema stops at 63. The schema is
not in this branch, so nothing re-runs that check; re-do it when either side
changes. It has not been run against real iRacing; the
checklist in [Live race position](#verify-on-a-real-rig-before-wednesday-2026-10-07)
is what is owed.
