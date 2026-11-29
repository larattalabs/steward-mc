# T4R-PIN: Steward ready for the Architect pin carrying T4R-D (as-built, 2026-11-22)

**Pinned to Architect 0.91.0** (API 1.72.0, kit 0.79.0, published jar sha256 `5eea4921…`, nesting lab_ui 0.6.2), built offline without
`ARCHITECT_JAR`:
- **Units:** Java 1003/1003; npm 332/332.
- **Strict e2e** `stub --clients 2 --ports 9126,9128 --only undo,revert,update,district,survival,crash`: 346/348. Both misses are storage-hall
  proposals; the offer takes the newest version, @2, which isn't carried. No known-risk conservation row tripped.
- **Certificates** (MEASURE-M2, MEASURE-M4 9o):
  - crop_farm@1 is carried (smoke) at 0.91.0.
  - storage_hall@1 and @2 are **fully measured** at 0.91.0, kit/checker 0.79.0:
    - @1: hall 218/218, survival 26/26, bounds 58/58;
    - @2: hall 218/218, bounds 382/382, sort 260/260, sort-survival 19/19, sort-cargo 26/26, sort-crash 68/68 (sort-plain wasn't needed:
      sort's coverage passed).
  - @2's first 0.91.0 runs failed on the harness, not the hall. FL (S-M5-17/18, first in 0.91.0) keeps a mid-build insert out of F, so B2's
    old judge and its F 0 take-back were wrong. M4b-074 fixed the harness, and S-M5-17/18 are closed in ARCHITECT-ASKS.
  - Units after the measurement: 1003/1003. The 2 storage-hall offer misses aren't re-run yet (the nightly window); the batch's full stub
    covers them.
- **The sculpt crash flows are back in batch runs** (PLR): docs/SPEED-CUTS.md "Restored" and the PLAN Decisions row.


Strict tier. Branch `t4r-pin` (cut from main bc60f501): `t4s-pre` merged, then T4RD-S (LEFTOVERS rows T4S-PRE and T4RD-S), against Architect
`slice/T4R`. **It builds only with `ARCHITECT_JAR`** (it uses `Busy`, `OwedPart`, `RemovalFinished`, `RemovalStopCause.WAITING_BEHIND`) until
`architect_version` moves to the release. The RC jar is slice/T4R **367e40ce** (Architect's release fix round), built with the sidecar bundle
(`sidecar` `npm run build`, then `./gradlew --offline --no-daemon jar`; `architect_mc-0.90.0.jar`, sha256 `2419d017…`) in
`_work/architect-mc-t4r-steward-rc`. The first pass compiled against 68d2b065 (pre-fix) only.

**367e40ce's changes, taken:** a whole region's `Busy` names the region as its REMOVAL_FINISHED does, and `Busy.finishedBy(RemovalFinished)` is
Architect's own match. Updates now releases a busy wait only when `finishedBy` says its blocker ended, so another removal's end no longer
releases it; a detail-token or untyped wait, which carries no blocker kind, still goes on any removal's end. owedParts is now filled on group,
stage, region and revision futures, which `Undo.growth` and `takeUpEmpty` already read, so no code changed. A blocker that stops fires no event,
so every wait is bounded: Updates by its timer (a timer's release only asks again, never counts as finished), and a held cancel by a re-read
every 60 s, 10 times, then said once (`SettlementRunner.heldStep`). The undo held notes were already re-read by the 10 s growth sweep.

## What was built
- **Merge** (0b15da97): conflicts in RefusalWords, SettlementRunner and e2e.mjs resolved toward main plus T4S-PRE; the fake's T4S-PRE site-group
  map renamed `siteGroups` (main's `groups` holds design groups).
- **One busy rule** (`SiteBusy`): `ArchitectRefused.busy()` first, else the detail token. HELD_DECIDED is decided. REMOVAL_IN_PROGRESS and
  WAITING_BEHIND wait for the blocker. OPERATION_IN_PROGRESS, PLAYER_BLOCKS_RETURNING, `held(other)` and any unknown kind are retried soon
  (`Undo.asking`, 5 x 2 s), as Architect's javadoc says.
- **Words by kind** (`RemovalStops`): rows 1-5 and 7 (chain, group and village undo, growth take-up, cancel, unrecorded road), and rows 8-12
  through `RefusalWords` (either shape). The blocker is named only in Steward's words: the old <lot>, your old buildings, <town>'s old buildings,
  else "a build nearby". Never an Architect id, and never "being taken down" for something that isn't a removal. WAITING_BEHIND gets stop words
  and a tail.
- **Updates**: a SITE_BUSY answer, as a failed future or a delta refusal (the async path drops its detail), is never put in `FAILED` and never
  logged. It waits, asked in the inbox and said once per version. Any REMOVAL_FINISHED releases a wait behind a removal; a timer releases
  either kind, and a removal's end also releases an untyped busy (its cause unknown). At most 5 timed tries per version per session, so Full
  autonomy can't loop; the player's own ask starts the count and the words again. **Revert**: a busy refusal is a NOTE naming no
  site change, never a FAILED REVERTED.
- **Owed** (`OwedParts`): said only for parts whose recipient is the settlement's owner *and* whose reason is `crate_settle`, `crate_putback` or
  `group_refund`, an allowlist that keeps out `player_blocks`, `cargo`, unclaimed and later reasons. Used by `Undo.growth`, `takeUpEmpty`
  (refund line and `notPlacedNote`), `RemovalEnds`, and the sweep.
- **The adapter** (`RemovalEnds.init`): REMOVAL_FINISHED is subscribed once at mod init (so Architect's replay after a restart is never fired
  before Steward listens), used only while a world runs with the feature, behind a LinkageError guard. `RemovalEnd` carries
  stage, revisionId and owedParts. `Undo.endedBy` is the one event-to-entry match, so an event says its refund only for the entry it took down.
  The sweep reads `Sites.removalResult` only for what it logs without the event.
- **Bar 7b (S-1)**: on `removal_finished`, the placer's blocks are judged by `owedParts` (player_blocks, `dev.pt.uuid`) with the ground 0, and
  after the restart the placer's `dev.stockpile.owed` must be unchanged. Older Architects keep the dropped judge. MEASURE-M2 is updated.

## Design checklist
- **A1 (one record):** Steward writes no new store. "Was it removed" is Architect's answer or event plus Steward's PROJECT_REMOVED entry, logged
  once on a fresh read (`notYetLogged`, `retired`). "What is owed" is Architect's owed store and the immutable `removalResult`/`owedParts`
  snapshot; Steward only reads them for words. A busy update or revert has no record at all (Updates) or only a NOTE (Revert).
- **A2 (persist before mutate):** every new path changes no world, stockpile or ledger state. A busy refusal began nothing on Architect's side,
  and Steward's only writes are notes (`closeEntry`, the revert NOTE), saved through `Settlements.log`'s durable save. Updates' busy map is
  memory that decides only whether to ask again.
- **A3 (second crash):** the sweep and the event log each entry once on a fresh read. A crash between the log and its words loses the words,
  never repeats them (words follow a successful log). A crash after a busy refusal leaves the closed note, so no later removal is taken for it.
- **A4 (key per operation):** the owed parts' keys are Architect's (per attempt). Steward's busy-update key is `siteId@version`, so a newer
  version is a new operation. The event match is per (kind, id) against the logged entry, idempotent on saved state.
- **A5 (holds after restart):** Architect's admission. Steward never reads absence as gone after a busy refusal (the group test removes a site
  and still logs nothing).
- **A6 (refunds from what was removed):** Steward says Architect's `refund` and the owner's refund-kind owed parts, both snapshotted from the
  removal. It never computes a refund.
- **B7 (legacy in flight):** a pre-T4R removal's `removalResult` is null, so nothing is said; its owedParts are empty, so the old refund line is
  unchanged. Old held notes keep T4S-PRE's sweep.
- **B8 (one rule):** one busy classifier (`SiteBusy.kindOf`), one owed rule (`OwedParts.sum`), one event match (`Undo.endedBy`). Rows 8-12 share
  `RefusalWords`, and Updates and Revert share `BusyUpdates.busyOf` at the point the outcome is chosen.
- **B9:** no repeated-edge area yet; the GPT rounds are pending.
- **B10 (old saves):** no save format change. NOTE entries are an existing kind, and `SaveCompatTest` passes.

## Tests and red-again
- T4RDTest: 16 rows (finishedBy release, the held cancel's bound) (one proves a busy group undo never reads absence as gone without txn removals). T4SeamTest's held(other) row now expects the busy words. Two RemovalStopsTest rows were red against the RC before the
  WAITING_BEHIND words. npm `test/owed-cargo.test.mjs`: 4.
- Red-again (`artifacts/t4r-pin/redagain.log`, each fix reverted and red, then restored):
  - kindOf, typedToken;
  - chain, group (with and without T4) and region busy;
  - Updates' busyOf, its retry bound, the re-ask said again, the untyped release;
  - the revert NOTE;
  - the owed reason and recipient filters;
  - the sweep's once;
  - the WAITING_BEHIND tail;
  - the finishedBy match and the typed busy kept, the held cancel's bound (on 367e40ce);
  - the 7b ground, guard, placer-filter and restart judges.

## In game (RC 367e40ce, $0, ports 9126/9128)
- **e2e `stub --only undo,revert,update,district,survival --clients 2`:** 201/224.
  - 21 of the 23 misses are the module certificate gate. crop_farm and storage_hall are measured on 0.89.0 and the RC reports 0.90.0, so
    there are no module offers, no module quotes, and the halls are left out (as RC-088 had). The queue's unit bound stopped
    composed-modules-restart.
  - The other 2 were the T4 words row reading Architect's own `Txn event: tx-9` log line: a judge bug, now chat-only.
  - The rerun `--only supplied-growth`: 27/27.
- **After the GPT fix round:** `--only undo,revert,update,supplied-growth --clients 2`: 146/155. All 9 misses are the same certificate gate.
- **Bar 7b** (`module-measure.mjs survival`): 57/57.
  - The placer is owed exactly its replants, cobblestone and torch per growth, with nothing on the ground; after the restart its owed
    entries are unchanged.
  - The first run was 54/57: Architect's `dev.rv.undo` doesn't serialize `owedParts` (SliceRvDev, despite STEWARD-SYNC's A3 line). The judge
    now falls back to the placer's owed store (`dev.stockpile.owed`) across each undo, S-1's stated alternative, and still fails with neither.
- **Hall tool:** `survival` 26/26; `sort-crash --version 2` 68/68, with the T4 rows on (FKC1 custody on disk at the halt, FKC2, re-undo
  NOT_ALLOWED, nothing given twice).
- **Not run:** the crop_farm smoke carry's `record --smoke`, which needs the pin's module.json kit pins. Its other steps (offline, ingame,
  bounds, field) are left for the pin.

## GPT review (rule 4)
- **Early review:** NOT SAFE, 3 P1 (`artifacts/t4r-pin/gpt.log`), each checked in code before fixing (rule 5):
  - P1-1: a stage's REMOVAL_FINISHED was taken as its whole group's (handle dropped the stage);
  - P1-2: the group and site-by-site undo went on after their intent note failed to save;
  - P1-3: an untyped busy update was released by any unrelated removal's end, past its retry bound.
- **One fix round** (25b0fda7):
  - a stage event is `doneKind stage`;
  - no undo without its saved intent;
  - finishedBy or the timer only.
  - P2s also fixed: the preview words, the growth watcher while held, the road line's own id, an empty chat capture failing.
  - Red-again for each: stageEvidence, intentAbortGroup, intentAbortChain, unmatchedTimerOnly, heldWordsEmpty.
- **Final pass: SAFE** (`gpt2.log`). Three P2s left:
  - the unrecorded road's `why` prefix (Districts, from main) still names the road id;
  - the T4 words judge passes on unrelated chat only;
  - the preview wording is tested by classification, not through `Updates.refresh`.
- **Kept on purpose:** the village (region) undo still goes on when its intent fails to save (main's SD2 decision, batch review 3). The
  final pass judged it not a P1.

## T4S-PRE's "at T4c" list
1. The adapter in `RemovalEnds.init`: done (owedParts from the event, not `Sites.owed` keys).
2. Owed from the result: done for `Undo.growth`'s refund line and `takeUpEmpty`'s `notPlacedNote`; the e2e conservation sums (OVF-S3) are TXN-S.
3. `replayed()`: N/A, slice/T4R's `RemoveResult` has no such accessor. A replayed answer can't say "Refunded" twice because the words follow
   only a log this pass wrote (`RemovalEnds.handle`, `Undo.finish`, `Growths.completed` before `takeUpEmpty` says anything).
4. Architect's answers: taken (11-19, binding). revisionId is now on `RemovalEnd`, but no growth path reads it yet (Left).
5. The runs (`stub --only supplied-growth`, hall step 9): wait for the post-fix jar. The hall's FKC1 row still has `TODO(T4c)` in
   `tools/lib/t4-rows.mjs` (point it at `dev.stockpile.ledger` `custody[].onDisk`), and the held-group e2e row needs a T4 hold hook: both Left.

## Left
- **Architect ask:** `dev.rv.undo` should return `refund`, `owed` and `owedParts`, as STEWARD-SYNC's A3 line says. Then bar 7b reads the
  undo's own parts.
- **At the real pin:**
  - bump `architect_version` (and the Fabric range) to the release;
  - build the RC run jar (with the sidecar) from the post-fix head;
  - run `--only undo,revert,update,district,survival` plus the hall tool and the crop_farm smoke carry (bar 7b);
  - run the early GPT review.
- **Self-retry, not built:** rows 1, 5, 7 and 12 retrying by themselves on the blocker's REMOVAL_FINISHED. They wait on Architect's event
  mapping (a region's Busy, or a group event); today the player asks again, and rows 7 and 8 retry by reconcile or rescan.
- **Not built:** speaking during a group's or region's `removalWait` (silent until it stops); a growth's revision event (`revisionId`)
  saying its refund.
- **TXN-S:** `Stockpiles.addCrate` and MaterialRequests words beyond `RefusalWords`, and the e2e conservation sums with owed (OVF-S3).

## Fix round (speed rule 4) for batch 100's GPT review: WIP, stopped for the night (2026-11-23)
**Not finished.** Stopped on Noah's word mid-run. The final GPT pass has **not** run, and neither has the hall tool. Logs are in `logs/fix/`.

- **P1 (held revision undos waiting indefinitely): fixed** (6011b27b).
  - `Undo.asking` bounds every removal Steward awaits. Past `answerBoundMs` (10 min, the held cancel's 60 s x 10; dev op `undoBound`
    shortens it) the ask fails on the server thread with `SiteBusy.Unanswered`, which every caller reads as decided and held: its held
    note saved, the lock released, "under way" said once.
  - The future completes once, so Architect's late answer is dropped (logged only). The growth sweep's reconcile logs the removal once
    and now says `Undone: "<entry>" finished by itself`.
  - VillageSweep's direct region remove now goes through the bound.
  - A held growth take-up saves its note (`undo:<growth tag>`) before the release.
  - The fake's held revision undo stays pending, as 0.91.0's does.
  - Units 1007/1007, full `./gradlew build`.
  - Red-again (bound disabled): the growth held, crash-point, joined re-ask and region rows went red. Removing the growth note: the
    growth held and crash-point rows went red.
- **P2 FKC1: fixed** (14b7cfbd). Always checked; the saved ledger's custody from disk, or an all-onDisk dev view; missing evidence FAILs.
  Red-again: the FKC1 test.
- **P2 FKC0: fixed** (14b7cfbd).
  - `fkc0Abort` requires an answer, removed false with the hook's blockers, and the containers non-null and equal before and after.
  - The old read was always null: halls get their geometry from `hallCells`. The probe passes n 0.
  - Red-again: the FKC0 test. **Not run in game** (hall tool not run).
- **P2 words judge: fixed in the judge** (14b7cfbd). `heldWords(text, expect)` FAILs without the operation's own line, and the e2e
  judges from the relaunch offset. npm 334/334. Red-again: the words test.
- **Batch 100's `undo while waiting said` FAIL: a separate cause** (1ed32bfd). It was an e2e read race, not the P1 path: Architect
  answered in 1 s, and Steward logged `set_2: Refunded: ...`, but the judge read the log before the line landed. It now waits up to 30 s.
  Passed in this round's run.
- **In-game** `stub --clients 2 --ports 9130,9132 --stagger 120 --only undo,revert,update,supplied-growth,survival`: SIGTERMed partway,
  277 ok and 3 rows FAILed, all of them word checks:
  - **New P1 row, state:**
    - At the bound, not busy (state probe), held note saved, revision UNDOING, nothing logged.
    - After the halt, restart and lifted pause: UNDONE, one entry, and back = drawn once (judge ok).
  - **Its two word checks FAILed:** "said at the bound" and the post-restart words.
  - **`restart mid-undo T4 words` FAILed:** `/Undone: "..." finished by itself/` never found.
  - **Likely cause, not verified:** those lines don't reach chat. The undo command's lines go to its source (logged `<id>: ...`), and
    the sweep's go through `StewardVoice` (bubble only). heldWords counts only `[CHAT]` lines.
  - Restart mid-cancel words passed.

**Left:**
- Make the word checks match where those lines are actually said (the `<id>: ` server lines, or a chat send for the sweep's line), then
  rerun `--only supplied-growth` (failing flows only) and the rest of the run.
- Hall tool: `sort-crash --version 2` and the survival step (FKC0, FKC1).
- The final GPT pass (rule 4), then gitleaks.

### Resumed (2026-11-28): the Left items
- **The 3 red word checks.** The theory held: `/steward undo` answers through the dev bridge's captured command source (never chat), and
  the growth sweep's line is a `StewardVoice` bubble only (no chat, no log).
  - The undo command's consumer and the sweep's own line are now logged once as `[said <id>] <text>`. `saidLines`/`heldWords(text,
    expect, id)` read those lines and chat, never diagnostics.
  - `StewardVoice` itself doesn't log: a first try did, and that doubled "is built", which callers log already (the `restart while
    building` row caught it).
  - `stub --clients 2 --ports 9130,9132 --only supplied-growth`: **30/30**, the held-undo row and both restart word rows included.
- **Hall tool** (`_work/steward-t4r-pin-hall` at b6e13481):
  - `sort-crash --version 2`: 69 ok, 0 FAIL. FKC1 found custody on disk (164 in the saved ledger). FKC0: the hook's abort, containers as
    before (180 items), no custody.
  - `survival --version 2`: 26 ok.
- **Units:** Java 1007/1007, npm 335/335.
- **Final GPT pass** (`logs/gpt-fix.log`): **NOT SAFE**. Under rule 4 there are no more rounds; this goes to Noah via the parent.
  - **P1, late failures can strand a revision undo.** After the bound, Steward drops every late answer, `removed:false` included. If a
    later stage then refuses, Architect 0.91.0 saves `waiting` (Revisions ~1799-1812), which needs a re-ask or a restart. The growth
    sweep completes only UNDONE revisions, so the town can stay UNDOING after "Nothing more to do". The premise matches the 0.91.0 driver
    as read; there is no test yet. A likely fix: on a late `removed:false`, close the held note and say the stop (or have the sweep
    re-ask a held growth whose revision reads UNDOING with a wait).
  - **P2, FKC0 accepts missing container evidence.** `sortState` maps an unloaded holder to `{}`, so two empty snapshots pass. Require
    `unloaded` empty and the expected holders seen.
  - **P2, the restart log offset can hide words.** `relaunchAt` keeps the old `latest.log` length, so once the new log grows past it,
    `readSince` skips its start. The relaunch needs its own cursor: 0 on the new file, or detect the rollover.
  - FKC1 is resolved.

### Second round (Noah: "A: one more small round"): WIP, stopped on Noah's word, 2026-11-28
- **Fixed in code, with unit tests, not yet run in game:**
  - **P1, late stops** (a7764ecf). An answer after the bound now goes to the caller's late path, once, in the same session. A late
    `removed:false` is said in Steward's words, and the held note is closed (a STOPPED note, saved first) only while it is the newest.
  - **The sweep's re-ask.** The growth sweep re-asks a held take-up that reads UNDOING with a wait (`reaskDue`): keyed per growth, at
    most 3 a session, 60 s apart. It joins Architect's operation, so the refund and the completion each happen once. A crash point
    covers it (restart after the late stop: one removal, one refund, conservation).
  - **P2s** (e5c187e4). FKC0 needs every holder seen and none unloaded. The relaunch log reads from its own cursor
    (`logCursor`/`readFrom`, by inode).
- **Red-again:**
  - Late hook off: 2 rows red. Re-ask off: 2 red. Once-guard off: 1 red.
  - FKC0 seen-check off: 1 red. Cursor's inode check off: 1 red.
- **Units:** Java 1010/1010, npm 337/337.
- **Not done:**
  - the `--only supplied-growth` rerun (started, then stopped by the manager);
  - the hall's `sort-crash --version 2` (FKC0 changed);
  - the GPT pass on this round.
