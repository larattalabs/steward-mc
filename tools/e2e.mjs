#!/usr/bin/env node
// Steward's end-to-end check, driven through Architect's DevBridge like Architect's gate scripts. It launches its own client (tools/run-e2e-client.sh:
// ports 8590/8591, a flat creative world of its own, "Steward E2E <run tag>", no Claude), runs the steps, and prints one line per check: "ok <check>" or "FAIL <check>: why".
// Exit 0 = no FAIL and at least one ok. A summary goes to artifacts/e2e/summary.json.
//
//   node tools/e2e.mjs free     $0, no Claude: claim and steward, the save format, expand, the inbox screen, a placed building on the settlement screen and its panel,
//                               its update, revert and undo, proposals, a protected area and a district with its road (founded and undone), a build restored after
//                               a restart
//   node tools/e2e.mjs stub     the whole paid flow at $0 against Architect's helper in sim mode (v0.12.2, notional measured costs): describe through the card
//                               job, a 3-building build with a restart mid-build, a library asked for in talk and built in the reused bible, a district
//                               proposed in talk and founded, a building in it laying its street and link road, undo
//
// Never spends: the launcher refuses to start while the claude-login opt-in exists and strips credentials from the environment. Do not run it while a
// Steward dev client uses mod/run (they share the game dir); it refuses then.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { regionUntilBy, readSince, logCursor, readFrom } from './lib/region-wait.mjs';
import { graceBeforeQuit, readPending } from './lib/quit-grace.mjs';
import { rareFeedDue } from './lib/rare-feed.mjs';
import { orderUnits, simulateQueue, unitQueue, unitBoundS, laneSession, queueFailRows } from './lib/e2e-queue.mjs';
import { pickFlows, groupFlows, codeBlocks, closureOf, fixtureRefs, hashPaths, hashText, hashLib, skipDecision, applySkips, isStrict, mergeFlowSeconds, tierSkips, fastPick, fastNames, LANE_OVERHEAD_S, blocksWithLibs, touchedByFiles } from './lib/e2e-flows.mjs';
import { useRamTmp, ramSidecarData, RAM_TMP, reapSidecar, copyEvidence } from './lib/ram-tmp.mjs';
import { sweepStale, cleanupOwned, cleanupOwnedSettled, keptBounds } from './lib/tmp-owner.mjs';
import { t4Gate, afterDecision, heldWords, saidLines } from './lib/t4-rows.mjs';
import { checkCommand, saveBarrier } from './lib/save-barrier.mjs';
import { judgeSort } from './lib/hall-sort.mjs';
import { overflowGrew } from './lib/overflow.mjs';
import { drawsBetween, partsTotal, judgeQuote, lotsOff } from './lib/quote-draws.mjs';
import { creditsOf, creditedSome, savedLedger, refundOnce, waterLeft, artifactSnapshot, artifactChanges, hallCap, capAnswer } from './lib/sculpt-halts.mjs';
import { judgeUndoWorld, auditWords, crateBoxes, ALLOWED_CLASSES, rootProbes, addedBoxes } from './lib/undo-audit.mjs';
import { acquire as acquireSlot, release as releaseSlot, inheritedSlot, slotsOff, runLanes, waitLine } from './lib/slot-queue.mjs';
import { install as installShutdown, onStop, shuttingDownNow, stopPid, childExited, listenerPid, commandOf, pidRuns, waitFor } from './lib/shutdown.mjs';
import { processStart } from './lib/tmp-owner.mjs';
import { waitTmpFloor, checkFreeSpace, EXIT_LOW_DISK, keepReason, cleanupRun, mergeCleanups, laneRunDirs, addCleanup, claimRunDir, runItems, DELETE_LANE_DIRS, runTag, e2eWorld,
  worldAtStart, markWorld, filesToWrite, laneDirName, laneUse, claimAnswerFile } from './lib/disk.mjs';
// temp files on the RAM disk when it's there (its own clients and the build inherit TMPDIR)
useRamTmp();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCH = process.env.ARCHITECT_CHECKOUT ?? path.resolve(ROOT, '..', 'architect-mc');
// E2E_GAME_DIR / E2E_OUT / E2E_CLIENT: set by a --clients run for each client it starts (its own run dir, evidence dir and label); unset, mod/run as before
const GAME = path.resolve(process.env.E2E_GAME_DIR ?? path.join(ROOT, 'mod', 'run'));
process.env.ARCHITECT_GAME_DIR = GAME;
const PORT = Number(process.env.STEWARD_DEV_PORT ?? 8591);
const BASE = path.join(ROOT, 'artifacts', 'e2e');
const OUT = path.resolve(process.env.E2E_OUT ?? BASE);
const CLIENT = process.env.E2E_CLIENT ?? null;
const LOG = path.join(GAME, 'logs', 'latest.log');
const mode = process.argv[2] ?? 'free';
// --only a,b: run only the flows whose name or tags hold one of the words (and the flows they need), plus the sanity set (status, claim, expand, restart); an RC's run
// --keep-world: open the existing "Steward E2E" world instead of a fresh one (to look at a run's leftovers); by default every run starts fresh
const keepWorld = process.argv.includes('--keep-world');
// slice E2E-DISK-2 (mod/DEV.md "Disk"): this run's tag names everything it may delete: its world `Steward E2E <tag>` (new each run; the fixed name
// only with --keep-world or an explicit ARCHITECT_AUTOWORLD_NAME, then never deleted), a lead's lane dirs run-c<k>-<tag>, its stub entries and its
// owner markers. The name goes to the client in launch()'s env only: a lead's children each make their own.
const RUN_TAG = runTag();
const runOwner = { run: RUN_TAG, pid: process.pid };
const E2E_WORLD = e2eWorld({ saves: path.join(GAME, 'saves'), tag: RUN_TAG, keepWorld });
const WORLD = E2E_WORLD.path;
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt > 0 ? (process.argv[onlyAt + 1] ?? '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean) : null;
// slice EF (mod/DEV.md "Faster runs"): --clients N runs the flows on N clients at once (--ports a,b: client k's sidecar port, its DevBridge port is
// one above; --stagger s between their starts), --skip-unchanged skips a flow whose inputs are unchanged since its last PASS. --flows a,b is what a
// --clients run gives each client: exactly these flows, in this order.
const argOf = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] ?? '' : null; };
let clients = Number(argOf('--clients') ?? 1);
const portsArg = argOf('--ports');
// the queue spaces a run's clients (its settle, 120 s): no stagger of Steward's own unless asked for, or with E2E_SLOTS=off (60 s as before)
const stagger = Number(argOf('--stagger') ?? (slotsOff() ? 60 : 0));
const skipUnchanged = process.argv.includes('--skip-unchanged');
// (E2E-SPEED) the full tier: flows tagged `full` run only with --full, in the nightly, or named in --only (docs/SPEED-CUTS.md)
const fullTier = process.argv.includes('--full');
// (E2E-SPEED-2, Noah 11-22) --fast: the sanity set, one flow per risk area (FAST_FLOWS in tools/lib/e2e-flows.mjs) and the flows --only names (the
// batch's touched flows). Light-only batches only: a strict batch never uses it (AGENTS.md speed rules 9, 10); summary.json says `tier: 'fast'`
const fastTier = process.argv.includes('--fast');
// --fast's touched flows by file: changed since --touched-base <ref> (default: the merge base with main; 'none': by --only words alone)
const touchedBase = argOf('--touched-base');
const flowsArg = argOf('--flows');
const exact = flowsArg == null ? null : flowsArg.split(',').map((w) => w.trim()).filter(Boolean);
// (E2E-QUEUE) --queue is what a --clients lead gives each client: after the sanity set it asks the lead for units of flows over Node's IPC
// channel, one at a time, until none is left (tools/lib/e2e-queue.mjs); never typed by hand
const QUEUE = process.argv.includes('--queue');
const ports = portsArg ? portsArg.split(',').map(Number) : null;
const PLAN_ARG = process.argv.includes('--plan');
if (!['free', 'stub'].includes(mode) || (only && !only.length) || !(Number.isInteger(clients) && clients >= 1) || !(stagger >= 0)
  || (ports && (ports.length < clients || ports.some((p) => !(Number.isInteger(p) && p > 0)))) || (exact && (only || clients > 1 || fastTier))
  || (QUEUE && (exact || only || clients > 1 || fastTier || PLAN_ARG || typeof process.send !== 'function'))
  || (fastTier && (mode !== 'stub' || fullTier))) {
  console.error('usage: node tools/e2e.mjs free|stub [--only word,word] [--fast (stub; light-only batches)] [--full] [--keep-world] [--clients N [--ports p1,p2] [--stagger s]] [--skip-unchanged] [--plan]');
  process.exit(2);
}
// the slot rule (AGENTS.md "Capacity", slice SQ): every client takes one slot from Architect's machine-wide queue (tools/lib/slot-queue.mjs:
// 6 in-game runs, the load gate, FIFO, turbo exclusive), held across its relaunches and released when it is done for good. The queue is the
// gate: Steward keeps no count or start gap of its own. A --clients run whose further slots don't come within their wait falls back to one
// client and says so (runLanes); a slot that never comes is a wait (summary.json "slot", exit 3), not a FAIL.
// a --clients run with 2 or more leads: it starts the clients (each a child e2e.mjs), merges their summaries and starts no game itself
// --plan: print what would run where (the packing, the skips) and start nothing
const PLAN = process.argv.includes('--plan');
const LEAD = clients > 1 || PLAN;
// slice E2E-DISK (mod/DEV.md "Disk"): no run below E2E_MIN_FREE_GIB (default 150) free on this worktree's volume; exit 5. A --clients run's
// children don't check again (their lead did), and --plan starts nothing.
if (!PLAN && !CLIENT) {
  const g = checkFreeSpace(ROOT);
  for (const w of g.warnings) console.log(w);
  if (!g.ok) {
    console.error(g.message);
    // a summary that says so, never the last run's PASS left in place
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ mode, only, refused: { reason: 'disk', freeGiB: g.freeGiB, minGiB: g.minGiB, message: g.message }, at: new Date().toISOString(), failed: 0, flows: [], results: [] }, null, 2));
    process.exit(EXIT_LOW_DISK);
  }
  console.log(g.message);
}
const { DevClient } = await import(pathToFileURL(path.join(ARCH, 'tools', 'lib', 'devclient.mjs')).href);
const { Blueprint, PALETTES } = await import(pathToFileURL(path.join(ARCH, 'kit', 'lib', 'kit.mjs')).href);
const { writeBlueprint } = await import(pathToFileURL(path.join(ARCH, 'kit', 'lib', 'write.mjs')).href);
const { decodeArwd } = await import(pathToFileURL(path.join(ARCH, 'kit', 'lib', 'region', 'vworld.mjs')).href);

fs.mkdirSync(OUT, { recursive: true });
const results = [];
/** (E2E-QUIT-GRACE) evidence notes that never fail a flow (a removal still pending at a quit's bound): summary.json "warnings". */
const warnings = [];
/** The temp blueprint dirs this run made (mkdtemp), removed at its end whatever the outcome (slice E2E-DISK). */
const tempInputs = [];
const ok = (check, note = '') => { results.push({ check, ok: true, note, ...flowT() }); console.log(`ok ${check}${note ? ' (' + note + ')' : ''}`); };
const fail = (check, why) => { results.push({ check, ok: false, why, ...flowT() }); console.log(`FAIL ${check}: ${why}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the client

let client = null;
let dev = null;
/** The client JVM's pid (the listener on its DevBridge port), recorded at each connect: a signal stops it by this pid (tools/lib/shutdown.mjs). */
let clientJvm = null;
/** When this run last launched its client (epoch ms), or null: before a launch nothing is this run's to stop. */
let launchedAt = null;
const isClientJvm = (pid) => /KnotClient/.test(commandOf(pid) ?? '');
const cwdOf = (pid) => { try { return /^n(.+)$/m.exec(execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[1] ?? null; } catch { return null; } };
/**
 * (fix-check P1) Whether pid is the client JVM this run launched: a KnotClient whose working directory is this run's game dir (preflight refused
 * to start while another client ran there) and that started after this run's launch. A port or a class name alone is no ownership.
 */
function ownJvm(pid) {
  if (!launchedAt || !pid || pid === process.pid || !isClientJvm(pid)) return false;
  const cwd = cwdOf(pid), t = processStart(pid);
  return cwd != null && realPath(cwd) === realPath(GAME) && Number.isFinite(t) && t >= launchedAt - 2000;
}
/**
 * This run's client JVM, or null: the listener on its DevBridge port, else (still booting, no listener yet) this checkout's KnotClient on its game
 * dir; either only when ownJvm holds. Found by port or by this checkout's path, killed only by that pid.
 */
function jvmOnPort() {
  if (!launchedAt) return null;
  const pid = listenerPid(PORT);
  if (ownJvm(pid)) return pid;
  let pids = [];
  try { pids = execFileSync('pgrep', ['-f', `${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/mod/.*KnotClient`], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number); } catch {}
  return pids.find(ownJvm) ?? null;
}

/**
 * The client's options before it starts: no vanilla tutorial toasts ("Move with WASD", the recipe book) over the HUD shots, no first-launch
 * accessibility screen, and vsync off. Only these keys are set; the rest of options.txt is the game's (a missing file starts as just these, the game fills the rest).
 */
function quietOptions() {
  const file = path.join(GAME, 'options.txt');
  // vsync off: with it on, a window opened while the display sleeps blocks in SDL_GL_SwapWindow on its first frame (11-15: every client
  // started after the screen slept hung at the resource reload, before the DevBridge; Architect's gate clients already run without it)
  const want = { tutorialStep: 'none', onboardAccessibility: 'false', joinedFirstServer: 'true', skipMultiplayerWarning: 'true', enableVsync: 'false' };
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.length) : [];
  for (const [k, v] of Object.entries(want)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}:`));
    if (i >= 0) lines[i] = `${k}:${v}`;
    else lines.push(`${k}:${v}`);
  }
  fs.mkdirSync(GAME, { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

function launch() {
  // a signal's shutdown has begun: no new client (a restart flow would start one outside the queue)
  if (shuttingDownNow()) throw new Error('shutting down: no new client');
  clientJvm = null;
  launchedAt = Date.now();
  if (firstLaunch.at == null) {
    let absent = false;
    try { fs.lstatSync(WORLD); } catch (e) { absent = e?.code === 'ENOENT'; }
    let logAt = 0;
    try { logAt = fs.statSync(path.join(OUT, 'client.log')).size; } catch { /* none yet */ }
    Object.assign(firstLaunch, { at: launchedAt, absent, logAt });
  }
  quietOptions();
  const log = fs.openSync(path.join(OUT, 'client.log'), 'a');
  client = spawn(path.join(ROOT, 'tools', 'run-e2e-client.sh'), [], { stdio: ['ignore', log, log], env: { ...process.env, ARCHITECT_AUTOWORLD_NAME: E2E_WORLD.name, E2E_STUB: mode === 'stub' ? '1' : '0', E2E_NODE_DIR: path.dirname(process.execPath) } });
}

let worldMarked = false;
/**
 * (fix round, GPT P1 #2) The facts of this driver's first launch, for markWorld: when, whether its world was absent just then (lstat), and where
 * its client log stood, so the marker is written only for a world this run's own client created.
 */
const firstLaunch = { at: null, absent: false, logAt: 0 };
/** This driver's client log from byte `from` on (its own launches append to it). */
function clientLogSince(from) {
  try { return fs.readFileSync(path.join(OUT, 'client.log')).subarray(from).toString('utf8'); } catch { return ''; }
}
async function connect() {
  dev = await DevClient.connect({ port: PORT, timeoutMs: 400_000 });
  clientJvm = jvmOnPort();
  // a --clients lead reads this line: a child it had to SIGKILL leaves these pids to it
  console.log(`e2e-client: jvm ${clientJvm ?? '-'} launcher ${client?.pid ?? '-'}`);
  await dev.waitInWorld({ timeoutMs: 400_000 });
  // (E2E-DISK-2) the first time in: the client made this run's world, so it gets this run's owner marker (read again just before its delete)
  if (!worldMarked) {
    worldMarked = true;
    const why = markWorld(E2E_WORLD, runOwner, { launchedAt: firstLaunch.at, absentAtLaunch: firstLaunch.absent, clientLog: clientLogSince(firstLaunch.logAt) });
    if (why) fail('world owner', `${why}: the world is not this run's to delete`);
  }
  await worldRules();
  // a new client writes a new log: the herder reads it from its start
  herdAt = 0;
  startHerder();
}

/**
 * Occupied lots never stall a run (Noah, 2026-11-04): a building waits with no time limit for an animal or a player in its box, so one watcher for the
 * whole run reads the steward's "... is in its lot. Move it out" and "someone is standing on its lot" and clears the animals (and their drops) or moves
 * the dev player just past that town's claim, where the ground stays loaded. Every flow, every restart (the game's log starts afresh: read from its
 * start again). Architect's harnesses keep the same rule (slice OC).
 */
let herdAt = 0, herding = false, herder = null;
function startHerder() {
  if (herder) return;
  herder = setInterval(() => {
    if (herding || !dev) return;
    herding = true;
    herd().catch(() => {}).finally(() => { herding = false; });
  }, 2000);
  herder.unref();
}

async function herd() {
  const all = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  if (all.length < herdAt) herdAt = 0;
  const text = all.slice(herdAt);
  herdAt = all.length;
  // the steward's words, Architect's own wait (a box held by an animal the steward hasn't named) and a stopped removal
  if (/is in its lot\. Move it out|waits \(OCCUPIED\): Not placed: in the box|Removal stopped of [^\n]*Move these out/.test(text)) await clearAnimals();
  const standing = [...text.matchAll(/\[([^\]\n]+)\] The [^\n]*? waits: someone is standing on its lot/g)].map((m) => m[1]);
  if (!standing.length && !/someone is standing on its lot/.test(text)) return;
  const all_ = settlements();
  const named = standing.map((n) => all_.find((x) => (x.card?.name ?? x.name) === n)).filter(Boolean);
  for (const st of named.length ? named : all_.slice(-1)) {
    const c = st.claim;
    if (c) await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ + c.radius + 12}`);
  }
}

/**
 * (E2E-QUIT-GRACE) Before a dev.quit: the removals pending in this client's session (regions REMOVING, and site groups whose "Removing group" line in
 * the game log, which a new client starts afresh, has no end line yet) are waited for, at most QUIT_GRACE_MS (60 s), so a quit after an undo never
 * cuts Architect's removal short (batch 094: rg6's group g5, 3 s in). At the bound a warning goes into summary.json and the client quits anyway.
 */
async function quitGrace() {
  const d = dev;
  // a region list that fails or is refused leaves the log's open groups to decide; only a client that has exited reads as nothing to wait for
  const read = () => readPending({ listRegions: () => d.request('dev.region.list', {}, { timeoutMs: 10_000 }), logText: () => readSince(LOG, 0),
    clientGone: () => dev !== d || (client != null && client.exitCode !== null) });
  const g = await graceBeforeQuit(read);
  console.log(g.line);
  if (g.outcome === 'timeout') warnings.push({ kind: 'quit-grace', flow: flowNow, pending: g.pending, waitedS: Math.round(g.waitedMs / 1000), message: g.line });
}

/** The client's dev.quit (it saves on stop). `cut`: the flow quits mid-removal on purpose (a resume after the restart is what it checks): no grace. */
async function quit({ cut = false } = {}) {
  if (!dev) return;
  if (!cut) await quitGrace();
  const r = await dev.request('dev.quit');
  if (r.ok) await dev.waitClosed(120_000);
  dev = null;
  await sleep(4000);
}

/** The stop bound of one driver's client (the quit, then its JVM, then its launcher); a --clients lead waits longer for its child drivers. */
const CLIENT_STOP_MS = { quit: 25_000, jvm: 15_000, launcher: 10_000 };
const LANE_STOP_MS = 90_000;

/**
 * (batch-074 review) A signal's stop step for this driver's client: a bounded dev.quit, then the client JVM by its pid (TERM, then KILL), then the
 * launcher (the gradlew process this run spawned). Only then do the slot and the sidecar data go (the coordinator's later phases).
 */
async function stopClient() {
  const launcher = client;
  // nothing launched yet (waiting for a slot, the preflight): nothing of this run's to stop, whatever listens on its ports
  if (!launcher) return;
  const sidecar = listenerPid(Number(process.env.STEWARD_PORT ?? 8590));
  const jvm = (clientJvm && ownJvm(clientJvm) ? clientJvm : null) ?? jvmOnPort();
  if (dev) {
    const d = dev;
    await Promise.race([(async () => { const r = await d.request('dev.quit'); if (r?.ok) await d.waitClosed(CLIENT_STOP_MS.quit); })().catch(() => {}), sleep(CLIENT_STOP_MS.quit)]);
  }
  const log = (m) => console.error(m);
  if (jvm) console.error(`shutdown: client jvm ${jvm}: ${await stopPid(jvm, { graceMs: CLIENT_STOP_MS.jvm, same: () => isClientJvm(jvm), log })}`);
  console.error(`shutdown: launcher ${launcher.pid}: ${await stopPid(launcher.pid, { graceMs: CLIENT_STOP_MS.launcher, exited: childExited(launcher), log })}`);
  // a JVM still booting when the signal came (no DevBridge yet): found now on this run's game dir, stopped by its pid
  const late = jvm ? null : jvmOnPort();
  if (late) console.error(`shutdown: client jvm ${late} (booting): ${await stopPid(late, { graceMs: CLIENT_STOP_MS.jvm, same: () => ownJvm(late), log })}`);
  // Architect's helper watches its parent JVM and quits after it: its port free before the sidecar data goes (bounded; never killed here)
  if (sidecar && (jvm || late)) await waitFor(() => !pidRuns(sidecar), 10_000, 250);
}

const logSize = () => (fs.existsSync(LOG) ? fs.statSync(LOG).size : 0);
// (E2E-SPEED) the game log after byte `from`, whole when it rolled over since (tools/lib/region-wait.mjs readSince)
const logSince = (from) => readSince(LOG, from);

/** Closes whatever screen is open (a focused text box takes the first Escape). */
async function closeScreens() {
  for (let i = 0; i < 3; i++) {
    const st = await dev.request('dev.state');
    if (!st.screen) return;
    await dev.request('dev.key', { key: 'escape' });
    await sleep(200);
  }
}

/**
 * (E2E-FIRE) No weather and no fire in the e2e world, as the module tools have it. The flat world cycled its weather, and a thunderstorm's lightning
 * set one cell of fire on the grass (y 65) beside a build: the undo cell diffs saw it appear or burn out as a class-none cell (batches 081 and 083,
 * passed on rerun). The world is Peaceful, which stops only the strike's first spawnFire(4); each re-flash's spawnFire(0) lights the struck cell
 * whatever the difficulty, hence one cell. In 26.3 LightningBolt.spawnFire, lava's ignition and FireBlock's spread all ask ServerLevel.canSpreadFireAround, which reads
 * fire_spread_radius_around_player (default 128; -1 everywhere; 0 none near a player); advance_weather false keeps the storm (and a struck
 * lightning rod's change) away. Gamerules are saved with the world; set on every connect, so a restart's reopened world keeps them. An unknown rule
 * throws (checkCommand), so a renamed rule fails loudly.
 */
async function worldRules() {
  for (const r of ['fire_spread_radius_around_player 0', 'advance_weather false']) await cmd(`/gamerule ${r}`);
  await cmd('/weather clear');
  // the game's own answer, so the log shows what it accepted
  const said = [];
  for (const r of ['fire_spread_radius_around_player', 'advance_weather']) said.push(await cmd(`/gamerule ${r}`));
  console.log(`world rules: ${said.join(' | ')}; weather clear`);
}

async function cmd(c, { allowFail = false } = {}) {
  // an animal in what an undo takes up stops the removal (Architect asks for force), so every undo starts with the land cleared
  if (/^\/steward undo\b/.test(c)) await clearAnimals();
  // (SAVEB) the bridge's ok only says the call did not throw: an unknown or unparsable command throws here (allowFail for one expected to)
  const r = checkCommand(await dev.request('dev.command', { cmd: c }), { cmd: c, allowFail });
  return (r.messages ?? []).join(' | ');
}

/** Waits until the log, from {@code from}, matches {@code re}; returns the match or null. */
async function waitLog(from, re, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const m = logSince(from).match(re);
    if (m) return m;
    await sleep(1000);
  }
  return null;
}

const settlements = () => {
  const f = path.join(WORLD, 'steward-settlements.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).settlements : [];
};

/**
 * (S-7c-4) What the player sees of settlement {@code id} that names its hidden room: the steward's chat since {@code from} (its "[Name] ..." lines, which its
 * speech bubble repeats), the history (each entry's text and its sites' names), the inbox (open, declined and accepted ideas), and the card's plan lines
 * (the kept summary and the waiting parts shown). Logger lines are not the player's and are not read. Returns the lines that leak.
 */
const SECRET_WORDS = /\b(hidden|secret\w*|cellar\w*|concealed)\b/i;
function secretLeaks(id, from) {
  const st = settlements().find((x) => x.id === id);
  const name = st?.name ?? id;
  const out = [];
  const seen = (where, t) => { if (t && SECRET_WORDS.test(String(t))) out.push(`${where}: ${String(t).slice(0, 160)}`); };
  for (const l of logSince(from).split('\n')) {
    const m = /\[CHAT\] (.*)$/.exec(l);
    if (m && m[1].startsWith(`[${name}]`)) seen('chat', m[1]);
  }
  for (const e of st?.log ?? []) {
    seen('history', e.text);
    for (const c of e.changes ?? e.sites ?? []) seen('history site', c.lot);
  }
  const ps = st?.proposals ?? {};
  for (const p of ps.open ?? []) { seen('inbox', p.title); seen('inbox', p.why); seen('inbox', p.key); }
  for (const k of [...(ps.declined ?? []), ...(ps.accepted ?? [])]) seen('inbox', k);
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const kept = plans[id];
  seen('card', kept?.summary);
  for (const c of kept?.crossings ?? []) seen('card', c);
  // the waiting parts the card shows (a secret one is kept pending unsaid: its words are empty)
  for (const w of kept?.pending ?? []) if (w.words) seen('card', w.words);
  return out;
}

// ------------------------------------------------------------------ a building of our own (kit-built, no Claude)

// a new entry each run: the world keeps earlier runs' settlements, and their copies of one shared entry were offered the update first (set_28's, not
// loaded, on the WE-WS RC); an earlier run's entry never gets a new version, so the inbox's only update is this run's
const STUB = `e2e_stub_${RUN_TAG}`;
/** The ui-actions flow's own entry, so its versions don't depend on what the place flow installed. */
const STUB_UI = `${STUB}_ui`;

function stubBlueprint(extraLantern, id = STUB) {
  const p = PALETTES.rustic;
  const bp = new Blueprint({ id, type: 'custom', size: [9, 6, 9], origin: [0, 0, 0], palette: p, interior: [1, 1, 1, 7, 4, 4] });
  bp.room([0, 0, 0, 8, 5, 5]);
  bp.door(4, 1, 5, 'south');
  bp.lantern(2, 1, 2);
  if (extraLantern) bp.lantern(6, 1, 2);
  // a third version (the ui-actions flow reverts from v3 to v1, past the one before)
  if (extraLantern === 2) bp.lantern(4, 1, 3);
  bp.floor(3, 6, 5, 8, 0, p.path);
  bp.spot('entrance', 4, 6, 180);
  bp.name = 'E2E stub';
  return bp;
}

/**
 * A fresh entry every run (only this script uses it): the update check installs a version that must differ from the one placed. The fixed
 * `e2e_stub` is written too, for the dev commands that realise it (PlanChecks.realise, VSpike). (E2E-DISK-2) Nothing is removed: this run's own
 * entries are new dirs (mkdir without -p: named for this run), and the fixed one is written only where its bytes differ, each file through a temp
 * file and a rename, so another run on the same game dir never sees it gone.
 */
function ensureStubEntry() {
  const lib = path.join(GAME, 'architect', 'library');
  fs.mkdirSync(lib, { recursive: true });
  for (const id of [STUB, STUB_UI]) {
    const dir = path.join(lib, id);
    fs.mkdirSync(dir);
    writeBlueprint(stubBlueprint(false, id), dir);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-e2e-stub-'));
  try {
    writeBlueprint(stubBlueprint(false, 'e2e_stub'), tmp);
    const files = Object.fromEntries(fs.readdirSync(tmp).map((n) => [n, fs.readFileSync(path.join(tmp, n))]));
    const dir = path.join(lib, 'e2e_stub');
    const stale = filesToWrite(dir, files);
    if (stale.length) fs.mkdirSync(dir, { recursive: true });
    for (const n of stale) {
      const t = path.join(dir, `.${n}.${RUN_TAG}.tmp`);
      fs.writeFileSync(t, files[n], { flag: 'wx' });
      fs.renameSync(t, path.join(dir, n));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ a fresh world

/**
 * Every run starts from a fresh world (2026-11-12): the world used to be kept, and the main checkout's had grown to 559 settlements and 9.4 GB, so
 * `/steward status` got empty replies and every run started slower. (E2E-DISK-2) Each run's world is its own, `Steward E2E <tag>`, made by its
 * client: nothing is moved or deleted here (this ran before the slot wait, when another driver on the same game dir may be using its world). The
 * earlier e2e worlds under saves (the old fixed `Steward E2E` and its `(last)`, other runs' kept worlds) are named and left as they are.
 */
function freshWorld() {
  const saves = path.join(GAME, 'saves');
  if (path.dirname(WORLD) !== saves || !path.basename(WORLD).trim()) throw new Error(`the e2e world ${WORLD} is not a world under ${saves}`);
  if (E2E_WORLD.refuse) throw new Error(E2E_WORLD.refuse);
  const at = worldAtStart(E2E_WORLD);
  if (at.earlier.length) console.log(`disk: ${at.earlier.length} earlier e2e world(s) under ${path.relative(ROOT, saves)} left as they are (not this run's): ${at.earlier.map((n) => `"${n}"`).join(', ')}`);
  if (!at.ok) throw new Error(at.why);
  if (E2E_WORLD.protect) return ok('fresh world', `${E2E_WORLD.protect === 'keep-world' ? '--keep-world' : 'ARCHITECT_AUTOWORLD_NAME'}: "${E2E_WORLD.name}" opened as it is (${fs.existsSync(WORLD) ? 'exists' : 'new'}), never deleted`);
  ok('fresh world', `"${E2E_WORLD.name}", this run's own (new)`);
}

const settlementsIn = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'steward-settlements.json'), 'utf8')).settlements?.length ?? 0;
  } catch {
    return 0;
  }
};

/**
 * A loaded machine first (2026-11-12): three Architect gate runs, Gradle tests and this e2e together took the load to 75-85, and checks timed out. The
 * client starts once the 1-minute load average is at most E2E_LOAD_MAX (default 72; Noah, 2026-11-13: "high at least 72 cap"), waiting at most E2E_LOAD_WAIT_MIN minutes
 * (default 15; then it starts anyway and says so). E2E_LOAD_MAX=0 turns the wait off.
 */
async function waitForLoad() {
  const max = Number(process.env.E2E_LOAD_MAX ?? 72);
  const waitMin = Number(process.env.E2E_LOAD_WAIT_MIN ?? 15);
  const load = () => Math.round(os.loadavg()[0] * 10) / 10;
  if (!(max > 0) || load() <= max) return;
  const t0 = Date.now();
  console.log(`waiting for the 1-min load ${load()} to drop to ${max} (at most ${waitMin} min)`);
  while (load() > max && Date.now() - t0 < waitMin * 60_000) await sleep(15_000);
  const mins = ((Date.now() - t0) / 60_000).toFixed(1);
  console.log(load() > max ? `load ${load()} still above ${max} after ${mins} min: starting anyway` : `load ${load()} after ${mins} min: starting`);
}

/** This run's slot (slice SQ): the owner's (a --clients lead's or the nightly's, E2E_SLOT_TICKET) or its own; null before it is taken. */
let slot = null;
/** A slot that didn't come within its wait (slot-queue waitRecord): the run didn't start. */
let slotWait = null;
async function takeSlot() {
  const inh = inheritedSlot();
  if (inh) {
    slot = inh;
    console.log(`slot: ${CLIENT ?? 'this run'} runs on its owner's slot ${inh.slot ?? '?'} (${inh.ticket})`);
    return;
  }
  slot = await acquireSlot(`e2e ${mode}${only ? ` --only ${only.join(',')}` : ''}`, { root: ROOT });
  // E2E_SLOTS=off: nothing gates the start but Steward's own load wait
  if (slot.off) await waitForLoad();
}

// ------------------------------------------------------------------ steps

const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** This run's sidecar data ({mode, dir}, ramSidecarData), set in preflight. */
let sidecarDir = null;

/**
 * (E2E-SPEED-2) The RAM disk's floor before this client's first launch (not its relaunches: its data is already there), only when its sidecar data
 * is on the RAM disk: waits, bounded, then a FAIL naming the free space and the floor (tools/lib/disk.mjs waitTmpFloor).
 */
async function ramFloor() {
  if (sidecarDir?.mode !== 'ram') return;
  const r = await waitTmpFloor(sidecarDir.dir, { log: (m) => console.log(m) });
  if (!r.ok) throw Object.assign(new Error(r.message), { check: 'ram floor' });
  console.log(r.message);
}

async function preflight() {
  if (fs.existsSync(path.join(GAME, 'architect', 'sidecar-data', 'secrets.json'))) throw new Error('the claude-login opt-in exists (mod/run/architect/sidecar-data/secrets.json): remove it');
  // this checkout's clients only (a worktree's path is not steward-mc/...), and of those only one on this run dir (a --clients run's other clients
  // have their own, slice EF): its working directory is its game dir
  let pids = [];
  try { pids = execFileSync('pgrep', ['-f', `${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/mod/.*KnotClient`], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch {}
  for (const pid of pids) {
    let cwd = null;
    try { cwd = /^n(.+)$/m.exec(execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }))?.[1] ?? null; } catch {}
    if (cwd == null || realPath(cwd) === realPath(GAME)) throw new Error(`a Steward client already runs on ${GAME}; quit it first`);
  }
  // the sidecar's data on the RAM disk when it's there (the 11-14 machine audit: ~3 GB written per worktree per 30 min); the world, logs and shots stay on disk
  // slice TMPSWEEP (mod/DEV.md "Temp dirs"): earlier runs' sidecar dirs whose owner is gone (a hard kill) go first; this run's own is owner-marked
  // and removed when this process ends, not when its client relaunches
  // (E2E-DISK-4) kept dirs (STEWARD_KEEP_TMP=1) whose owner is gone are bounded by age and a total cap; empty fallback dirs go too
  const { warning: keptWarning, ...kept } = keptBounds();
  if (keptWarning) console.log(`tmp-sweep: ${keptWarning}`);
  const swept = sweepStale({ root: path.join(RAM_TMP, 'steward'), ...kept });
  for (const s of swept.swept) console.log(`tmp-sweep: removed ${s.name}: ${s.why}${s.bytes ? `, ${(s.bytes / 1024 ** 3).toFixed(2)} GiB` : ''}`);
  if (swept.failed.length) console.log(`tmp-sweep: ${swept.failed.length} failed (${swept.failed.join(', ')})`);
  if (swept.overCap) console.log(`tmp-sweep: kept dirs still total ${(swept.keptBytes / 1024 ** 3).toFixed(2)} GiB, past the ${(kept.keptCapBytes / 1024 ** 3).toFixed(2)} GiB cap: the rest belong to live runs`);
  const sd = ramSidecarData(GAME, process.env, undefined, { fresh: true, own: true });
  sidecarDir = sd;
  ok('preflight', `no credentials, no other client; sidecar data on ${sd.mode === 'ram' ? `the RAM disk (${sd.dir})` : 'disk'}${sd.moved ? `, the old one kept at ${sd.moved}` : ''}${sd.owned ? ', removed at the end' : ''}`);
}

/**
 * A stockpile ledger with copper's weathered refunds under the item that was billed: a copper block weathers where it stands (the 11-12 nightly's
 * lightning rod came back as exposed_lightning_rod after 106 min), and Architect refunds the block as it stands. Waxed copper doesn't weather.
 */
function unweathered(sp) {
  const base = (k) => {
    const m = /^minecraft:(?:exposed|weathered|oxidized)_(.+)$/.exec(k);
    return m ? `minecraft:${m[1] === 'copper' ? 'copper_block' : m[1]}` : k;
  };
  for (const key of ['returned', 'refundOverflow']) {
    if (!sp?.[key]) continue;
    const out = {};
    for (const [k, v] of Object.entries(sp[key])) out[base(k)] = (out[base(k)] ?? 0) + v;
    sp[key] = out;
  }
  return sp;
}

let spikesCleared = false;

async function claimAndSteward() {
  // with --keep-world the world is kept between runs: a region a dev spike realised would put its lots in this run's inbox
  if (keepWorld && !spikesCleared) {
    spikesCleared = true;
    const said = await cmd('/steward dev v_spike all remove');
    if (!/removing 0 /.test(said)) await sleep(5000);
  }
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 0 0 1 false @p`);
  // the far chunks load after the teleport: claim (and look for the steward) once they are in
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const m = await cmd('/steward claim');
  const after = settlements();
  if (after.length !== n + 1) return fail('claim', `no new settlement (${m})`), null;
  const s = after[after.length - 1];
  ok('claim', `${s.id}, ${2 * s.claim.radius + 1} across`);
  // the settlements file is written in the current format (a v1 world migrates when loaded; its v1 file is kept as a backup)
  const file = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-settlements.json'), 'utf8'));
  const backups = fs.readdirSync(WORLD).filter((f) => /^steward-settlements\.json\.v\d+\.bak$/.test(f)).map((f) => f.match(/v\d+/)[0]);
  // format 4 (2026-10-24): districts with kinds and land; every square district a standing square
  const squares = file.settlements.flatMap((x) => x.lands?.districts ?? []).every((d) => d.kind && d.state);
  // format 7 since phase 5 M3 (a proposal may offer a module)
  if (file.format === 7 && squares && file.settlements.every((x) => (x.log ?? []).every((e) => e.op))) ok('save format', `7, every entry an operation, every district with its kind${backups.length ? ', backups kept: ' + backups.join(' ') : ''}`);
  else fail('save format', `format ${file.format}`);
  let name = '';
  for (let i = 0; i < 10 && !/Steward/.test(name); i++) {
    if (i > 0) await sleep(1000);
    name = await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${s.id},limit=1] CustomName`);
  }
  // a look at it, from three blocks in front
  const pos = (await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${s.id},limit=1] Pos`)).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
  let shot = '';
  if (pos) {
    const [x, y, z] = pos.slice(1).map(Number);
    // the describe screen the claim opened closes first (the first Escape leaves its text box, the second closes it)
    await dev.request('dev.key', { key: 'escape' });
    await sleep(200);
    await dev.request('dev.key', { key: 'escape' });
    await cmd(`/tp @p ${(x + 2).toFixed(1)} ${y.toFixed(1)} ${(z + 4).toFixed(1)} facing ${x.toFixed(1)} ${(y + 1.8).toFixed(1)} ${z.toFixed(1)}`);
    // a line in its speech bubble, for the picture
    await cmd(`/steward dev say ${s.id} Welcome! Tell me what this place should be, and I will draw it up.`);
    await sleep(1500);
    shot = (await dev.request('dev.screenshot', { name: 'e2e-steward', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  }
  if (/Steward/.test(name)) ok('steward', `named, tagged${shot ? ', ' + shot : ''}`);
  else fail('steward', name || 'no steward_mc:steward');
  return s.id;
}

/** The Founding Stone can be crafted in survival (the release track): the game knows its recipe. */
async function stoneRecipe() {
  // taken first: the world keeps what the player learned in an earlier run
  await cmd('/recipe take @p steward_mc:founding_stone');
  const r = await cmd('/recipe give @p steward_mc:founding_stone');
  if (/Unlocked 1 recipe|Unlocked|1 recipe/i.test(r)) ok('stone recipe', r);
  else fail('stone recipe', r || 'no answer');
}

async function expand(id) {
  const a = await cmd(`/steward expand ${id}`);
  const b = await cmd(`/steward expand ${id}`);
  const r = settlements().find((s) => s.id === id)?.claim.radius;
  if (r === 128) ok('expand', '129 -> 193 -> 257');
  else fail('expand', `radius ${r} (${a} | ${b})`);
}

async function inboxScreen() {
  await cmd('/steward ui sample e2e');
  await sleep(1500);
  const st = await dev.request('dev.state');
  const screen = JSON.stringify(st.screen ?? st);
  if (/InboxScreen/.test(screen)) ok('inbox screen');
  else fail('inbox screen', screen.slice(0, 120));
  // the sample's rows (a build held by the usage limit, an ended build, the grouped waiting parts), then the toasts once no screen is open
  const inboxShot = (await dev.request('dev.screenshot', { name: 'e2e-inbox', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  // the arrows walk the list as drawn: Stilt Swamp, Lantern Shore, Copper Ford's waiting parts, Reed Hollow (held by the usage limit), Copper Ford built
  await dev.request('dev.key', { key: 'key.keyboard.down' });
  await dev.request('dev.key', { key: 'key.keyboard.down' });
  await sleep(300);
  const partsShot = (await dev.request('dev.screenshot', { name: 'e2e-inbox-parts', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'key.keyboard.down' });
  await sleep(300);
  const limitShot = (await dev.request('dev.screenshot', { name: 'e2e-inbox-limit', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'escape' });
  await sleep(1200);
  // toasts are HUD, which a screenshot hides unless asked
  const toastShot = (await dev.request('dev.screenshot', { name: 'e2e-toasts', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  ok('inbox and toast pictures', `${inboxShot} ${partsShot} ${limitShot} ${toastShot}`);
}

/**
 * S-J4, the shared HUD: Steward's inbox reaches lab-ui's Jobs & spend panel (K) as steward_mc rows, the needs-you line is lab-ui's one pill in the
 * top-left zone (no Steward HUD element of its own), and Steward's toasts go into lab-ui's one stack. In stub mode an Architect massing waits as well
 * (the sim helper, $0), so the pictures show both mods waiting on the player: one pill, one toast column, K with both mods' rows.
 */
async function sharedHud() {
  // LUI, lab-ui 0.5.0's idle pill: with only Steward's ideas left (offers, nothing waiting) the top-left shows a quiet "N ideas for you", no pulse;
  // the picture before it is the same HUD without Steward's rows (what the player saw of ideas before)
  await closeScreens();
  await cmd('/steward ui sample-empty e2e');
  await sleep(1500);
  const noIdeasShot = (await dev.request('dev.screenshot', { name: 'e2e-idle-pill-off', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  await cmd('/steward ui sample-ideas e2e');
  await sleep(1500);
  const idle = await dev.request('dev.j3.state');
  const ideaRows = (idle.rows ?? []).filter((r) => r.mod === 'steward_mc');
  const idlePill = ((await dev.request('dev.hud.zones')).zones?.top_left?.slots ?? []).filter((s) => s.id === 'lab_ui:jobs_pill');
  if (ideaRows.length === 2 && idle.needsYou === 0 && !idle.pill && idlePill.length === 1) ok('shared hud: ideas only, the idle pill', `${ideaRows.map((r) => `${r.title} (${r.state})`).join(', ')}; ${JSON.stringify(idlePill[0])}`);
  else fail('shared hud: ideas only, the idle pill', `rows ${JSON.stringify(ideaRows).slice(0, 160)}; needsYou ${idle.needsYou}, pill ${idle.pill}, slots ${idlePill.length}`);
  const idleShot = (await dev.request('dev.screenshot', { name: 'e2e-idle-pill', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.j3.open', {});
  await sleep(800);
  const ideasPanelShot = (await dev.request('dev.screenshot', { name: 'e2e-jobs-panel-ideas', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  ok('idle pill pictures', `${noIdeasShot} ${idleShot} ${ideasPanelShot}`);
  await closeScreens();
  let archRow = null;
  if (mode === 'stub') {
    await dev.request('dev.ui.open', { tab: 'design' });
    await dev.request('dev.design.fill', { reset: true, buildingType: 'cabin', style: 'medieval', size: 'L', name: 'E2E Massed cabin', massingFirst: true });
    const s = await dev.request('dev.design.submit', {}, { timeoutMs: 30_000 });
    if (!s.sent?.designId || s.sent.error) fail('shared hud: an Architect massing', JSON.stringify(s.sent ?? s).slice(0, 160));
    await closeScreens();
    for (let end = Date.now() + 180_000; Date.now() < end && !archRow; await sleep(2000)) {
      archRow = ((await dev.request('dev.j3.state')).rows ?? []).find((r) => r.mod === 'architect_mc' && r.state === 'needs_you') ?? null;
    }
    if (archRow) ok('shared hud: an Architect massing waits', archRow.id);
    else fail('shared hud: an Architect massing waits', 'no architect_mc row needs you after 180 s');
  }
  // Steward's sample inbox (two builds waiting, one held by the usage limit, one ended, waiting parts) under ids of its own, so its toasts come again
  await cmd('/steward ui sample hud');
  await sleep(1500);
  await closeScreens();
  // need-you, so it shows on top of the stack (need-you first, newest on top) beside Steward's, not queued under "+N more"
  await dev.request('dev.ui03.toast', { level: 'need', title: 'Architect: E2E Massed cabin needs you', body: 'pushed by the e2e into the same stack as Steward\'s', subject: 'Architect: E2E Massed cabin' });
  await sleep(1200);
  const jobs = await dev.request('dev.j3.state');
  const mine = (jobs.rows ?? []).filter((r) => r.mod === 'steward_mc');
  const waiting = mine.filter((r) => r.state === 'needs_you' || r.state === 'paused_budget');
  if (mine.length && waiting.length && mine.every((r) => r.id.startsWith('steward_mc:settlement/'))) ok('shared hud: Steward rows on the Jobs panel', `${mine.length} rows, ${waiting.length} waiting; pill "${jobs.pill}"`);
  else fail('shared hud: Steward rows on the Jobs panel', JSON.stringify(jobs.rows ?? jobs).slice(0, 200));
  const wantWaiting = waiting.length + (archRow ? 1 : 0);
  if (jobs.needsYou >= wantWaiting && /need/.test(jobs.pill ?? '')) ok('shared hud: one pill counts both mods', `${jobs.needsYou} waiting: ${jobs.pill}`);
  else fail('shared hud: one pill counts both mods', `needsYou ${jobs.needsYou}, want >= ${wantWaiting}; pill ${jobs.pill}`);
  const z = await dev.request('dev.hud.zones');
  const regs = z.registered ?? [];
  const pills = (z.zones?.top_left?.slots ?? []).filter((s) => s.id === 'lab_ui:jobs_pill');
  const ownHud = regs.filter((r) => r.startsWith('steward_mc:'));
  if (pills.length === 1 && !ownHud.length) ok('shared hud: one pill, no Steward HUD of its own', JSON.stringify(pills[0]));
  else fail('shared hud: one pill, no Steward HUD of its own', `pills ${pills.length}, steward elements ${ownHud.join(' ')}`);
  const toasts = await dev.request('dev.ui2b.toasts');
  const shownToasts = toasts.shown ?? [];
  const stewardToast = shownToasts.find((t) => (t.ref ?? '').startsWith('steward_mc:settlement/'));
  // one stack: Steward's toasts show beside Architect's, or wait in the same stack under "+N more" (in stub mode Architect's massing bar is an avoided
  // rect, so the column ends above it and holds one toast)
  const sameStack = stewardToast || (toasts.queued ?? 0) > shownToasts.length;
  if (sameStack && shownToasts.some((t) => /^Architect/.test(t.title))) ok('shared hud: both mods\' toasts in one stack', `${shownToasts.map((t) => t.title).join(' | ')}; ${toasts.queued} in the stack`);
  else fail('shared hud: both mods\' toasts in one stack', JSON.stringify(toasts).slice(0, 240));
  const hudShot = (await dev.request('dev.screenshot', { name: 'e2e-shared-hud', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.j3.open', {});
  await sleep(800);
  const panelShot = (await dev.request('dev.screenshot', { name: 'e2e-jobs-panel', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  const st = await dev.request('dev.j3.state');
  ok('shared hud pictures', `${hudShot} ${panelShot}; today ${JSON.stringify(st.todayByMod ?? {})}`);
  await closeScreens();
}

async function placeUpdateUndo(id) {
  // the building stands 6 blocks south of the player, 9 x 9 from there (dev place, rotation none)
  const me = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
  const box = me ? { x0: Math.floor(Number(me[1])), z0: Math.floor(Number(me[3])) + 6 } : null;
  if (box) Object.assign(box, { x1: box.x0 + 8, z1: box.z0 + 8 });
  let from = logSize();
  // a farm animal in the box refuses the placement (a chicken did, on the WE-WS RC)
  await clearAnimals();
  await cmd(`/steward dev place ${id} ${STUB}`);
  const placed = await waitLog(from, /dev placed (s\d+)/, 30_000);
  if (!placed) return fail('dev place', (await waitLog(from, /dev place refused[^\n]*/, 1) ?? ['no answer'])[0]);
  const site = placed[1];
  ok('dev place', site);
  // the in-world interface (3d): looking at the building outlines and labels it; survey mode (U) labels all and shows the claim's border
  if (box) {
    const mine = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    const gy = mine ? Math.floor(Number(mine[2])) : 0;
    await cmd(`/tp @p ${box.x0 + 4.5} ${gy} ${box.z1 + 10} facing ${box.x0 + 4.5} ${gy + 3} ${box.z0 + 4}`);
    await sleep(3500); // the settlement's buildings reach the client every two seconds
    const lookShot = (await dev.request('dev.screenshot', { name: 'e2e-look', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
    await dev.request('dev.key', { key: 'u' });
    await cmd(`/tp @p ${box.x0 + 4.5} ${gy + 6} ${box.z1 + 20} facing ${box.x0 + 4.5} ${gy + 4} ${box.z0}`);
    await sleep(1500);
    const surveyShot = (await dev.request('dev.screenshot', { name: 'e2e-survey', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
    await dev.request('dev.key', { key: 'u' });
    if (mine) await cmd(`/tp @p ${mine[1]} ${mine[2]} ${mine[3]}`);
    // a labelled massing ghost (the build's massings carry their lot's role and id)
    await cmd(`/tp @p ${mine ? mine[1] : 0} ${mine ? mine[2] : 0} ${mine ? mine[3] : 0} facing ${mine ? mine[1] : 0} ${gy + 4} ${mine ? Number(mine[3]) - 12 : 0}`);
    await cmd(`/steward dev ghost ${STUB} fisher's stilt house · cottage_1`);
    await sleep(2500);
    const ghostShot = (await dev.request('dev.screenshot', { name: 'e2e-massing-label', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
    await cmd(`/steward dev ghost ${STUB} -`);
    ok('in-world labels', `${lookShot}, ${surveyShot}, ${ghostShot}`);
  }
  // the settlement screen (3a), opened as a player would by command, with the building just placed
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  const st = JSON.stringify(await dev.request('dev.state'));
  const shot = await dev.request('dev.screenshot', { name: 'e2e-settlement', frames: 5 }, { timeoutMs: 120_000 });
  if (/SettlementScreen/.test(st)) ok('settlement screen', shot.path ?? '');
  else fail('settlement screen', st.slice(0, 160));
  await cmd(`/steward view ${id} ${site}`);
  await sleep(1500);
  const bst = JSON.stringify(await dev.request('dev.state'));
  const bshot = await dev.request('dev.screenshot', { name: 'e2e-building', frames: 5 }, { timeoutMs: 120_000 });
  if (/BuildingScreen/.test(bst)) ok('building panel', bshot.path ?? '');
  else fail('building panel', bst.slice(0, 160));
  await dev.request('dev.key', { key: 'escape' });
  // a new version of the entry, built and checked by the kit, installed as the entry's next version
  const v2 = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-e2e-v2-'));
  tempInputs.push(v2);
  writeBlueprint(stubBlueprint(true), v2);
  const inst = await dev.request('dev.entry.installVersion', { entry: STUB, dir: v2, by: 'design', summary: 'e2e: a second lantern' });
  if (!inst.ok) return fail('update', `installVersion: ${JSON.stringify(inst).slice(0, 160)}`);
  const stewardPos = async () => {
    const r = await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${id},limit=1] Pos`);
    const m = r.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    return m ? m.slice(1).map(Number) : null;
  };
  const before = await stewardPos();
  const checked = await cmd('/steward updates');
  // the nameplate: an update waits, so it shows the "!" (a screenshot from in front of it)
  // ...and back where the player stood: a player beside a building stops Architect rewriting it (the revert and undo below)
  const look = async (name) => {
    const p = await stewardPos();
    const mine = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    if (!p) return '';
    await cmd(`/tp @p ${(p[0] + 2).toFixed(1)} ${p[1].toFixed(1)} ${(p[2] + 4).toFixed(1)} facing ${p[0].toFixed(1)} ${(p[1] + 1.8).toFixed(1)} ${p[2].toFixed(1)}`);
    await sleep(1500);
    const shot = (await dev.request('dev.screenshot', { name, frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
    if (mine) await cmd(`/tp @p ${mine[1]} ${mine[2]} ${mine[3]}`);
    return shot;
  };
  await sleep(2500);
  const plateShot = await look('e2e-steward-plate');
  // the board while the update waits: it says what the plate's "!" says (J2: one attention for the inbox, the plate and the board)
  {
    const mine = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    if (mine) {
      const [px, py, pz] = mine.slice(1).map((n) => Math.floor(Number(n)));
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} steward_mc:settlement_board[facing=south]`);
      // (8bS design review) framed from further back, the whole board in view
      await cmd(`/tp @p ${px + 0.5} ${py} ${pz + 3.5} facing ${px + 0.5} ${py + 1.2} ${pz - 2.6}`);
      await sleep(2500);
      await dev.request('dev.screenshot', { name: 'e2e-board-waits', frames: 5 }, { timeoutMs: 120_000 });
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} minecraft:air`);
    }
  }
  await dev.request('dev.key', { key: 'y' });
  await sleep(1500);
  // the offset first: a small update can finish within the key press
  from = logSize();
  await dev.request('dev.key', { key: '1' });
  const upd = await waitLog(from, /Updated dev building to version (\d+)/, 30_000);
  await dev.request('dev.key', { key: 'escape' });
  const hist = await dev.request('dev.site.history', { site });
  if (upd && (hist.version ?? hist.site?.version) === inst.version) ok('update', `${site} -> v${inst.version} from the inbox`);
  else fail('update', `log ${upd ? 'ok' : 'silent'}, /steward updates said "${checked}", ${(logSince(0).match(/update check [^\n]*/g) ?? ['no update check']).at(-1)}, site ${JSON.stringify(hist).slice(0, 120)}`);
  // the steward goes to look at the building it updated (3b): it ends up beside it, outside its footprint
  const gap = (p) => Math.hypot(Math.max(box.x0 - p[0], 0, p[0] - (box.x1 + 1)), Math.max(box.z0 - p[2], 0, p[2] - (box.z1 + 1)));
  let near = null;
  for (let i = 0; i < 15 && box && !near; i++) {
    await sleep(1000);
    const now = await stewardPos();
    if (now && gap(now) > 0 && gap(now) <= 3.5) near = now;
  }
  if (near) ok('steward walks', `${gap(near).toFixed(1)} blocks outside the updated building${before ? `, ${Math.hypot(near[0] - before[0], near[2] - before[2]).toFixed(1)} walked` : ''}; ${plateShot}`);
  else fail('steward walks', `not beside the building: ${JSON.stringify(await stewardPos())}, box ${JSON.stringify(box)}`);
  // the settlement board (3d): a board four blocks north of the player, facing them; its slate lists the settlement; a right-click opens it
  {
    const mine = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    if (mine) {
      const [px, py, pz] = mine.slice(1).map((n) => Math.floor(Number(n)));
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} steward_mc:settlement_board[facing=south]`);
      // (8bS design review) the shot from further back, the whole board in view; then within reach for the right-click
      await cmd(`/tp @p ${px + 0.5} ${py} ${pz + 3.5} facing ${px + 0.5} ${py + 1.2} ${pz - 2.6}`);
      await sleep(2500);
      const boardShot = (await dev.request('dev.screenshot', { name: 'e2e-board', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
      await cmd(`/tp @p ${px + 0.5} ${py} ${pz + 0.5} facing ${px + 0.5} ${py + 1.5} ${pz - 2.6}`);
      await sleep(1000);
      await dev.request('dev.key', { mapping: 'key.use' });
      await sleep(1500);
      let screen = (await dev.request('dev.state')).screen?.class ?? 'none';
      // the client's click sometimes misses its aim (about one run in two, not the steward and not the reach): then the board's use, server side
      let how = 'right-click';
      if (screen === 'none') {
        await cmd(`/steward dev use ${px} ${py + 1} ${pz - 3}`);
        await sleep(1500);
        screen = (await dev.request('dev.state')).screen?.class ?? 'none';
        how = "the board's use (the click missed its aim)";
      }
      if (/DescribeScreen|SettlementScreen/.test(screen)) ok('board', `${how} opens ${screen.replace(/.*\./, '')}; ${boardShot}`);
      else {
        // what was in the way: the steward walks about (it may stand between the player and the board)
        const sp = (await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${id},limit=1] Pos`)).match(/\[([^\]]*)\]/)?.[1];
        const me = (await cmd('/data get entity @p Pos')).match(/\[([^\]]*)\]/)?.[1];
        fail('board', `screen ${screen}; board at ${px},${py + 1},${pz - 3}, player ${me}, steward ${sp}`);
      }
      await closeScreens();
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} minecraft:air`);
    }
  }
  // the steward's ledger (3d): right-click it anywhere for the settlement's screen
  await cmd('/clear @p');
  await cmd('/give @p steward_mc:steward_ledger');
  await dev.request('dev.key', { mapping: 'key.use' });
  await sleep(1500);
  // the e2e settlement is never described, so the steward's first screen for it is the describe screen (once built and described: the settlement screen)
  const ledger = (await dev.request('dev.state')).screen?.class ?? 'none';
  if (/DescribeScreen|SettlementScreen/.test(ledger)) ok('ledger', `opens ${ledger.replace(/.*\./, '')}`);
  else fail('ledger', `screen ${ledger}`);
  await closeScreens();
  // revert (3c): back to version 1 from the building panel (its third button, asked twice)
  await cmd(`/steward view ${id} ${site}`);
  await sleep(1500);
  from = logSize();
  await dev.request('dev.key', { key: '3' });
  await sleep(300);
  await dev.request('dev.key', { key: '3' });
  const rev = await waitLog(from, /Reverted dev building to version (\d+)/, 30_000);
  await dev.request('dev.key', { key: 'escape' });
  const after = await dev.request('dev.site.history', { site });
  const v = after.version ?? after.site?.version;
  const op = settlements().find((s) => s.id === id)?.log.at(-1);
  if (rev && v === 1 && op?.kind === 'REVERTED') ok('revert', `${site} back to v1, logged ${op.op}`);
  else fail('revert', `log ${rev ? rev[0] : (logSince(from).match(/Could not revert[^\n]*/) ?? ['silent'])[0]}, site v${v}, last op ${op?.kind}`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  await sleep(8000);
  const state = await dev.request('dev.sites.state');
  const standing = JSON.stringify(state.sites ?? state).includes(`"${site}"`);
  const last = settlements().find((s) => s.id === id)?.log.at(-1);
  if (!standing && last?.kind === 'PROJECT_REMOVED') ok('undo', `${site} removed, logged`);
  else fail('undo', `standing ${standing}, last log ${last?.kind}`);
}

/**
 * The settlement screen's and building panel's buttons (S-UI-actions): each does what its command does. Two buildings of a fresh entry at v3; one
 * reverted to v2 from the panel (not v1, the one before: the old button's only choice) and one by /steward revert, their history entries compared; the newest undone from the
 * History tab and the other by /steward undo, compared; then nothing left: the Undo button off and the command's "Nothing to undo". Also the keyboard
 * on the Buildings tab, Look for updates and Check the land against their commands, and shots of each new state for the design check.
 */
async function uiActions(id) {
  const shot = async (name) => (await dev.request('dev.screenshot', { name, frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  const pos = async () => (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)?.slice(1).map(Number);
  const log = () => settlements().find((s) => s.id === id)?.log ?? [];
  const screen = async () => (await dev.request('dev.state')).screen?.class ?? 'none';
  const key = async (k, n = 1) => {
    for (let i = 0; i < n; i++) {
      await dev.request('dev.key', { key: k });
      await sleep(300);
    }
  };
  // two buildings of the flow's entry, 14 blocks apart; then v2 and v3 installed (each placed at v1, then updated to v3 by command)
  const me = await pos();
  if (!me) return fail('ui place', 'no player position');
  const sites = [];
  for (const dx of [0, 14]) {
    await cmd(`/tp @p ${me[0] + 30 + dx} ${me[1]} ${me[2]}`);
    await dev.request('dev.waitChunks', { timeoutMs: 30_000 });
    await clearAnimals();
    const from = logSize();
    await cmd(`/steward dev place ${id} ${STUB_UI}`);
    const placed = await waitLog(from, /dev placed (s\d+)/, 30_000);
    if (!placed) return fail('ui place', (await waitLog(from, /dev place refused[^\n]*/, 1) ?? ['no answer'])[0]);
    sites.push(placed[1]);
  }
  await cmd(`/tp @p ${me[0]} ${me[1]} ${me[2]}`);
  for (const variant of [true, 2]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-e2e-ui-'));
    tempInputs.push(dir);
    writeBlueprint(stubBlueprint(variant, STUB_UI), dir);
    const inst = await dev.request('dev.entry.installVersion', { entry: STUB_UI, dir, by: 'design', summary: `e2e ui: v${variant === 2 ? 3 : 2}` });
    if (!inst.ok) return fail('ui place', `installVersion: ${JSON.stringify(inst).slice(0, 160)}`);
  }
  await cmd('/steward updates');
  for (const s of sites) {
    const from = logSize();
    await cmd(`/steward update ${id} ${s}`);
    await waitLog(from, /Updated dev building to version 3/, 30_000);
  }
  const ver = async (s) => {
    const h = await dev.request('dev.site.history', { site: s });
    return h.version ?? h.site?.version;
  };
  const vs = [await ver(sites[0]), await ver(sites[1])];
  if (vs[0] === 3 && vs[1] === 3) ok('ui place', `${sites.join(', ')} at v3 of ${STUB_UI}`);
  else return fail('ui place', `versions ${vs}`);
  // the Buildings tab by keyboard: Down chooses the first row (the map rings it too), Enter opens its panel
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  await key('down');
  const keysShot = await shot('e2e-settlement-keys');
  await key('enter');
  await sleep(500);
  const opened = await screen();
  if (/BuildingScreen/.test(opened)) ok('ui keyboard', `Down then Enter opens ${opened.replace(/.*\./, '')}; ${keysShot}`);
  else fail('ui keyboard', `screen ${opened}`);
  await closeScreens();
  // Look for updates (1 on the Buildings tab) says what /steward updates says
  {
    const said = await cmd('/steward updates');
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    const from = logSize();
    await key('1');
    const ui = await waitLog(from, /Checked for building updates[^\n]*/, 10_000);
    if (ui && said.includes(ui[0].replace(/^.*?(Checked)/, '$1'))) ok('ui updates', ui[0].replace(/^.*?(Checked)/, '$1'));
    else fail('ui updates', `button ${ui ? ui[0] : 'silent'}; command "${said}"`);
    await closeScreens();
  }
  // revert from the panel to v2: it starts on v1 (the version it stood at before v3, Architect's history; the old button's only choice), Right takes
  // it to v2, 3 twice (asked twice); /steward revert to v2 for the other

  await cmd(`/steward view ${id} ${sites[0]}`);
  await sleep(1500);
  const versionsShot = await shot('e2e-building-versions');
  await key('right');
  await key('3');
  const confirmShot = await shot('e2e-building-revert-confirm');
  let from = logSize();
  await key('3');
  const uiRev = await waitLog(from, /Reverted dev building to version (\d+)[^\n]*/, 30_000);
  await closeScreens();
  from = logSize();
  const cmdSaid = await cmd(`/steward revert ${id} ${sites[1]} 2`);
  const cmdRev = await waitLog(from, /Reverted dev building to version (\d+)[^\n]*/, 30_000);
  const reverted = log().filter((e) => e.kind === 'REVERTED').slice(-2);
  const shape = (e, s) => e && JSON.stringify({ kind: e.kind, outcome: e.outcome, changes: (e.changes ?? []).map((c) => ({ ...c, siteId: c.siteId === s ? 'S' : c.siteId })) });
  const [r0, r1] = [reverted.find((e) => e.siteIds?.includes(sites[0]) || e.changes?.some((c) => c.siteId === sites[0])),
    reverted.find((e) => e.siteIds?.includes(sites[1]) || e.changes?.some((c) => c.siteId === sites[1]))];
  const v0 = await ver(sites[0]), v1 = await ver(sites[1]);
  if (uiRev && cmdRev && v0 === 2 && v1 === 2 && shape(r0, sites[0]) === shape(r1, sites[1]) && r0?.changes?.[0]?.from === 3) {
    ok('ui revert', `panel and /steward revert both v3 -> v2 (not v1, the one it stood at before), logged alike ${shape(r0, sites[0])}; ${versionsShot}, ${confirmShot}`);
  } else fail('ui revert', `panel ${uiRev?.[0] ?? 'silent'} (v${v0}); command "${cmdSaid}" ${cmdRev?.[0] ?? 'silent'} (v${v1}); ${shape(r0, sites[0])} vs ${shape(r1, sites[1])}`);
  // undo from the History tab (Tab once, 1 twice), then /steward undo: each the newest project, logged alike, said alike
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  await key('tab');
  const historyShot = await shot('e2e-history-undo');
  await clearAnimals();
  await key('1');
  const undoConfirmShot = await shot('e2e-history-undo-confirm');
  from = logSize();
  await key('1');
  const uiDone = await waitLog(from, /Undone: [^\n]*/, 30_000);
  const uiLines = (logSince(from).match(/(Removing|Undone|Undo stopped|Nothing to undo)[^\n]*/g) ?? []);
  await sleep(1500);
  const afterUiShot = await shot('e2e-history-after-undo');
  const tabKept = /SettlementScreen/.test(await screen());
  await closeScreens();
  const uiEntry = log().at(-1);
  from = logSize();
  const cmdUndo = await cmd(`/steward undo ${id}`);
  // the command's own lines come back as its answer (an undo of one site finishes within it); else they reach the chat later
  const cmdDone = cmdUndo.match(/Undone: [^|]*/) ?? await waitLog(from, /Undone: [^\n]*/, 30_000);
  await sleep(1000);
  const cmdEntry = log().at(-1);
  const gone = [];
  for (const s of sites) if (/is gone/.test(await cmd(`/steward dev site ${s}`))) gone.push(s);
  const ushape = (e) => e && JSON.stringify({ kind: e.kind, outcome: e.outcome, n: e.changes?.length, to: e.changes?.map((c) => c.to) });
  const norm = (l) => l.replace(/^.*?(Removing|Undone)/, '$1').trim();
  if (uiDone && cmdDone && gone.length === 2 && uiEntry?.kind === 'PROJECT_REMOVED' && ushape(uiEntry) === ushape(cmdEntry)
    && uiEntry.changes?.[0]?.siteId === sites[1] && norm(uiDone[0]) === norm(cmdDone[0])) {
    ok('ui undo', `History's Undo took ${sites[1]} (the newest), /steward undo ${sites[0]}; logged alike ${ushape(uiEntry)}; said "${norm(uiDone[0])}"; screen kept open: ${tabKept}; ${historyShot}, ${undoConfirmShot}, ${afterUiShot}`);
  } else fail('ui undo', `button ${uiDone?.[0] ?? 'silent'} [${uiLines.join(' / ')}]; command "${cmdUndo}" ${cmdDone?.[0] ?? 'silent'}; gone ${gone}; ${ushape(uiEntry)} (${uiEntry?.changes?.[0]?.siteId}) vs ${ushape(cmdEntry)}`);
  // nothing left to undo: the command says so, and the button is off with its reason (seen in the shot)
  {
    const said = await cmd(`/steward undo ${id}`);
    await sleep(1000);
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    await key('tab');
    from = logSize();
    await key('1');
    await sleep(1500);
    const pressed = logSince(from).match(/(Undone|Removing|Undo stopped)[^\n]*/);
    const noneShot = await shot('e2e-history-nothing');
    await closeScreens();
    if (/Nothing to undo/.test(said + logSince(from - 1)) && !pressed) ok('ui undo refused', `command: "${said || 'Nothing to undo'}"; the button is off; ${noneShot}`);
    else fail('ui undo refused', `command "${said}"; button ${pressed ? pressed[0] : 'did nothing'}`);
  }
  // the Claim tab: Check the land (4) says what /steward check says first; a district name typed into its box (not founded)
  {
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    await key('tab', 2);
    let from2 = logSize();
    await key('4');
    const ui = await waitLog(from2, /\] Let me look over the land\./, 10_000);
    await key('enter');
    await dev.request('dev.type', { text: 'Harbour Row' });
    await sleep(300);
    const claimShot = await shot('e2e-claim-actions');
    await key('escape');
    await closeScreens();
    from2 = logSize();
    const said = await cmd(`/steward check ${id}`);
    const byCmd = await waitLog(from2, /\] Let me look over the land\./, 10_000);
    if (ui && byCmd) ok('ui land check', `button and /steward check both "${ui[0].slice(1)}"; ${claimShot}`);
    else fail('ui land check', `button ${ui ? 'said it' : 'silent'}; command "${said}" ${byCmd ? '' : 'silent'}`);
  }
  // talk, focused and empty: the caret before the placeholder, "Say it" off (a shot for the design check)
  await cmd(`/steward ui talk ${id}`);
  await sleep(1500);
  const talkShot = await shot('e2e-talk-empty');
  await closeScreens();
  ok('ui shots', talkShot);
}

/** The player's UUID, from {@code /data get entity @p UUID} ("... [I; a, b, c, d]"): the restored build must be this player's, or cancel refuses it. */
async function playerUuid() {
  const r = await cmd('/data get entity @p UUID');
  const m = r.match(/\[I;\s*(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\]/);
  if (!m) throw new Error(`no player UUID (${r})`);
  const hex = m.slice(1).map((n) => (Number(n) >>> 0).toString(16).padStart(8, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The steward's life at home (3b): it sits on a stair near its stone when idle, and lies in a bed there at night. */
async function stewardLife(id) {
  const st = settlements().find((x) => x.id === id);
  if (!st) return;
  const at = async () => {
    const r = await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${id},limit=1] Pos`);
    const m = r.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    return m ? m.slice(1).map(Number) : null;
  };
  const cx = st.claim.centerX, cz = st.claim.centerZ;
  const ground = (await at())?.[1] ?? 0;
  const gy = Math.floor(ground);
  // a stair four blocks east of the stone, facing it
  await cmd(`/setblock ${cx + 4} ${gy} ${cz} minecraft:oak_stairs[facing=east]`);
  let p = null;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    p = await at();
    if (p && Math.abs(p[0] - (cx + 4.5)) < 0.3 && Math.abs(p[2] - (cz + 0.5)) < 0.3 && Math.abs(p[1] - (gy + 0.5)) < 0.1) break; // on the seat, a little forward of the step
    p = null;
  }
  if (p) {
    await cmd(`/tp @p ${cx + 1.5} ${gy} ${cz + 3.5} facing ${cx + 4.5} ${gy + 1} ${cz + 0.5}`);
    await sleep(1500);
    const shot = await dev.request('dev.screenshot', { name: 'e2e-steward-sits', frames: 5 }, { timeoutMs: 120_000 });
    ok('steward sits', shot.path ?? '');
  } else fail('steward sits', `not on the stair at ${cx + 4},${gy},${cz}: ${JSON.stringify(await at())}`);
  // night: a bed five blocks west of the stone
  await cmd(`/setblock ${cx + 4} ${gy} ${cz} minecraft:air`);
  await cmd(`/setblock ${cx - 5} ${gy} ${cz} minecraft:red_bed[facing=north,part=head]`);
  await cmd(`/setblock ${cx - 5} ${gy} ${cz + 1} minecraft:red_bed[facing=north,part=foot]`);
  await cmd('/time set midnight');
  let b = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    b = await at();
    if (b && Math.abs(b[0] - (cx - 4.5)) < 0.3 && Math.abs(b[2] - (cz + 1.5)) < 0.3 && b[1] > gy + 0.5) break; // on the foot half, lying towards the head
    b = null;
  }
  if (b) {
    // from above, the foot end towards the bottom of the picture: the head should lie on the pillow
    await cmd(`/tp @p ${cx - 4.5} ${gy + 5} ${cz + 3.2} facing ${cx - 4.5} ${gy} ${cz + 0.4}`);
    await sleep(1500);
    const shot = await dev.request('dev.screenshot', { name: 'e2e-steward-sleeps', frames: 5 }, { timeoutMs: 120_000 });
    ok('steward sleeps', shot.path ?? '');
  } else fail('steward sleeps', `not in the bed at ${cx - 5},${gy},${cz}: ${JSON.stringify(await at())}`);
  await cmd('/time set day');
}

/** Proposals (3e): a described settlement and a player carrying seeds: within a minute the steward proposes a farm; declined, it is remembered. */
async function proposals(id) {
  await cmd(`/steward dev describe ${id}`);
  // proposals are additions to a settlement that has something standing (a farm animal in the box refuses the placement: cleared first)
  await clearAnimals();
  await cmd(`/steward dev place ${id} ${STUB}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  let open = null;
  for (let i = 0; i < 80 && !open; i++) {
    await sleep(1000);
    const st = settlements().find((x) => x.id === id);
    open = st?.proposals?.open?.find((p) => p.key === 'farm') ?? null;
  }
  if (!open) return fail('proposal', 'no farm proposed within 80 s');
  await closeScreens();
  await dev.request('dev.key', { key: 'y' });
  await sleep(1500);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-proposal', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'escape' });
  ok('proposal', `${open.title}: ${open.why}; ${shot}`);
  await cmd(`/steward proposals ${id} decline farm`);
  await sleep(500);
  const after = settlements().find((x) => x.id === id)?.proposals;
  if (after?.declined?.includes('farm') && !after.open.some((p) => p.key === 'farm')) ok('proposal declined', 'remembered, not offered again');
  else fail('proposal declined', JSON.stringify(after));
}

/**
 * Districts and protected areas (3f): a protected area on the west road's way refuses that district by name; the east district is founded with its road
 * ($0, no Claude), shown in survey mode, and undone (the road goes, then the district, its land free again).
 */
/**
 * The player's own builds (Architect PT, 0.27): a hut put up in a corner of the claim (by command, so not tracked), claimed as the player's ("claim my
 * build"), listed, shown on the settlement screen and in survey mode, then released and taken down.
 */
/** A 7x7 plank hut (its bottom row the floor, a door on its south side) put up by command in a corner of the claim and claimed as the player's. */
async function buildHut(id, check, corner = [6, 6]) {
  const st = settlements().find((x) => x.id === id);
  if (!st) return null;
  const r = st.claim.radius, x0 = st.claim.centerX - r + corner[0], z0 = st.claim.centerZ - r + corner[1];
  await closeScreens();
  await cmd(`/tp @p ${x0 + 3} 100 ${z0 + 3}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  // on the ground (a player out of spectator mode keeps flying, and a hut built where they hover floats: Architect C34b)
  await cmd(`/spreadplayers ${x0 + 3} ${z0 + 3} 0 1 false @p`);
  await sleep(1000);
  const y = Math.floor(Number(((await cmd(`/data get entity @p Pos`)).match(/, (-?[\d.]+)d, /) ?? [0, 64])[1]));
  await cmd(`/fill ${x0} ${y} ${z0} ${x0 + 6} ${y + 4} ${z0 + 6} minecraft:oak_planks hollow`);
  await cmd(`/setblock ${x0 + 3} ${y + 1} ${z0 + 6} minecraft:oak_door[half=lower,facing=south]`);
  await cmd(`/setblock ${x0 + 3} ${y + 2} ${z0 + 6} minecraft:oak_door[half=upper,facing=south]`);
  await cmd(`/tp @p ${x0 + 3} ${y} ${z0 + 3}`);
  const claimed = await cmd(`/steward builds ${id} claim 4`);
  const bid = (claimed.match(/\((build-\d+)/) ?? [])[1];
  if (!bid) { fail(check, claimed); return null; }
  return { x0, y, z0, bid, claimed };
}

async function playerBuilds(id) {
  const hut = await buildHut(id, 'player build');
  if (!hut) return;
  const { x0, y, z0, bid, claimed } = hut;
  const listed = await cmd(`/steward builds ${id}`);
  // a house with its door (Architect C34)
  if (listed.includes(bid) && !/no door/.test(listed)) ok('player build', `${claimed.slice(0, 110)}; listed: ${listed.split('\n')[1]?.slice(0, 90)}`);
  else fail('player build', listed.slice(0, 200));
  // the settlement screen, opened from outside the hut (as a player would, by command)
  await cmd(`/tp @p ${x0 + 3} ${y} ${z0 + 14}`);
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  if (!/SettlementScreen/.test(JSON.stringify(await dev.request('dev.state')))) fail('player build shown', 'the settlement screen did not open');
  // the Claim tab, where the hand-built row is (Tab moves along: Buildings, History, Claim)
  await dev.request('dev.key', { key: 'tab' });
  await dev.request('dev.key', { key: 'tab' });
  await sleep(800);
  const screenShot = (await dev.request('dev.screenshot', { name: 'e2e-player-build-screen', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await closeScreens();
  await cmd('/gamemode spectator');
  await cmd('/weather clear');
  await cmd(`/tp @p ${x0 + 3} ${y + 12} ${z0 + 20} facing ${x0 + 3} ${y + 2} ${z0 + 3}`);
  await dev.request('dev.key', { key: 'u' });
  await sleep(2500);
  const surveyShot = (await dev.request('dev.screenshot', { name: 'e2e-player-build-survey', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'u' });
  await cmd('/gamemode creative');
  ok('player build shown', `${screenShot}, ${surveyShot}`);
  // taken on as one of the settlement's buildings (Architect PT2): no block written; an undo lets it go and the hut still stands
  await cmd(`/tp @p ${x0 + 3} ${y} ${z0 + 14}`);
  let from = logSize();
  await cmd(`/steward builds ${id} adopt ${bid}`);
  const adopted = await waitLog(from, new RegExp(`adopt ${id} ${bid}: ([^\\n]*)`), 60_000);
  const site = (adopted?.[1].match(/\((\S+), \d+ blocks\)/) ?? [])[1];
  const logged = settlements().find((x) => x.id === id)?.log.at(-1);
  const stands = site && /stands/.test(await cmd(`/steward dev site ${site}`));
  if (site && stands && logged?.kind === 'BUILD_ADOPTED') ok('player build adopted', `${adopted[1].slice(0, 120)}; history: ${logged.text}`);
  else return fail('player build adopted', `${adopted?.[1] ?? 'no answer'}; site standing ${stands}; last op ${logged?.kind}`);
  // the undo's result read from the history (the dev bridge doesn't hear a reply that comes after the command returns)
  await cmd(`/steward undo ${id}`);
  let undone = null;
  for (let i = 0; i < 60 && !undone; i++) {
    await sleep(1000);
    const last = settlements().find((x) => x.id === id)?.log.at(-1);
    if (last?.kind === 'PROJECT_REMOVED' && last.siteIds?.includes(site)) undone = last;
  }
  const siteGone = !/stands/.test(await cmd(`/steward dev site ${site}`));
  const hutStands = /passed/i.test(await cmd(`/execute if block ${x0} ${y + 2} ${z0} minecraft:oak_planks`));
  if (undone && siteGone && hutStands) ok('player build let go', `${undone.text}; ${site} gone, the hut stands`);
  else fail('player build let go', `history ${undone ? undone.text : 'no undo entry'}; site gone ${siteGone}; hut stands ${hutStands}`);
  const released = await cmd(`/steward builds ${id} release ${bid}`);
  await cmd(`/fill ${x0} ${y} ${z0} ${x0 + 6} ${y + 4} ${z0 + 6} minecraft:air`);
  if (/Released/.test(released)) ok('player build released', released);
  else fail('player build released', released);
}

async function districts(id) {
  const st = settlements().find((x) => x.id === id);
  if (!st) return;
  const cx = st.claim.centerX, cz = st.claim.centerZ;
  await closeScreens();
  // a protected area 60 blocks west of the stone, across the west road's way
  await cmd(`/tp @p ${cx - 60} 100 ${cz}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd(`/tp @p ${cx - 60} ~ ${cz}`);
  await cmd(`/steward protect ${id} here 3 e2e garden`);
  await sleep(500);
  await closeScreens();
  const area = settlements().find((x) => x.id === id)?.lands?.protect?.find((a) => a.label === 'e2e garden');
  if (!area) return fail('protected area', 'not saved');
  const west = await cmd(`/steward district ${id} found W`);
  if (/protected area "e2e garden"/.test(west)) ok('protected area', `${area.id} ${area.x1 - area.x0 + 1} x ${area.z1 - area.z0 + 1}; the west district is refused: ${west}`);
  else fail('protected area', `west district: ${west}`);
  // Architect's write bounds (C17, 0.15): a building placed into a protected area is refused by Architect itself, not only kept off by Steward's layouts
  await cmd(`/steward protect ${id} here 10 e2e lawn`);
  await closeScreens();
  const lawn = settlements().find((x) => x.id === id)?.lands?.protect?.find((a) => a.label === 'e2e lawn');
  let pfrom = logSize();
  await clearAnimals();
  await cmd(`/steward dev place ${id} ${STUB}`);
  const refused = await waitLog(pfrom, /dev place refused: [^\n]*/, 20_000);
  if (refused && /PROTECTED/.test(refused[0])) ok('architect bounds', refused[0].slice(0, 120));
  else fail('architect bounds', refused ? refused[0] : (logSince(pfrom).match(/dev placed \S+/) ?? ['no answer'])[0]);
  if (lawn) await cmd(`/steward protect ${id} clear ${lawn.id}`);
  await closeScreens();
  // the east district: stand between the stone and it, so the road's way is loaded
  await cmd(`/tp @p ${cx + 90} 100 ${cz + 12}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const east = await cmd(`/steward district ${id} found E e2e harbour`);
  let d = null;
  for (let i = 0; i < 20 && !d; i++) {
    await sleep(1000);
    d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.direction === 'E') ?? null;
  }
  const founded = settlements().find((x) => x.id === id)?.log.at(-1);
  const road = d?.roads?.[0]?.siteId;
  const standing = road && /stands \(road\)/.test(await cmd(`/steward dev site ${road}`));
  if (!d || founded?.kind !== 'DISTRICT_FOUNDED' || !standing) return fail('district', `${east}; district ${JSON.stringify(d)}, last op ${founded?.kind}, road standing ${standing}`);
  ok('district', `${d.id} "${d.name}" ${2 * d.claim.radius + 1} across at ${d.claim.centerX},${d.claim.centerZ}, road ${road} (${founded.op})`);
  // survey mode: the claim, the district's square and the road, from above the town's east edge
  const gy = Number(((await cmd(`/data get entity @p Pos`)).match(/, (-?[\d.]+)d, /) ?? [0, 64])[1]);
  // a spectator does not fall: the picture is taken from above
  await cmd('/gamemode spectator');
  await cmd(`/tp @p ${cx + 100} ${Math.floor(gy) + 40} ${cz + 70} facing ${cx + 165} ${Math.floor(gy)} ${cz}`);
  await dev.request('dev.key', { key: 'u' });
  await sleep(2500);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-district', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'u' });
  await cmd('/gamemode creative');
  ok('district survey', shot);
  // undo: the founding is the newest operation, its road goes and the district with it
  await cmd(`/tp @p ${cx + 90} ${Math.floor(gy)} ${cz + 12}`);
  await cmd(`/steward undo ${id}`);
  let after = null;
  for (let i = 0; i < 20; i++) {
    await sleep(1000);
    after = settlements().find((x) => x.id === id);
    if (!(after?.lands?.districts ?? []).length) break;
  }
  const kinds = (after?.log ?? []).slice(-2).map((e) => e.kind);
  const roadLeft = !/is gone/.test(await cmd(`/steward dev site ${road}`));
  if (!(after?.lands?.districts ?? []).length && !roadLeft && kinds.join() === 'PROJECT_REMOVED,DISTRICT_REMOVED') ok('district undo', `road ${road} removed, district given up`);
  else fail('district undo', `districts ${JSON.stringify(after?.lands?.districts)}, road standing ${roadLeft}, last ops ${kinds}`);
  await cmd(`/steward protect ${id} clear ${area.id}`);
  await closeScreens();
  // where a district goes (Zones, first step): "here" takes the side nearest where the player stands; "auto" reads the ground for what the name asks
  const rv = Math.min(128, st.claim.radius);
  const placedBy = async (check, args, standAt) => {
    await cmd(`/tp @p ${standAt[0]} 100 ${standAt[1]}`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await cmd(`/tp @p ${standAt[0]} ~ ${standAt[1]}`);
    const before = (settlements().find((x) => x.id === id)?.lands?.districts ?? []).length;
    const from = logSize();
    const said = await cmd(`/steward district ${id} found ${args}`);
    let made = null;
    for (let i = 0; i < 30 && !made; i++) {
      await sleep(1000);
      const ds = settlements().find((x) => x.id === id)?.lands?.districts ?? [];
      if (ds.length > before) made = ds.at(-1);
    }
    const why = (logSince(from).match(/To the (north|east|south|west)[^\n]*/) ?? [''])[0];
    if (made) await cmd(`/steward undo ${id}`), await sleep(4000), await closeScreens();
    return { made, why, said };
  };
  const here = await placedBy('district here', 'here e2e south quarter', [cx, cz + rv + 20]);
  // the south side, unless an earlier check's building stands on its road's way (then the nearest side founding can take)
  if (here.made && /where you stand/.test(here.why)) ok('district here', `${here.made.name} to the ${here.made.direction}: ${here.why}`);
  else fail('district here', `${here.said}; made ${JSON.stringify(here.made)}, said "${here.why}"`);
  const auto = await placedBy('district auto', 'auto e2e lumber camp', [cx, cz]);
  if (auto.made && auto.why) ok('district auto', `${auto.made.name} to the ${auto.made.direction}: ${auto.why}`);
  else fail('district auto', `${auto.said}; made ${JSON.stringify(auto.made)}, said "${auto.why}"`);
  // (slice DP) the player stays in charge: a harbour asked for in talk to the east is previewed in survey mode with its place line; "no, by the lake"
  // (a lake laid to the south first: the flat world has none) places it again by the water; the preview follows; accepted, it is founded there
  const fixture = (f) => JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', f), 'utf8')));
  const waitingDistrict = async (way, ms = 30_000) => {
    for (let t = 0; t < ms; t += 1000) {
      const p = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.found && !x.quarter);
      if (p && (!way || p.found === way)) return p;
      await sleep(1000);
    }
    return settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.found && !x.quarter) ?? null;
  };
  // where each side's square lies (its middle, roughly: N and S squares sit past the street's east end), and a spot at the town's edge facing it
  const mid = { N: [cx + 60, cz - rv - 49], S: [cx + 60, cz + rv + 49], E: [cx + rv + 49, cz], W: [cx - rv - 49, cz] };
  const edge = { N: [cx + 40, cz - rv + 30], S: [cx + 40, cz + rv - 30], E: [cx + rv - 30, cz + 70], W: [cx - rv + 30, cz + 70] };
  const surveyShot = async (name, way) => {
    // from above the town's edge on that side, looking out over the district's square
    const [ex, ez] = edge[way], [lx, lz] = mid[way];
    await cmd('/gamemode spectator');
    await cmd(`/tp @p ${ex} ${Math.floor(gy) + 40} ${ez} facing ${lx} ${Math.floor(gy)} ${lz}`);
    await sleep(1500);
    await dev.request('dev.key', { key: 'u' });
    await sleep(2500);
    const shot = (await dev.request('dev.screenshot', { name, frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
    await dev.request('dev.key', { key: 'u' });
    await cmd('/gamemode creative');
    return shot;
  };
  await cmd(`/tp @p ${cx} ${Math.floor(gy)} ${cz}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  let tfrom = logSize();
  await cmd(`/steward dev talk_answer ${id} ${fixture('harbour.json')}`);
  const eastP = await waitingDistrict('E');
  if (eastP && /as you asked, for the harbour/.test(eastP.place ?? '')) ok('district preview', `${eastP.title}: "${eastP.place}"; ${await surveyShot('e2e-district-proposed', 'E')}`);
  else fail('district preview', `proposal ${JSON.stringify(eastP)}; ${logSince(tfrom).slice(-200)}`);
  // a shallow lake across the town-side half of a side founding can take (the one "auto" took; the top grass layer turned to water), loaded where the
  // player stands
  const lakeWay = auto.made && auto.made.direction !== 'E' ? auto.made.direction : 'N';
  const ly = Math.floor(gy) - 1;
  const [lx0, lz0, lx1, lz1] = { N: [cx - 130, cz - rv - 44, cx + 230, cz - rv - 8], S: [cx - 130, cz + rv + 8, cx + 230, cz + rv + 44],
    W: [cx - rv - 44, cz - 60, cx - rv - 8, cz + 60] }[lakeWay];
  const stand = { N: [cx + 50, cz - rv + 10], S: [cx + 50, cz + rv - 10], W: [cx - rv + 10, cz] }[lakeWay];
  await cmd(`/tp @p ${stand[0]} ${Math.floor(gy)} ${stand[1]}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const filled = await cmd(`/fill ${lx0} ${ly} ${lz0} ${lx1} ${ly} ${lz1} minecraft:water replace minecraft:grass_block`);
  await sleep(1500);
  tfrom = logSize();
  await cmd(`/steward dev talk_answer ${id} ${fixture('lake.json')}`);
  const south = await waitingDistrict(lakeWay);
  const said = (logSince(tfrom).match(/I would put it to the [^\n]*/) ?? [''])[0];
  const others = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).filter((x) => x.found && !x.quarter).length;
  if (south?.found === lakeWay && /by the water, for the harbour/.test(south.place ?? '') && others === 1 && /instead of to the east/.test(said)) {
    ok('district moved', `"no, by the lake" (${filled.slice(0, 40)}): ${south.title}, "${south.place}"; said "${said}"; ${await surveyShot('e2e-district-moved', lakeWay)}`);
  } else return fail('district moved', `lake ${lakeWay}: ${filled}; proposal ${JSON.stringify(south)}, ${others} waiting, said "${said}"; ${logSince(tfrom).slice(-300)}`),
    await cmd(`/steward proposals ${id} decline ${south?.key ?? 'district_E'}`), await cmd(`/fill ${lx0} ${ly} ${lz0} ${lx1} ${ly} ${lz1} minecraft:grass_block replace minecraft:water`);
  await cmd(`/tp @p ${stand[0]} ${Math.floor(gy)} ${stand[1]}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const key = south.key;
  const accepted = await cmd(`/steward proposals ${id} accept ${key}`);
  let viaProposal = null;
  for (let i = 0; i < 20 && !viaProposal; i++) {
    await sleep(1000);
    viaProposal = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.direction === lakeWay) ?? null;
  }
  const ps = settlements().find((x) => x.id === id)?.proposals;
  if (viaProposal && ps?.accepted?.includes(key) && !ps.open.some((p) => p.key === key)) ok('district proposal', `accepted by the lake: ${viaProposal.id} "${viaProposal.name}" founded to the ${lakeWay}, the proposal recorded`);
  else fail('district proposal', `${accepted}; district ${JSON.stringify(viaProposal)}, proposals ${JSON.stringify(ps)}`);
  if (viaProposal) {
    await cmd(`/steward undo ${id}`);
    await sleep(4000);
  }
  await closeScreens();
  await cmd(`/fill ${lx0} ${ly} ${lz0} ${lx1} ${ly} ${lz1} minecraft:grass_block replace minecraft:water`);
}

/**
 * (slice DRS) Architect DR on a clean start: no suspects (dev.repair state), and an operator's /steward repair looks and answers that nothing is stuck,
 * asking nothing to be repaired. The stuck case itself (an unclean halt with lagging cells) is Architect's dr-crash; the words and the op-only gate are
 * Steward's units (StuckSitesTest, RemovalStopsTest).
 */
async function repairLook(id) {
  const name = settlements().find((x) => x.id === id)?.name ?? id;
  let st = null;
  for (let i = 0; i < 30; i++) {
    st = await dev.request('dev.repair', { op: 'state' }).catch((e) => ({ error: String(e) }));
    if (st && st.startDone && st.pending === false) break;
    await sleep(2000);
  }
  if (!st || st.error || !st.startDone || st.pending !== false) return fail('repair state', `the auto-diagnose never finished: ${JSON.stringify(st).slice(0, 300)}`);
  if ((st.suspects ?? []).length) return fail('repair state', `a clean start has suspects: ${JSON.stringify(st.suspects).slice(0, 300)}`);
  ok('repair state', 'clean start: no suspects, the auto-diagnose done');
  let r = '';
  for (let i = 0; i < 15; i++) {
    r = await cmd(`/steward repair ${id}`);
    if (!r.includes('still looking the world over')) break;
    await sleep(2000);
  }
  if (r.includes(`Nothing of ${name} looks stuck.`)) ok('repair look', r);
  else fail('repair look', r || '(no answer)');
}

/**
 * (RC l06, Architect 0.82.0's watch areas) Steward's keys beside Architect's and lab-ui's: Y opens Steward's inbox, K lab-ui's jobs board, B Architect's
 * screen (which, in a world with no sites, offers Architect's first-build tour). Then the tour, offered and started, while the player talks to the steward
 * (by command and in the talk box): Steward's talk still answers, and the tour's state is reported (it is Architect's; dev.pr.guide). The tour is reset after.
 */
async function tourTalk(id) {
  const name = settlements().find((x) => x.id === id)?.name ?? id;
  const guide = async (p = {}) => dev.request('dev.pr.guide', p).catch((e) => ({ error: String(e) }));
  const press = async (k) => {
    await closeScreens();
    await dev.request('dev.key', { key: k });
    await sleep(900);
    return (await dev.request('dev.state')).screen?.class ?? 'none';
  };
  await guide({ reset: true });
  const y = await press('y'), k = await press('k'), b = await press('b');
  const offeredByB = await guide();
  const i = await press('i');
  await closeScreens();
  const keys = `Y ${y}, K ${k}, B ${b}, I ${i}`;
  if (/InboxScreen/.test(y) && /JobsScreen/.test(k) && /ArchitectScreen/.test(b) && !/Architect|Jobs|Inbox/.test(i)) ok('keys apart', keys);
  else fail('keys apart', keys);
  // an Architect before 0.82.0 has no first-build tour (no dev.pr.guide): the keys are checked, the tour part is skipped
  if (offeredByB?.error || !offeredByB?.state) return ok('talk during the tour', `skipped: this Architect has no first-build tour (${JSON.stringify(offeredByB).slice(0, 120)})`);
  // the tour offered (by B's screen with no sites, else by its event), then started
  let g = offeredByB;
  if (!/offered/i.test(JSON.stringify(g))) g = await guide({ event: 'SCREEN_OPENED_NO_SITES' });
  const offered = JSON.stringify(g);
  g = await guide({ press: 'guide:start' });
  const running = JSON.stringify(g);
  await closeScreens();
  let from = logSize();
  await cmd(`/steward talk ${id} what are you doing?`);
  const status = await waitLog(from, new RegExp(`\\[${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] (I am [^\n]*)`), 10_000);
  await cmd(`/steward ui talk ${id}`);
  await sleep(1500);
  from = logSize();
  await dev.request('dev.type', { text: 'hello' });
  await dev.request('dev.key', { key: 'enter' });
  const typed = await waitLog(from, /\] Hello! Tell me what/, 10_000);
  await sleep(800);
  const screen = (await dev.request('dev.state')).screen?.class ?? 'none';
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-tour-talk', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  await closeScreens();
  const after = JSON.stringify(await guide());
  const hudShot = (await dev.request('dev.screenshot', { name: 'e2e-tour-hud', frames: 5, hideHud: false }, { timeoutMs: 120_000 })).path ?? '';
  console.log(`tour: by B ${JSON.stringify(offeredByB).slice(0, 200)} | offered ${offered.slice(0, 200)} | started ${running.slice(0, 200)} | after talk ${after.slice(0, 200)}`);
  if (status && typed && /TalkScreen/.test(screen) && /running/i.test(running)) ok('talk during the tour', `"${status[1].slice(0, 60)}"; the box answered; tour after: ${after.slice(0, 120)}; ${shot}, ${hudShot}`);
  else fail('talk during the tour', `status ${!!status}, box ${!!typed} on ${screen}, tour started ${running.slice(0, 160)}`);
  await guide({ reset: true });
}

/**
 * Talking to the steward (3b): a question it answers itself ($0), then made-up talk answers (no Claude) that put a building and a district in the inbox and
 * note a change; the talk box, with the conversation, in a picture.
 */
async function talk(id) {
  await closeScreens();
  const name = settlements().find((x) => x.id === id)?.name ?? id;
  let from = logSize();
  await cmd(`/steward talk ${id} what are you doing?`);
  const status = await waitLog(from, new RegExp(`\\[${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] (I am [^\n]*)`), 10_000);
  if (status) ok('talk status', status[1]);
  else fail('talk status', logSince(from).slice(-300));
  const answer = (f) => JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', f), 'utf8')).answer);
  const talkFrom = logSize();
  await cmd(`/steward dev talk_answer ${id} ${answer('library.json')}`);
  await cmd(`/steward dev talk_answer ${id} ${answer('creepier.json')}`);
  await cmd(`/steward dev talk_answer ${id} ${answer('harbour.json')}`);
  await sleep(500);
  const st = settlements().find((x) => x.id === id);
  const lib = st?.proposals?.open?.find((p) => p.key.startsWith('asked_'));
  const harbour = st?.proposals?.open?.find((p) => p.key === 'district_E');
  // the change: noted in the history (an Architect without 0b's versionOf), or, with versionOf, a change proposal; here no tavern stands, so the steward
  // asks which building (also right)
  const asked = /Which building do you mean\? I could not tell which one is the tavern/.test(logSince(talkFrom));
  const note = (st?.log ?? []).find((e) => e.kind === 'NOTE' && /Asked to change tavern/.test(e.text)) ?? (asked ? { text: 'asked which building is the tavern' } : null);
  if (lib && /library/i.test(lib.title) && harbour && /harbour/i.test(harbour.title) && note) ok('talk acts', `${lib.title} and ${harbour.title} in the inbox; "${note.text.slice(0, 60)}" noted`);
  else fail('talk acts', `building ${JSON.stringify(lib)}, district ${JSON.stringify(harbour)}, note ${JSON.stringify(note)}`);
  await cmd(`/steward ui talk ${id}`);
  await sleep(1500);
  // said in the box this time: the player's line and the answer, in the picture
  from = logSize();
  await dev.request('dev.type', { text: 'hello' });
  await dev.request('dev.key', { key: 'enter' });
  const typed = await waitLog(from, /\] Hello! Tell me what/, 10_000);
  await sleep(800);
  const screen = (await dev.request('dev.state')).screen?.class ?? 'none';
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-talk', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  if (/TalkScreen/.test(screen) && typed) ok('talk box', `said "hello" in the box, answered; ${shot}`);
  else fail('talk box', `screen ${screen}`);
  await closeScreens();
  // leave the inbox as it was
  if (lib) await cmd(`/steward proposals ${id} decline ${lib.key}`);
  if (harbour) await cmd(`/steward proposals ${id} decline district_E`);
}

/**
 * (UI-PR-S) lab-ui L-0.6's player-ready pass on Steward's screens, for the design check: each screen at 150 % text and GUI scale 4 (the
 * contract's gate), the settlement screen also at GUI 2, its "?" overlay, the map, list and board in the Okabe-Ito palette, and the nameplate
 * with its bubble at 150 %. Set through Architect's DevBridge (dev.gui.scale, dev.pr.textScale, dev.pr.palette, dev.pr.keys), the way its
 * Status tab sets them; everything is put back after (lab_ui.json and options.txt outlive the run). Checks: the overlay opens on F1 and Esc
 * closes it, the screen stays; each screen opened.
 */
async function uiPr(id) {
  const shot = async (name, hideHud = true) => (await dev.request('dev.screenshot', { name, frames: 5, hideHud }, { timeoutMs: 120_000 })).path ?? '';
  const screen = async () => (await dev.request('dev.state')).screen?.class ?? 'none';
  const key = async (k, n = 1) => {
    for (let i = 0; i < n; i++) {
      await dev.request('dev.key', { key: k });
      await sleep(300);
    }
  };
  const opts = (() => { try { return fs.readFileSync(path.join(GAME, 'options.txt'), 'utf8'); } catch { return ''; } })();
  const guiWas = Number(opts.match(/^guiScale:(\d+)/m)?.[1] ?? 0);
  const textWas = (await dev.request('dev.pr.textScale', {})).percent ?? 100;
  const paletteWas = (await dev.request('dev.pr.palette', {})).palette ?? 'standard';
  const shots = [];
  const opened = [];
  try {
    await closeScreens();
    // two buildings of the UI entry for the map and the list (the flows before undid theirs), 14 blocks apart, east of the player
    const me = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)?.slice(1).map(Number);
    if (me) {
      for (const dx of [0, 14]) {
        await cmd(`/tp @p ${me[0] + 30 + dx} ${me[1]} ${me[2]}`);
        await dev.request('dev.waitChunks', { timeoutMs: 30_000 });
        const from = logSize();
        await cmd(`/steward dev place ${id} ${STUB_UI}`);
        await waitLog(from, /dev placed (s\d+)|dev place refused/, 30_000);
      }
      await cmd(`/tp @p ${me[0]} ${me[1]} ${me[2]}`);
      await sleep(1000);
    }
    // the Okabe-Ito map, list and legend (GUI 2, 100 %), and the board's slate in it
    await dev.request('dev.pr.palette', { palette: 'okabe_ito' });
    await dev.request('dev.pr.textScale', { percent: 100 });
    await dev.request('dev.gui.scale', { scale: 2 });
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    shots.push(await shot('pr__settlement_okabe__s2'));
    await closeScreens();
    // the settlement screen at 150 % on GUI 2 and 4, then every screen at 150 % x GUI 4
    await dev.request('dev.pr.palette', { palette: 'standard' });
    await dev.request('dev.pr.textScale', { percent: 150 });
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    shots.push(await shot('pr__settlement_text150__s2'));
    await closeScreens();
    const gui = await dev.request('dev.gui.scale', { scale: 4 });
    await cmd(`/steward view ${id}`);
    await sleep(1500);
    if (/SettlementScreen/.test(await screen())) opened.push('settlement');
    shots.push(await shot('pr__settlement_text150__s4'));
    // the "?" overlay: F1 opens it over the screen, Esc closes it and the screen stays
    const f1 = await dev.request('dev.pr.keys', { press: true });
    await sleep(500);
    shots.push(await shot('pr__settlement_keys_text150__s4'));
    await key('escape');
    const after = await screen();
    if (f1.handled && /SettlementScreen/.test(after)) ok('ui-pr overlay', `F1 opened the "?" overlay on the settlement screen, Esc closed it and the screen stayed (GUI ${gui.guiScale}, ${gui.guiWidth}x${gui.guiHeight})`);
    else fail('ui-pr overlay', `F1 ${JSON.stringify(f1)}; after Esc the screen is ${after}`);
    for (const [n, tab] of [[1, 'history'], [1, 'claim'], [1, 'settings']]) {
      await key('tab', n);
      await sleep(400);
      shots.push(await shot(`pr__settlement_${tab}_text150__s4`));
    }
    await key('tab');
    await key('down');
    await key('enter');
    await sleep(600);
    if (/BuildingScreen/.test(await screen())) opened.push('building');
    shots.push(await shot('pr__building_text150__s4'));
    await closeScreens();
    for (const [what, cls] of [['inbox', 'InboxScreen'], ['talk', 'TalkScreen'], ['describe', 'DescribeScreen'], ['card', 'CardScreen']]) {
      await cmd(`/steward ui ${what} ${id}`);
      await sleep(1500);
      if (new RegExp(cls).test(await screen())) {
        opened.push(what);
        shots.push(await shot(`pr__${what}_text150__s4`));
      }
      await closeScreens();
    }
    // the empty inbox (its words wrap to more lines at 150 %), then the inbox's samples (a build waiting, ideas, a usage limit)
    await cmd('/steward ui sample-empty e2e');
    await sleep(800);
    await dev.request('dev.key', { key: 'y' });
    await sleep(1200);
    if (/InboxScreen/.test(await screen())) shots.push(await shot('pr__inbox_empty_text150__s4'));
    await closeScreens();
    // the inbox's samples (a build waiting, ideas, a usage limit): the fullest rows at 150 % x GUI 4
    await cmd('/steward ui sample e2e');
    await sleep(1500);
    if (/InboxScreen/.test(await screen())) shots.push(await shot('pr__inbox_sample_text150__s4'));
    await closeScreens();
    // (LUI3-S) lab-ui 0.6.2's Okabe-Ito paper dots on the screens: the inbox's samples (the waiting pill's #654600 dot, the ideas' idle dots)
    // and the building (its pill, its history) at 100 % x GUI 2, then at 150 % x GUI 4
    await dev.request('dev.pr.palette', { palette: 'okabe_ito' });
    for (const [pct, s] of [[100, 2], [150, 4]]) {
      await dev.request('dev.pr.textScale', { percent: pct });
      await dev.request('dev.gui.scale', { scale: s });
      await cmd('/steward ui sample e2e');
      await sleep(1500);
      if (/InboxScreen/.test(await screen())) shots.push(await shot(`pr__inbox_sample_okabe_text${pct}__s${s}`));
      await closeScreens();
      await cmd(`/steward view ${id}`);
      await sleep(1500);
      await key('down');
      await key('enter');
      await sleep(600);
      if (/BuildingScreen/.test(await screen())) shots.push(await shot(`pr__building_okabe_text${pct}__s${s}`));
      await closeScreens();
    }
    await dev.request('dev.pr.palette', { palette: 'standard' });
    await dev.request('dev.pr.textScale', { percent: 150 });
    await dev.request('dev.gui.scale', { scale: 4 });
    // (the card opens only for a described settlement; this one is not)
    if (['settlement', 'building', 'inbox', 'talk', 'describe'].every((w) => opened.includes(w))) ok('ui-pr screens', `opened at 150 % x GUI 4: ${opened.join(', ')}`);
    else fail('ui-pr screens', `opened only ${opened.join(', ')}`);
    // the world UI at 150 %: the nameplate with a bubble (the steward answers), and the board's slate in Okabe-Ito
    await dev.request('dev.gui.scale', { scale: guiWas });
    await cmd(`/steward talk ${id} what are you doing?`);
    const r = await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${id},limit=1] Pos`);
    const p = r.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/)?.slice(1).map(Number);
    const mine = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    if (p) {
      await cmd(`/tp @p ${(p[0] + 2).toFixed(1)} ${p[1].toFixed(1)} ${(p[2] + 4).toFixed(1)} facing ${p[0].toFixed(1)} ${(p[1] + 1.8).toFixed(1)} ${p[2].toFixed(1)}`);
      await sleep(1500);
      shots.push(await shot('pr__plate_bubble_text150'));
      // (LUI3-S) the nameplate's dot in lab-ui's Okabe-Ito HUD set
      await dev.request('dev.pr.palette', { palette: 'okabe_ito' });
      await sleep(800);
      shots.push(await shot('pr__plate_bubble_okabe_text150'));
      await dev.request('dev.pr.palette', { palette: 'standard' });
    }
    if (mine) {
      const [px, py, pz] = mine.slice(1).map((n) => Math.floor(Number(n)));
      await cmd(`/tp @p ${mine[1]} ${mine[2]} ${mine[3]}`);
      await dev.request('dev.pr.palette', { palette: 'okabe_ito' });
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} steward_mc:settlement_board[facing=south]`);
      await cmd(`/tp @p ${px + 0.5} ${py} ${pz + 3.5} facing ${px + 0.5} ${py + 1.2} ${pz - 2.6}`);
      await sleep(2500);
      shots.push(await shot('pr__board_okabe_text150'));
      await cmd(`/setblock ${px} ${py + 1} ${pz - 3} minecraft:air`);
      await cmd(`/tp @p ${mine[1]} ${mine[2]} ${mine[3]}`);
    }
  } finally {
    await closeScreens();
    await dev.request('dev.pr.palette', { palette: paletteWas }).catch(() => {});
    await dev.request('dev.pr.textScale', { percent: textWas }).catch(() => {});
    await dev.request('dev.gui.scale', { scale: guiWas }).catch(() => {});
  }
  ok('ui-pr shots', shots.filter(Boolean).map((f) => path.basename(f)).join(' '));
}

/** A world from before the steward entity: its mannequin stewards become steward_mc:steward when their chunks load. */
async function migratedSteward() {
  const first = settlements()[0];
  if (!first) return;
  await cmd(`/tp @p ${first.claim.centerX} 100 ${first.claim.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  let found = '';
  for (let i = 0; i < 10 && !/Steward/.test(found); i++) {
    await sleep(1000);
    found = await cmd(`/data get entity @e[type=steward_mc:steward,tag=steward_mc.settlement.${first.id},limit=1] CustomName`);
  }
  const old = await cmd(`/data get entity @e[type=minecraft:mannequin,tag=steward_mc.settlement.${first.id},limit=1] CustomName`);
  if (/Steward/.test(found) && !/Steward/.test(old)) ok('steward migrated', `${first.id}: a steward_mc:steward, no mannequin`);
  else fail('steward migrated', `new: ${found || 'none'}; old: ${old || 'none'}`);
}

/**
 * (Architect 0.64.1 HF: the stockpile save) A normal save and stop changes nothing: each settlement's stockpile (its stock and ledger) and the player's
 * inventory read the same after the client quits and comes back. Read at the first crate, its chunks loaded, before and after.
 */
async function stockSaveFlow() {
  const read = async () => {
    const out = {};
    for (const st of settlements()) {
      const owner = `steward_mc:settlement/${st.id}`;
      const r = await dev.request('dev.stockpile.state', { owner }, { timeoutMs: 60_000 }).catch(() => null);
      const sp = r?.stockpile;
      if (!sp || !(sp.crates ?? []).length) continue;
      out[st.id] = { owner, at: sp.crates[0].pos ?? sp.crates[0], stock: sp.stock ?? null, ledger: sp.ledger ?? null };
    }
    return out;
  };
  const audit = async (owner) => {
    const a = await dev.request('dev.stockpile.audit', { owner }, { timeoutMs: 60_000 }).catch(() => null);
    return a ? JSON.stringify(a.inventory ?? a.player ?? a.playerInventory ?? null) : null;
  };
  const before = await read();
  const ids = Object.keys(before);
  if (!ids.length) return fail('stock save', 'no settlement has a stockpile (supplied-plan first)');
  const first = before[ids[0]];
  const at = Array.isArray(first.at) ? first.at : [first.at?.x, first.at?.y, first.at?.z];
  await cmd(`/tp @p ${at[0]} ${Number(at[1]) + 2} ${Number(at[2]) + 2}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const b = await read();
  const invB = await audit(first.owner);
  // dev.quit saves on stop (/save-all is dedicated-only: Unknown on this integrated server, it saved nothing)
  await quit();
  launch();
  await connect();
  await dev.request('dev.waitChunks', { timeoutMs: 120_000 });
  const a = await read();
  const invA = await audit(first.owner);
  // every ledger member and stock item compared exactly (Architect 0.79.0 fixed DR2-DOUBLE: no empty pendingCredit record goes at a start)
  const diffs = Object.keys(b).filter((id) => JSON.stringify(b[id].stock) !== JSON.stringify(a[id]?.stock) || JSON.stringify(b[id].ledger) !== JSON.stringify(a[id]?.ledger));
  // what moved, said with a failure: each changed stockpile's ledger members and stock items
  const moved = diffs.map((id) => {
    const lb = b[id].ledger ?? {}, la = a[id]?.ledger ?? {};
    const members = [...new Set([...Object.keys(lb), ...Object.keys(la)])].filter((k) => JSON.stringify(lb[k]) !== JSON.stringify(la[k]));
    const items = [...new Set([...Object.keys(b[id].stock ?? {}), ...Object.keys(a[id]?.stock ?? {})])].filter((k) => (b[id].stock?.[k] ?? 0) !== (a[id]?.stock?.[k] ?? 0))
      .map((k) => `${k} ${b[id].stock?.[k] ?? 0}->${a[id]?.stock?.[k] ?? 0}`);
    return `${id}: ledger ${members.map((k) => `${k} ${JSON.stringify(lb[k] ?? null).slice(0, 200)} -> ${JSON.stringify(la[k] ?? null).slice(0, 200)}`).join('; ') || 'same'}; stock ${items.join(', ') || 'same'}`;
  });
  if (!diffs.length && invB === invA && invB !== null) ok('stock save', `${Object.keys(b).length} stockpile(s) and the player's inventory unchanged across a save and stop`);
  else fail('stock save', `changed ${moved.join(' | ') || 'none'}; inventory same ${invB === invA} (${String(invB).slice(0, 80)})`);
}

async function restartRestore() {
  const uuid = await playerUuid();
  await quit();
  const tpl = fs.readFileSync(path.join(ROOT, 'tools', 'e2e', 'restore-build.json'), 'utf8').replaceAll('__SETTLEMENT__', 'e2e_restore').replaceAll('__GROUP__', 'grp_e2e_missing')
    .replaceAll('00000000-0000-0000-0000-000000000042', uuid);
  fs.writeFileSync(path.join(WORLD, 'steward-builds.json'), tpl);
  launch();
  await connect();
  const m = await waitLog(0, /resume e2e_restore: phase (\w+)[^\n]*-> (\w+)/, 30_000);
  if (m && m[2] === 'REREAD_GROUP' && /lost track of|interrupted/.test(logSince(0))) ok('restart', `restored at ${m[1]}, re-read, reported interrupted`);
  else fail('restart', m ? m[0] : 'no resume line');
  const said = await cmd('/steward cancel e2e_restore');
  // the group is gone at Architect, so the cancel confirms at once; allow a moment for the save
  let left = -1;
  for (let i = 0; i < 5 && left !== 0; i++) {
    if (i > 0) await sleep(1000);
    left = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.length;
  }
  if (left === 0) ok('cancel', 'the restored build is dropped');
  else fail('cancel', `${left} builds left (${said})`);
}

/**
 * A settlement on Architect's flat village (slice V, 0.16): a Patron card on flat ground plans a village (its lots, lanes, square and props), its buildings
 * are designed as ever, the village is realised as one region (its street road:street_*), logged under the region, and undone whole.
 */
async function villageFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 6000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  // the flat village from the card, not the settlement's composed plan (planBuildFlow builds from a plan)
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'V Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('village', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  const planned = await waitLog(from, /Laying out the village[^\n]*/, 60_000);
  const built = await buildThrough(id, from, 'village');
  if (!built) return;
  const st = settlements().find((x) => x.id === id);
  const placedOp = (st?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = placedOp?.siteGroup;
  if (planned && /^region:/.test(region ?? '') && built.placed > 0 && placedOp.outcome === 'DONE') ok('village', `${built.steps.join(' > ')} > ${built.placed} placed on Architect's flat village (${region}, ${placedOp.siteIds.length} sites)`);
  else return fail('village', `planned ${!!planned}, history ${JSON.stringify(placedOp)?.slice(0, 160)}`);
  // its buildings carry Steward's tags (Architect 1.14 C19): the history names each by its role from the card, not Architect's lot id
  const roles = (placedOp.changes ?? []).map((c) => c.lot).filter(Boolean);
  if (roles.length === built.placed && roles.every((r) => !/_\d+$/.test(r))) ok('village tags', roles.join(', '));
  else fail('village tags', JSON.stringify(placedOp.changes ?? []).slice(0, 200));
  // its street is a town street to Steward (additions and districts work on it)
  const street = await cmd(`/steward dev site ${placedOp.siteIds.find((x) => /^r/.test(x)) ?? 'none'}`);
  if (/stands \(road\)/.test(street)) ok('village street', street);
  else fail('village street', street);
  // a picture of it
  await cmd('/gamemode spectator');
  await cmd('/time set noon');
  await cmd(`/tp @p ${st.claim.centerX - 30} 110 ${st.claim.centerZ + 40} facing ${st.claim.centerX} 64 ${st.claim.centerZ}`);
  await sleep(3000);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-village', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await cmd('/gamemode creative');
  ok('village picture', shot);
  await cmd(`/steward undo ${id}`);
  // the region removed whole: the history says so, and the village's street is gone with its buildings
  let last = null;
  for (let i = 0; i < 60 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const streetLeft = await cmd(`/steward dev site ${placedOp.siteIds.find((x) => /^r/.test(x)) ?? 'none'}`);
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placedOp.siteIds.length && /is gone/.test(streetLeft)) {
    ok('village undo', `${last.text} (${last.siteIds.length} sites); ${streetLeft}`);
  } else fail('village undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placedOp.siteIds.length} sites), ${streetLeft}`);
}

/**
 * (slice VSR) A flat village left by no build and no history entry across a restart: built, the game stopped, its entry taken out (as a history that
 * could not be saved leaves it). At the world start the sweep takes it up once: one "held by no build" line, one entry logged under its region, one
 * removal, and its street gone with the rest.
 */
async function villageOrphanFlow() {
  const label = 'village orphan';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 75000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Orphan Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  const built = await buildThrough(id, from, label);
  if (!built) return;
  const placedOp = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const group = placedOp?.siteGroup ?? '';
  if (!/^region:/.test(group)) return fail(label, `no village entry: ${JSON.stringify(placedOp)?.slice(0, 160)}`);
  const region = group.slice('region:'.length);
  // (the removal can take minutes under load: 4 min in the first run)
  // the build has ended (no build holds it), then the game stops and the entry is taken out
  const bf = path.join(WORLD, 'steward-builds.json');
  const heldBy = () => (fs.existsSync(bf) ? JSON.parse(fs.readFileSync(bf, 'utf8')).builds.filter((b) => b.settlementId === id).length : 0);
  for (let i = 0; i < 60 && heldBy() > 0; i++) await sleep(1000);
  // the player stays in the village across the restart (they come back where they left): Architect would hold its removal while they stand in it
  const claim = settlements().find((x) => x.id === id).claim;
  // (from above: a creative player falls to the ground unhurt)
  await cmd(`/tp @p ${claim.centerX + 0.5} 100 ${claim.centerZ + 0.5}`);
  await sleep(6000);
  await quit();
  const heldBuilds = heldBy();
  editSettlement(id, (st) => { st.log = st.log.filter((e) => e.siteGroup !== group); });
  launch();
  await connect();
  const esc = region.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // while they stand in it: not asked (no take-up line), so Architect holds nothing and the region is not REMOVING (the settlement not busy for it)
  const waits = await waitLog(0, new RegExp(`village region ${esc} of ${id} waits: a player stands in it`), 120_000);
  await sleep(15_000);
  const early = new RegExp(`village region ${esc} of ${id} is held by no build`).test(logSince(0));
  const held = await dev.request('dev.region.state', { region }).catch(() => null);
  const heldState = held?.view?.state ?? held?.state;
  if (waits && !early && heldState && heldState !== 'REMOVING') ok(`${label} player in it`, `${region} ${heldState} while the player stands in it: not asked, nothing held`);
  else fail(`${label} player in it`, `waits line ${!!waits}; asked early ${early}; region ${heldState}`);
  // they leave (just outside the claim, its ground still loaded): the 10 s tick takes it up
  await cmd(`/tp @p ${claim.centerX} 80 ${claim.centerZ + 170}`);
  const swept = await waitLog(0, new RegExp(`village region ${esc} of ${id} is held by no build and no history entry`), 120_000);
  const removed = await entryUntil(id, (e) => e.kind === 'PROJECT_REMOVED' && (placedOp.siteIds ?? []).every((x) => (e.siteIds ?? []).includes(x)), 600);
  // the region taken up whole: its street is gone with its buildings
  const streetLeft = await cmd(`/steward dev site ${placedOp.siteIds.find((x) => /^r/.test(x)) ?? placedOp.siteIds[0]}`);
  // give a second take-up the time to show, then count
  await sleep(15_000);
  const log = settlements().find((x) => x.id === id)?.log ?? [];
  const placedN = log.filter((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === group).length;
  const removedN = log.filter((e) => e.kind === 'PROJECT_REMOVED' && (e.siteIds ?? []).some((x) => (placedOp.siteIds ?? []).includes(x))).length;
  const lines = (logSince(0).match(new RegExp(`village region ${esc} of ${id} is held by no build`, 'g')) ?? []).length;
  if (heldBuilds === 0 && swept && removed && placedN === 1 && removedN === 1 && lines === 1 && /is gone/.test(streetLeft)) {
    ok(label, `${region}'s entry gone across a restart, no build holding it: taken up once at the world start (1 line, 1 entry, 1 removal of ${removed.siteIds.length} sites): ${removed.text}`);
  } else fail(label, `builds holding it ${heldBuilds}; swept ${!!swept} (${lines} lines); placed ${placedN}; removed ${removedN}; street ${streetLeft}; ${chatTail(0)}`);
}

/**
 * (docs/LAND.md, Architect LC) The steward sees what changed in its town: a flat village is built and looked over (nothing changed); then a player
 * breaks two cells of one building and refills one with cobblestone (Architect's PT: dev.pt.breaks and dev.pt.uses, so the cobblestone carries a
 * player's record). Looked over again, the steward names that building, 1 block broken or changed and 1 placed by a player, and nothing else; the
 * inbox holds one LAND row (a screenshot); "what changed?" said to the steward answers the same, $0; "Got it" clears the row.
 */
async function landFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 63000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Lookout Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet to keep an eye on`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('land', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 4 30`);
  const built = await buildThrough(id, from, 'land town');
  if (!built) return;
  const st = settlements().find((x) => x.id === id);
  const placedOp = (st?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = /^region:(.+)$/.exec(placedOp?.siteGroup ?? '')?.[1];
  if (!region) return fail('land', `the town is not a region: ${placedOp?.siteGroup}`);
  // stand in the town (its chunks loaded; an automatic look may run too)
  await cmd(`/tp @p ${st.claim.centerX} 120 ${st.claim.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await sleep(2000);
  const name = st.name;
  const said = (re) => new RegExp(`\\[${name}\\] ${re}`);
  from = logSize();
  await cmd(`/steward check ${id}`);
  // an automatic look of the new town may be running, or have just ended (LandChecks.AGAIN_MS, 3 s): asked again once it is done
  if (await waitLog(from, /looking over the land already|I just looked over [^\n]*ask me again in a moment/, 3000)) {
    await sleep(5000);
    from = logSize();
    await cmd(`/steward check ${id}`);
  }
  const fresh = await waitLog(from, said('(I found nothing[^\\n]*|I looked over[^\\n]*|I couldn.t[^\\n]*)'), 120_000);
  if (fresh && /I found nothing broken or changed in what we built in /.test(fresh[1])) ok('land fresh', fresh[1]);
  else return fail('land fresh', `${fresh?.[1] ?? 'no answer'}; ${logSince(from).split('\n').filter((l) => /land check|\[CHAT\]/.test(l)).slice(-6).join(' / ')}`);
  // a building of the town and two of its solid cells (the roof in its middle columns)
  const b = (placedOp.changes ?? []).find((c) => c.lot && c.siteId);
  if (!b) return fail('land', `no building in ${JSON.stringify(placedOp.changes ?? []).slice(0, 160)}`);
  const solid = (await cmd(`/steward dev solid ${b.siteId}`)).match(/-?\d+,-?\d+,-?\d+/g) ?? [];
  if (solid.length < 2) return fail('land', `no two solid cells of ${b.siteId}: ${solid.join(' ')}`);
  const [c1, c2] = solid.slice(0, 2).map((t) => t.split(',').map(Number));
  const br = await dev.call('dev.pt.breaks', { at: [c1, c2], placer: 'LandAlex' }, { timeoutMs: 120_000 });
  const uses = (await dev.call('dev.pt.uses', { ops: [{ item: 'minecraft:cobblestone', at: c2, placer: 'LandAlex' }] }, { timeoutMs: 120_000 })).results ?? [];
  await sleep(2000);
  if (br.broken === 2 && uses[0]?.tracked) ok('land damage', `a player broke ${c1.join(',')} and ${c2.join(',')} of ${b.lot} (${b.siteId}) and put cobblestone back at the second`);
  else return fail('land damage', `broken ${br.broken}, use ${JSON.stringify(uses[0] ?? {}).slice(0, 160)}`);
  // Architect's own report, for the record
  await sleep(3500); // the steward's 3 s between looks
  const lc = await dev.call('dev.region.landCheck', { region }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  const lotRow = (lc.lots ?? []).find((l) => l.siteId === b.siteId);
  const others = [...(lc.lots ?? []).filter((l) => l.siteId !== b.siteId && l.changed + l.playerPlaced > 0), ...(lc.parts ?? []).filter((p) => p.removed + p.changed + p.playerPlaced > 0)];
  console.log(`land: Architect's report: ${JSON.stringify({ lot: lotRow, others, unloaded: lc.unloaded, refused: lc.refused })}`);
  from = logSize();
  await cmd(`/steward check ${id}`);
  const seen = await waitLog(from, said('(I looked over[^\\n]*|I found nothing[^\\n]*|I couldn.t[^\\n]*)'), 120_000);
  await sleep(1000);
  const lines = logSince(from).split('\n').map((l) => l.match(said('(.*)'))?.[1]).filter((l) => l && !/^Let me look/.test(l));
  const role = String(b.lot).replace(/_/g, ' ');
  const want = `The ${role}: 1 block broken or changed, 1 placed by a player.`;
  if (seen && /broken or changed/.test(seen[1]) && lines.includes(want) && lines.length === 2) ok('land seen', lines.join(' / '));
  else fail('land seen', `${lines.join(' / ')} (wanted "${want}" alone; Architect: ${JSON.stringify({ lot: lotRow, others }).slice(0, 300)})`);
  // the inbox: one LAND row, needing no one
  await cmd(`/steward ui inbox ${id}`);
  await sleep(1500);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-land-inbox', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  const screen = JSON.stringify((await dev.request('dev.state')).screen ?? '');
  await closeScreens();
  if (/InboxScreen/.test(screen)) ok('land inbox', shot);
  else fail('land inbox', screen.slice(0, 120));
  // talking: "what changed?" is answered by the steward itself, no talk job
  await sleep(3500);
  from = logSize();
  await cmd(`/steward talk ${id} what changed?`);
  const talk = await waitLog(from, said('(I looked over[^\\n]*)'), 120_000);
  const job = /talk job|Let me think about that/.test(logSince(from));
  if (talk && talk[1].includes(want) && !job) ok('land talk', talk[1]);
  else fail('land talk', `${talk?.[1] ?? 'no answer'}; talk job ${job}`);
  // "Got it": the row goes
  const gone = await cmd(`/steward check ${id} dismiss`);
  const again = await cmd(`/steward check ${id} dismiss`);
  if (/Noted/.test(gone) && /Nothing to dismiss/.test(again)) ok('land dismiss', `${gone} then ${again}`);
  else fail('land dismiss', `${gone} then ${again}`);
  await cmd(`/steward undo ${id}`);
}

/**
 * (docs/GROWTH.md, slice A) A region town grows through Architect's revisions: a flat village is built, a library the steward was asked for is accepted,
 * and the addition is planned as a revision of the town (Steward's keys and tags, lots renamed to the build's own ids), realised into it, logged under
 * revision:<region>:<rid> with no street piece of Steward's beside it. Undone, only the revision goes (undoRevision): the town's ground is as before the
 * growth, cell for cell, and the town still stands; a second undo takes the town itself.
 */
async function growthFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 27000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Growing Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet that will grow`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('growth', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 4 30`);
  const town = await buildThrough(id, from, 'growth town');
  if (!town) return;
  const st0 = settlements().find((x) => x.id === id);
  const founding = (st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = /^region:(.+)$/.exec(founding?.siteGroup ?? '')?.[1];
  if (!region) return fail('growth', `the town is not a region: ${founding?.siteGroup}`);
  const claim = st0.claim;
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `growth-town-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  // asked for a library in talk, accepted: an addition with no district
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer)}`);
  await cmd(`/steward talk ${id} we need a library for the scholars`);
  let lib = null;
  for (let i = 0; i < 60 && !lib; i++) {
    await sleep(1000);
    lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_')) ?? null;
  }
  if (!lib) return fail('growth', 'no library proposal');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${lib.key}`);
  const planned = await waitLog(from, /The town grows: Architect finds room[^\n]*/, 120_000);
  const grew = await buildThrough(id, from, 'growth');
  if (!grew) return;
  const st1 = settlements().find((x) => x.id === id);
  const op = (st1?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const m = /^revision:(.+):(\d+)$/.exec(op?.siteGroup ?? '');
  const v = await dev.request('dev.region.state', { region }).catch(() => null);
  const rv = v?.view ?? v ?? {};
  const rev = (rv.revisions ?? []).find((r) => String(r.rid) === m?.[2]);
  // its sites: the revision's own, under the build's tags; no street piece of Steward's (street, street#n) among them
  const sites = [];
  for (const sid of op?.siteIds ?? []) sites.push(await cmd(`/steward dev site ${sid}`));
  const streetPiece = sites.some((t) => /\bstreet(#\d+)?\b/.test(t) && !/road:street_/.test(t));
  if (planned && m && m[1] === region && rev && grew.placed >= 1 && !streetPiece && (op.siteIds ?? []).every((sid) => (rev.sites ?? []).includes(sid))) {
    ok('growth', `${grew.steps.join(' > ')} > ${grew.placed} placed as revision ${m[2]} of ${region} (${rev.state}, ${op.siteIds.length} sites, lots ${(rev.lotsAdded ?? []).join(', ')})`);
  } else return fail('growth', `planned ${!!planned}; entry ${op?.siteGroup}; revision ${JSON.stringify(rev)?.slice(0, 200)}; street piece ${streetPiece}`);
  // the lots carry the build's own ids (never a repeat of the town's library_1 or house_1)
  if ((rev.lotsAdded ?? []).length && rev.lotsAdded.every((l) => /^g[a-z0-9]+_\d+$/.test(l))) ok('growth lot ids', rev.lotsAdded.join(', '));
  else fail('growth lot ids', JSON.stringify(rev.lotsAdded));
  // the town is still the settlement's town (the founding entry names it)
  const still = (st1.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === `region:${region}`).length === 1;
  if (still && rv.state === 'PLACED') ok('growth town', `${region} ${rv.state}, position ${rv.position}`);
  else fail('growth town', `${rv.state}, founding entries ${still}`);
  // undone: only the revision goes, the town's ground as before the growth
  from = logSize();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const v2 = await dev.request('dev.region.state', { region }).catch(() => null);
  const after = v2?.view ?? v2 ?? {};
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  const undoneRev = (after.revisions ?? []).find((r) => String(r.rid) === m[2]);
  if (last?.kind === 'PROJECT_REMOVED' && undoneRev?.state === 'UNDONE' && after.state === 'PLACED' && after.position === 0 && off.length === 0) {
    ok('growth undo', `${last.text}; revision ${m[2]} UNDONE, ${region} PLACED at position 0, the ground as before the growth (0 cells differ)`);
  } else fail('growth undo', `last ${last?.kind}; revision ${undoneRev?.state}; town ${after.state} at ${after.position}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}; ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-2).join(' | ')}`);
  // (GE) a re-plan after parent_moved with a restart mid-realise, then a growth realised for a build the world lost (the sweep)
  await growthReplan(id, region, claim);
  await growthRestartRealise(id, region, claim);
  await growthOrphan(id, region, claim);
  // then the town itself
  const v3 = await dev.request('dev.region.state', { region }).catch(() => null);
  const pre = v3?.view ?? v3 ?? {};
  // clear of the town (Architect waits for a player in a box it restores)
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  const said = await cmd(`/steward undo ${id}`);
  // logged as the town's removal (its founding entry's sites), as villageFlow's undo
  let gone = null;
  for (let i = 0; i < 300 && !gone; i++) {
    await sleep(1000);
    const e = settlements().find((x) => x.id === id)?.log.at(-1);
    if (e?.kind === 'PROJECT_REMOVED' && (e.siteIds ?? []).length === founding.siteIds.length && founding.siteIds.every((x) => e.siteIds.includes(x))) gone = e;
  }
  if (gone) ok('growth town undo', `${gone.text}: the town itself, once its growth was undone`);
  else fail('growth town undo', `${said}; the town was ${pre.state}, busy ${pre.busy}, revisions ${JSON.stringify((pre.revisions ?? []).map((r) => [r.rid, r.state]))}`);
}

/**
 * (GE, Growth B) A change to one of an adopted town's founding buildings (in the region now): asked in talk, designed as its next version, updated and
 * reverted to version 1; the ground as before the update afterwards.
 */
async function adoptedUpdate(id, founding, box) {
  const label = 'adopt update revert';
  const roles = { smokehouse: 'smokehouse', net_loft: 'net loft', bait_shop: 'bait shop', lookout: 'lookout', fisher: "fisher's hut" };
  const lots = (founding.changes ?? []).map((c) => String(c.lot ?? ''));
  const hit = Object.keys(roles).find((k) => lots.some((l) => l.includes(k)));
  const target = roles[hit ?? 'smokehouse'];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `adopt-update-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  const change = { reply: `A change to the ${target}: it is in the inbox.`, intent: 'change', change: { target, request: 'Add a covered porch on its south side.' } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(change)}`);
  await cmd(`/steward talk ${id} give the ${target} a porch`);
  let cp = null;
  for (let i = 0; i < 60 && !cp; i++) {
    await sleep(1000);
    cp = settlements().find((x) => x.id === id)?.proposals?.open?.find((q) => q.key.startsWith('change_')) ?? null;
  }
  if (!cp) return fail(label, `no change proposal for the ${target} (lots ${lots.join(', ')})`);
  let from = logSize();
  await cmd(`/steward proposals ${id} accept ${cp.key}`);
  const designed = await waitLog(from, /The change to [^\n]* is designed/, 300_000);
  await cmd('/steward updates');
  await sleep(3000);
  from = logSize();
  await cmd(`/steward update ${id} ${cp.changeSite}`);
  const updated = await waitLog(from, /Updated [^\n]* to version (\d+)/, 120_000);
  // the player steps out of the town first (as before every undo here): Architect refuses a revert while a player stands in or next to the site's
  // restore box (PLAYER_IN_BOX: the update's south porch can reach the claim's centre, where the player stands), and then nothing is reverted
  // (back to the very spot afterwards, so the rest of the flow runs from where it always has)
  const pos = (await cmd('/data get entity @p Pos')).match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
  await cmd(`/tp @p ${Math.round((box[0] + box[3]) / 2)} ~ ${box[2] - 24}`);
  from = logSize();
  await cmd(`/steward revert ${id} ${cp.changeSite} 1`);
  const reverted = await waitLog(from, /Reverted [^\n]* to version 1/, 120_000);
  if (pos) await cmd(`/tp @p ${pos[1]} ${pos[2]} ${pos[3]}`);
  const site = await cmd(`/steward dev site ${cp.changeSite}`);
  const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  const inFounding = (founding.siteIds ?? []).includes(cp.changeSite);
  if (designed && updated && reverted && inFounding && off.length === 0) ok(label, `the ${target} (${cp.changeSite}, adopted): designed, updated to v${updated[1]}, reverted to v1; the ground as before (0 cells differ); ${site.slice(0, 80)}`);
  else fail(label, `site ${cp.changeSite} founding ${inFounding}; designed ${!!designed}, updated ${!!updated}, reverted ${!!reverted}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}; ${chatTail(from)}`);
}

/**
 * (docs/GROWTH.md, slice B) A street town (Steward's own street and lots) is taken on as one Architect region at its first addition: the adoption
 * writes nothing, its receipt names the region, and the library grows it by a revision. Undone: the growth (undoRevision), then the adoption (un-adopt:
 * every site back in its own build, nothing removed), then the founding build as before; the ground as before the town at the end.
 */
async function adoptFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 33000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  // Steward's own street for the first build (a street town, as every settlement built before regions)
  await cmd(`/steward dev layout ${id} legacy`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Old Street Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} an old street town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('adopt', 'no card');
  await closeScreens();
  await clearAnimals();
  const st0 = settlements().find((x) => x.id === id);
  const claim = st0.claim;
  const box = [claim.centerX - claim.radius - 16, 40, claim.centerZ - claim.radius - 16, claim.centerX + claim.radius + 16, 160, claim.centerZ + claim.radius + 16];
  const snap0 = path.join(ROOT, 'artifacts', 'e2e', `adopt-before-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap0 }, { timeoutMs: 1_800_000 });
  from = logSize();
  await cmd(`/steward start ${id} 4 30`);
  const town = await buildThrough(id, from, 'adopt town');
  if (!town) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^region:/.test(founding.siteGroup ?? '')) return fail('adopt', `not a street town: ${founding?.siteGroup}`);
  // (GE) a restart with an adoption asked but never answered (its intent saved, Architect with no record of it): the world-start reconcile closes it as
  // not adopted, and the next addition adopts the town under a new key
  {
    await quit();
    const f = path.join(WORLD, 'steward-settlements.json');
    const all = JSON.parse(fs.readFileSync(f, 'utf8'));
    const st = all.settlements.find((x) => x.id === id);
    const key = `steward.b${Date.now()}.adopt`;
    const base = st.log.find((e) => e.op === founding.op) ?? founding;
    st.log.push({ ...base, at: Date.now(), kind: 'TOWN_ADOPTED', text: 'Taking the town on as one region (Architect), to grow it', siteGroup: `adopt:${key}`,
      op: `op_e2e_${Date.now() % 100000}`, outcome: 'PARTIAL' });
    fs.writeFileSync(f, JSON.stringify(all));
    launch();
    await connect();
    const closed = await waitLog(0, new RegExp(`${id}: the adoption ${key.replaceAll('.', '\\.')} closed at the reconcile: NOT_ADOPTED`), 60_000);
    const rel = await entryUntil(id, (e) => e.kind === 'TOWN_RELEASED' && e.siteGroup === `adopt:${key}`, 30);
    if (closed && rel) ok('adopt restart', `an unanswered adoption (${key}) closed at the world start: ${rel.text}`);
    else fail('adopt restart', `reconcile line ${!!closed}; release ${!!rel}; ${chatTail(0)}`);
  }
  // the next addition may take the town on as a region
  await cmd(`/steward dev layout ${id} plan`);
  const snap1 = path.join(ROOT, 'artifacts', 'e2e', `adopt-town-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap1 }, { timeoutMs: 1_800_000 });
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer)}`);
  await cmd(`/steward talk ${id} we need a library for the scholars`);
  let lib = null;
  for (let i = 0; i < 60 && !lib; i++) {
    await sleep(1000);
    lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_')) ?? null;
  }
  if (!lib) return fail('adopt', 'no library proposal');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${lib.key}`);
  const grew = await buildThrough(id, from, 'adopt growth');
  if (!grew) return;
  const log1 = settlements().find((x) => x.id === id)?.log ?? [];
  const receipt = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
  const intent = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^adopt:/.test(e.siteGroup ?? '')).at(-1);
  const region = receipt?.siteGroup?.slice('region:'.length);
  const growth = log1.filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const v = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
  const rv = v?.view ?? v ?? {};
  const inRegion = (founding.siteIds ?? []).filter((x) => (receipt?.siteIds ?? []).includes(x)).length;
  if (intent && receipt && region && growth?.siteGroup === `revision:${region}:1` && rv.state === 'PLACED' && inRegion > 0) {
    ok('adopt', `the street town taken on as ${region} (${receipt.siteIds.length} sites, ${inRegion} of the founding build's), grown by revision 1 (${growth.siteIds.length} sites)`);
  } else return fail('adopt', `intent ${!!intent}; receipt ${receipt?.siteGroup}; growth ${growth?.siteGroup}; region ${rv.state}`);
  // (GE) an update and a revert of one of the adopted (founding) buildings, inside the region: the ground as before the update after the revert
  await adoptedUpdate(id, founding, box);
  // (GE) an addition that needs the street extended: the frontage filled first with dev pad lots, each plan read before it is realised (its
  // ir.json's revision.grow.extension): the first that would extend the street is not realised, so the extension's room is left; the next addition
  // has no frontage and is planned under vgrow2 (prefer extend). Undone head first, then the dev pads, then the first growth below.
  let growths = 1;
  {
    const label = 'adopt street extended';
    const fill = [], refusals = [];
    const prog = (await regionView(region)).program ?? 'plan_v0';
    for (let round = 0, n = 3; round < 24 && n >= 1; round++) {
      const b = `e2efill${Date.now() % 100000}`;
      const lots = Array.from({ length: n }, (_, k) => ({ id: `${b}_p${k + 1}`, type: 'house', size: [9, 9] }));
      const pl = await dev.request('dev.rv.plan', { region, program: prog, params: { grow: { lots, prefer: 'frontage' } }, opKey: `e2e.${b}.plan` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
      if (!pl?.planId) { refusals.push(`${n}: ${String(pl?.refused ?? JSON.stringify(pl)).slice(0, 90)}`); if (/NO_ROOM|REGION_LIMIT/.test(String(pl?.refused ?? ''))) n = Math.floor(n / 2); else await sleep(5000); continue; }
      let extends_ = true;
      try { extends_ = !!planIr(pl.planId).revision?.grow?.extension; } catch (e) { refusals.push(`ir: ${e}`); }
      // this one would take the street's extension: not realised; fewer lots, or the frontage is full
      if (extends_) { if (n > 1) { n = 1; continue; } break; }
      const r = await dev.request('dev.region.realise', { planId: pl.planId, opKey: `e2e.${b}.realise` }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
      if (r?.refused) { refusals.push(`realise: ${String(r.refused).slice(0, 90)}`); break; }
      const head = ((await regionView(region)).revisions ?? []).filter((x) => x.state !== 'UNDONE').sort((x, y) => y.rid - x.rid)[0];
      if (head) fill.push(await revisionUntil(region, head.rid, ['PLACED', 'PARTIAL']) ?? head);
    }
    console.log(`(${label}: ${fill.length} frontage pad revision(s); ${refusals.join(' | ')})`);
    const q = await askBuilding(id, 'reading room');
    let g = null, under = null, f2 = logSize();
    if (q) {
      await clearAnimals();
      f2 = logSize();
      await cmd(`/steward proposals ${id} accept ${q.key}`);
      g = await buildThrough(id, f2, `${label} growth`);
      under = logSince(f2).match(/growth \S+ of \S+: plan \S+ under (vgrow\d?)/)?.[1];
    }
    const e2 = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const m2 = /^revision:(.+):(\d+)$/.exec(e2?.siteGroup ?? '');
    const r2 = ((await regionView(region)).revisions ?? []).find((r) => String(r.rid) === m2?.[2]);
    const grewNow = !!g && m2?.[1] === region && (!fill.length || Number(m2[2]) > Number(fill.at(-1).rid));
    // the street extended: the revision's own plan names an extension (a new road off the street's end) holding Steward's lot (Architect extends
    // within the frontage-first plan, vgrow, when the frontage has no room; vgrow2 only after a NO_ROOM)
    let ext = null;
    try { ext = r2?.planId ? planIr(r2.planId).revision?.grow?.extension ?? null : null; } catch { /* no plan file */ }
    const holds = !!ext && (r2?.lotsAdded ?? []).some((l) => (ext.lots ?? []).includes(l));
    if (grewNow && holds && /^(PLACED|PARTIAL)$/.test(r2?.state ?? '')) ok(label, `the frontage filled by ${fill.length} dev pad revision(s); the reading room's revision ${m2[2]} (${r2.state}, under ${under}) extends ${ext.along} by ${ext.road} for ${ext.lots.join(', ')}`);
    else if (!results.some((r) => !r.ok && r.check === `${label} growth`)) fail(label, `fill ${fill.length}; proposal ${!!q}; built ${!!g}; under ${under}; entry ${e2?.siteGroup}; revision ${r2?.state}; extension ${JSON.stringify(ext)?.slice(0, 160)}`);
    if (grewNow) await undoOnce(id, claim);
    if (fill.length) {
      await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
      const u = await dev.request('dev.rv.undo', { region, toPosition: Math.min(...fill.map((x) => x.position)) - 1, actor: 'steward' }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
      if (u?.refused) fail(`${label} undo`, `the dev pads not undone: ${u.refused}`);
    }
  }
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  // 1: the growths, head first
  let last = null;
  for (let k = 0; k < growths; k++) last = await undoOnce(id, claim);
  const d1 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap1 }, { timeoutMs: 1_800_000 });
  const off1 = (d1.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  if (last?.kind === 'PROJECT_REMOVED' && off1.length === 0) ok('adopt growth undo', `${last.text}; the town as before its addition (0 cells differ: the adoption wrote nothing)`);
  else fail('adopt growth undo', `last ${last?.kind}; ${off1.length} cell(s) differ ${JSON.stringify(off1.slice(0, 3))}`);
  // 2: the adoption (un-adopt): every building stays, nothing removed
  const said2 = await cmd(`/steward undo ${id}`);
  let rel = null;
  for (let i = 0; i < 120 && !rel; i++) {
    await sleep(1000);
    rel = (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'TOWN_RELEASED' && e.siteGroup === `region:${region}`) ?? null;
  }
  const sites = (await dev.request('dev.sites.state').catch(() => ({})))?.sites ?? [];
  const list = Array.isArray(sites) ? sites : Object.values(sites);
  // buildings from the sites' state (in no region now); every site, roads included (the sites' state lists buildings), by the dev site command
  const back = (founding.siteIds ?? []).map((sid) => list.find((x) => x.id === sid)).filter(Boolean);
  const standing = [];
  for (const sid of founding.siteIds ?? []) if (/stands/.test(await cmd(`/steward dev site ${sid}`))) standing.push(sid);
  const noneRemoved = !(settlements().find((x) => x.id === id)?.log ?? []).some((e) => e.kind === 'PROJECT_REMOVED' && (e.siteIds ?? []).some((x) => founding.siteIds.includes(x)));
  if (rel && standing.length === founding.siteIds.length && back.every((x) => !x.region) && noneRemoved) ok('adopt release', `${rel.text}; ${standing.length} sites standing, none in a region`);
  else fail('adopt release', `${said2}; released ${!!rel}; ${standing.length} of ${founding.siteIds.length} standing, regions ${JSON.stringify(back.map((x) => x.region))}`);
  // 3: the founding build, as before
  await cmd(`/steward undo ${id}`);
  let gone = null;
  for (let i = 0; i < 300 && !gone; i++) {
    await sleep(1000);
    const e = settlements().find((x) => x.id === id)?.log.at(-1);
    if (e?.kind === 'PROJECT_REMOVED' && founding.siteIds.every((x) => e.siteIds.includes(x))) gone = e;
  }
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap0 }, { timeoutMs: 1_800_000 });
  const off0 = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  if (gone && off0.length === 0) ok('adopt town undo', `${gone.text}; the ground as before the town (0 cells differ)`);
  else fail('adopt town undo', `removed ${!!gone}; ${off0.length} cell(s) differ ${JSON.stringify(off0.slice(0, 3))}`);
}

/**
 * (slice NS) A street town laid out north-south (Steward's own layout, its street along z, the lots facing east and west) is taken on as one region at its
 * first addition exactly as the east-west one of {@link adoptFlow} is: the same card and size, so the same lots in the receipt, the same roads, the region
 * PLACED and grown by revision 1 with as many sites; then undone as it is (the growth, the adoption, the town).
 */
async function adoptNorthSouthFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 36000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  // Steward's own street, laid north-south
  await cmd(`/steward dev layout ${id} legacy_ns`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'North Street Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a north-south street town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('adopt-ns', 'no card');
  await closeScreens();
  await clearAnimals();
  const claim = settlements().find((x) => x.id === id).claim;
  from = logSize();
  await cmd(`/steward start ${id} 4 30`);
  if (!(await buildThrough(id, from, 'adopt-ns town'))) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^region:/.test(founding.siteGroup ?? '')) return fail('adopt-ns', `not a street town: ${founding?.siteGroup}`);
  await cmd(`/steward dev layout ${id} plan`);
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer)}`);
  await cmd(`/steward talk ${id} we need a library for the scholars`);
  let lib = null;
  for (let i = 0; i < 60 && !lib; i++) {
    await sleep(1000);
    lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_')) ?? null;
  }
  if (!lib) return fail('adopt-ns', 'no library proposal');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${lib.key}`);
  const grew = await buildThrough(id, from, 'adopt-ns growth');
  // the adoption's own line: the street read north-south, sent as {streetX, zLo, zHi}
  const asked = logSince(from).match(new RegExp(`adopt ${id}: street (north-south|east-west) [xz] (-?\\d+) (-?\\d+)\\.\\.(-?\\d+), (\\d+) roads, (\\d+) lots`));
  if (!grew) return fail('adopt-ns', `the growth did not finish; adoption asked: ${asked ? asked[0] : 'no'}`);
  const log1 = settlements().find((x) => x.id === id)?.log ?? [];
  const receipt = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
  const region = receipt?.siteGroup?.slice('region:'.length);
  const growth = log1.filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const v = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
  const rv = v?.view ?? v ?? {};
  const inRegion = (founding.siteIds ?? []).filter((x) => (receipt?.siteIds ?? []).includes(x)).length;
  const alongZ = asked && asked[1] === 'north-south' && Math.abs(Number(asked[2]) - claim.centerX) <= claim.radius;
  if (!(alongZ && receipt && region && growth?.siteGroup === `revision:${region}:1` && rv.state === 'PLACED' && inRegion > 0)) {
    return fail('adopt-ns', `asked ${asked ? asked[0] : 'no'}; receipt ${receipt?.siteGroup}; growth ${growth?.siteGroup}; region ${rv.state}; ${inRegion} of the founding build's sites`);
  }
  ok('adopt-ns', `the north-south street town (street x ${asked[2]}, z ${asked[3]}..${asked[4]}) taken on as ${region} (${receipt.siteIds.length} sites), grown by revision 1 (${growth.siteIds.length} sites)`);
  // as the east-west town of the adopt flow (the same card at the same size): the same lots in the receipt, as many roads, as many grown sites
  const ew = settlements().filter((x) => x.card?.name === 'Old Street Town' || x.name === 'Old Street Town').at(-1);
  const ewLog = ew?.log ?? [];
  const ewReceipt = ewLog.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
  // its first growth, the same library (the adopt flow grows it further since slice GE: the street-extension addition is a later revision)
  const ewGrowth = ewLog.find((e) => e.kind === 'PROJECT_PLACED' && /^revision:[^:]+:1$/.test(e.siteGroup ?? ''));
  const lotsOf = (e) => (e?.changes ?? []).filter((c) => c.lot).map((c) => c.lot).sort();
  const roadsOf = (e) => (e?.changes ?? []).filter((c) => !c.lot).length;
  const same = ewReceipt && JSON.stringify(lotsOf(ewReceipt)) === JSON.stringify(lotsOf(receipt)) && roadsOf(ewReceipt) === roadsOf(receipt)
    && ewGrowth?.siteIds?.length === growth.siteIds.length;
  if (same) ok('adopt-ns as east-west', `lots ${lotsOf(receipt).join(', ')}; ${roadsOf(receipt)} road(s); ${growth.siteIds.length} grown site(s), as the east-west town`);
  else fail('adopt-ns as east-west', `north-south lots ${JSON.stringify(lotsOf(receipt))} roads ${roadsOf(receipt)} grown ${growth.siteIds.length}; east-west ${ewReceipt ? `lots ${JSON.stringify(lotsOf(ewReceipt))} roads ${roadsOf(ewReceipt)} grown ${ewGrowth?.siteIds?.length}` : 'no adoption to compare'}`);
  await cmd(`/tp @p ${claim.centerX - claim.radius - 40} ~ ${claim.centerZ}`);
  // undone as the east-west town is: the growth, the adoption (every site stands, in no region), the town
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) { await sleep(1000); last = settlements().find((x) => x.id === id)?.log.at(-1); }
  await cmd(`/steward undo ${id}`);
  let rel = null;
  for (let i = 0; i < 120 && !rel; i++) {
    await sleep(1000);
    rel = (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'TOWN_RELEASED' && e.siteGroup === `region:${region}`) ?? null;
  }
  const standing = [];
  for (const sid of founding.siteIds ?? []) if (/stands/.test(await cmd(`/steward dev site ${sid}`))) standing.push(sid);
  await cmd(`/steward undo ${id}`);
  let gone = null;
  for (let i = 0; i < 300 && !gone; i++) {
    await sleep(1000);
    const e = settlements().find((x) => x.id === id)?.log.at(-1);
    if (e?.kind === 'PROJECT_REMOVED' && founding.siteIds.every((x) => e.siteIds.includes(x))) gone = e;
  }
  if (last?.kind === 'PROJECT_REMOVED' && rel && standing.length === founding.siteIds.length && gone) ok('adopt-ns undo', `the growth, the adoption (${standing.length} sites standing), then the town`);
  else fail('adopt-ns undo', `growth ${last?.kind}; released ${!!rel}; ${standing.length} of ${founding.siteIds.length} standing; town removed ${!!gone}`);
}

/**
 * (slice NS2) A composed plan whose street zone names `orientation: "ns"` is built north-south: Steward keeps the plan's axis (PPlan.forBuild), its
 * lots face east and west (the plan's fronts line), the region is placed, and it is undone. Not run by the slice (rule 11): the batch runs it.
 */
async function planNorthSouthFlow() {
  const label = 'plan-ns';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 81000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Valley Row';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
  delete answer.plan.rules;
  answer.plan.zones[0].program.params.orientation = 'ns';
  answer.summary = 'Two stone cottages along a north-south street.';
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} two stone cottages along a valley running north to south`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
  await closeScreens();
  await clearAnimals();
  const claim = settlements().find((x) => x.id === id).claim;
  await cmd(`/tp @p ${claim.centerX - claim.radius - 40} ~ ${claim.centerZ}`);
  from = logSize();
  await cmd(`/steward start ${id} 2 30`);
  const built = await buildThrough(id, from, label);
  if (!built) return;
  const fronts = logSince(from).match(new RegExp(`plan of ${id}: artifact \\S+, (\\d+) lots \\((\\d+) unplaced\\), fronts \\{([^}]*)\\}`));
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const across = fronts && /\b(east|west)=/.test(fronts[3]) && !/\b(north|south)=/.test(fronts[3]);
  if (across && /^region:/.test(placed?.siteGroup ?? '') && built.placed > 0) ok(label, `${fronts[1]} lot(s) facing ${fronts[3]} on the plan's north-south street, ${placed.siteGroup}`);
  else return fail(label, `fronts ${fronts ? fronts[0] : 'not logged'}; entry ${placed?.siteGroup}; placed ${built.placed}`);
  const last = await undoOnce(id, claim);
  if (last) ok(`${label} undo`, last.text);
  else fail(`${label} undo`, 'not removed');
}

/**
 * (slice NS2) An addition on the legacy path to a north-south street town (Steward's own layout, never taken on: `legacy_ns` stays on): it is laid
 * along the town's north-south street (the runner's log line names its x), facing east or west, outside any region; then undone, the addition first.
 * Not run by the slice (rule 11): the batch runs it.
 */
async function additionNorthSouthFlow() {
  const label = 'addition-ns';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 84000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} legacy_ns`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Long Lane';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a lane town running north to south`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  const claim = settlements().find((x) => x.id === id).claim;
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  if (!(await buildThrough(id, from, `${label} town`))) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^region:/.test(founding.siteGroup ?? '')) return fail(label, `not a street town: ${founding?.siteGroup}`);
  const lib = await askBuilding(id, 'reading room');
  if (!lib) return fail(label, 'no proposal');
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX - claim.radius - 40} ~ ${claim.centerZ}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${lib.key}`);
  const grew = await buildThrough(id, from, label);
  const along = logSince(from).match(new RegExp(`addition to ${id}: along its north-south street x (-?\\d+)`));
  if (!grew) return fail(label, `the addition did not finish; ${along ? along[0] : 'not laid along the north-south street'}`);
  const log1 = settlements().find((x) => x.id === id)?.log ?? [];
  const added = log1.filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const adopted = log1.some((e) => e.kind === 'TOWN_ADOPTED');
  const near = along && Math.abs(Number(along[1]) - claim.centerX) <= claim.radius;
  if (near && !adopted && added && added !== founding && !/^(region|revision):/.test(added.siteGroup ?? '') && grew.placed > 0) {
    ok(label, `laid along the north-south street x ${along[1]} (${added.siteIds.length} site(s), ${added.siteGroup}), not taken on`);
  } else return fail(label, `${along ? along[0] : 'no north-south line'}; adopted ${adopted}; entry ${added?.siteGroup}; placed ${grew.placed}`);
  const a = await undoOnce(id, claim);
  const b = a ? await undoOnce(id, claim) : null;
  if (a && b) ok(`${label} undo`, `${a.text}; ${b.text}`);
  else fail(`${label} undo`, `addition ${!!a}; town ${!!b}`);
}

/**
 * (slice NS2) A crop farm on a north-south street town taken on as one region (slice B, then A with IG-b's irrigation): the town laid north-south
 * (`legacy_ns`), then the plan layout; the module offered (path ADOPT), accepted, the town adopted on its north-south street, the module lot grown
 * and watered; undone. Not run by the slice (rule 11): the batch runs it.
 */
async function moduleNorthSouthFlow() {
  const label = 'module-ns';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 87000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} legacy_ns`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'North Field Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a north-south street town that will farm`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  if (!(await buildThrough(id, from, `${label} town`))) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^region:/.test(founding.siteGroup ?? '')) return fail(label, `not a street town: ${founding?.siteGroup}`);
  await cmd(`/steward dev layout ${id} plan`);
  const claim = settlements().find((x) => x.id === id).claim;
  await cmd('/steward dev modules {}');
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  const offer = await moduleOffer(id);
  if (offer?.module?.moduleId === MODULE) ok(`${label} offer`, `${offer.title}: ${String(offer.why).slice(0, 140)}`);
  else return fail(`${label} offer`, `no module.${MODULE} proposal in the north-south street town: ${JSON.stringify(offer)?.slice(0, 200)}; ${chatTail(0)}`);
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX - claim.radius - 40} ~ ${claim.centerZ}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept module.${MODULE}`);
  const grew = await buildThrough(id, from, label);
  const asked = logSince(from).match(new RegExp(`adopt ${id}: street (north-south|east-west) [xz] (-?\\d+)`));
  if (!grew) return fail(label, `the growth did not finish; adoption asked: ${asked ? asked[0] : 'no'}`);
  const log1 = settlements().find((x) => x.id === id)?.log ?? [];
  const receipt = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
  const region = receipt?.siteGroup?.slice('region:'.length);
  const g = await growthOf(id);
  const mods = await moduleSites(g.op);
  const irr = region ? [...logSince(from).matchAll(new RegExp(`Region ${region}: fluid body (\\S+_irr_\\d+_\\d+) (settled)`, 'g'))].length : 0;
  if (asked?.[1] === 'north-south' && region && g.m?.[1] === region && g.rev && mods.length === 1 && mods[0].key === `${MODULE}@1` && irr > 0) {
    ok(label, `adopted on its north-south street (x ${asked[2]}) as ${region}; revision ${g.m[2]} holds ${mods[0].sid} (${mods[0].key}); ${irr} irrigation source(s) settled`);
  } else {
    await cmd('/steward dev modules {}');
    return fail(label, `${asked ? asked[0] : 'no adoption line'}; region ${region}; entry ${g.op?.siteGroup}; module sites ${mods.length}; irrigation ${irr}`);
  }
  const last = await undoOnce(id, claim);
  const undone = ((await regionView(region)).revisions ?? []).find((r) => String(r.rid) === g.m[2]);
  if (last && undone?.state === 'UNDONE') ok(`${label} undo`, `${last.text}; revision ${g.m[2]} UNDONE`);
  else fail(`${label} undo`, `removed ${!!last}; revision ${undone?.state}`);
  await cmd('/steward dev modules {}');
}

/**
 * A settlement built from its composed plan (plan v1, docs/COMPOSITION.md section 10): a walled town whose wall waits for Architect. At Start the plan is
 * checked again without the wall (it stays pending), the buildings are designed for the artifact's lots, the village is realised from the approved artifact
 * as one region, and an undo takes it up whole.
 */
async function planBuildFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 15000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Walled Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'walled_town.json'), 'utf8')).answer)}`);
  let from = logSize();
  const from0 = from;
  await cmd(`/steward describe ${id} a little walled market town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('plan build', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('plan build', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  const laid = await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  // off the plan's lots (a player in a lot's box holds its placement, with no time limit), its chunks still loaded
  await cmd('/tp @p ~ ~ ~90');
  // (S-7c-4) the hidden cellar under the market hall is built with the town, unsaid (nothing waits now: no "Built now without")
  const secretLog = await waitLog(from, new RegExp(`plan as built for ${id}: (\\d+) secret part\\(s\\) (\\d+) in the artifact, answered \\[([^\\]]*)\\]`), 60_000);
  // (P065, Architect SR) the region ghost draws the market hall as if its hidden cellar were unwritten: at the build's first step, a shot of it
  let ghost = null;
  const built = await buildThrough(id, from, 'plan build', false, async () => { if (!ghost) ghost = await hiddenRoomGhost('market_hall_1'); });
  if (!built) return;
  if (ghost?.shot && !ghost.refused && ghost.cells > 0 && ghost.secret?.length) ok('plan build ghost', `the market hall's region ghost (plan ${ghost.planId}, ${ghost.cells} cells, ${ghost.tiles} tiles, secret parts ${ghost.secret.join(', ') || 'none'}; the camera on ${ghost.on}): ${ghost.shot}`);
  else fail('plan build ghost', JSON.stringify(ghost).slice(0, 300));
  const st = settlements().find((x) => x.id === id);
  const placedOp = (st?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = placedOp?.siteGroup;
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const cellarWaits = plans[id]?.pending?.some((x) => x.part === 'secret_cellar');
  const cellarBuilt = secretLog && Number(secretLog[2]) >= 1 && /secret_cellar=(fits|adjusted)/.test(secretLog[3]);
  if (laid && /^region:/.test(region ?? '') && built.placed > 0 && !cellarWaits && cellarBuilt) {
    ok('plan build', `${built.steps.join(' > ')} > ${built.placed} placed from the approved plan, its wall and its cellar with it (${region}; ${secretLog[3]}, ${secretLog[2]} secret in the artifact)`);
  } else return fail('plan build', `laid out ${!!laid}, region ${region}, placed ${built.placed}, cellar pending ${cellarWaits}, secrets ${secretLog ? secretLog[0] : 'none logged'}`);
  // (S-7c-4) the plan screen (the card) and the history of a town with a hidden cellar, for a look at what they say (artifacts/shots/)
  await closeScreens();
  await cmd(`/steward ui card ${id}`);
  await sleep(1500);
  const cardShot = (await dev.request('dev.screenshot', { name: 'e2e-secrets-card', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  // the plan's summary and what waits are under Interpretation (Tab: builds / interpretation)
  await dev.request('dev.key', { key: 'tab' });
  await sleep(800);
  const planShot = (await dev.request('dev.screenshot', { name: 'e2e-secrets-plan', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await closeScreens();
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  // (8bS) the overview's map of a region-built town: its pads, routes and connectors from Regions.layout
  await dev.request('dev.screenshot', { name: 'e2e-secrets-map', frames: 5 }, { timeoutMs: 120_000 }).catch(() => null);
  // Tab moves along: Buildings, History
  await dev.request('dev.key', { key: 'tab' });
  await sleep(800);
  const historyShot = (await dev.request('dev.screenshot', { name: 'e2e-secrets-history', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await closeScreens();
  if (cardShot && planShot && historyShot) ok('plan build shots', `${cardShot}, ${planShot}, ${historyShot}`);
  else fail('plan build shots', `card ${cardShot || 'none'}, plan ${planShot || 'none'}, history ${historyShot || 'none'}`);
  await cmd(`/tp @p ~ ~ ~90`);
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 60 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placedOp.siteIds.length) ok('plan build undo', `${last.text} (${last.siteIds.length} sites)`);
  else fail('plan build undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placedOp.siteIds.length} sites)`);
  // (S-7c-4) from the description through the undo: what the player saw never names the cellar
  const leaks = secretLeaks(id, from0);
  if (leaks.length === 0) ok('plan build secrets', `no chat line, history entry (${(settlements().find((x) => x.id === id)?.log ?? []).length}), inbox item or card line names the cellar`);
  else fail('plan build secrets', leaks.slice(0, 4).join(' | '));
}

/**
 * (Architect GH; Noah, 2026-11-04) A grid that doesn't fit is refused NO_ROOM with the street layout as its wouldFit: walled_town as Claude wrote it in
 * the gatehouse round (plans-gc, layout grid) is composed, the fragment applied with no Claude round, and the player told which buildings it leaves out.
 * (CA2, Architect CP) The fragment is Architect's own $0 street round inside the compose now, and its `leftOut` is what the player is told; the request
 * carries `skipPick` and `composeVocab`, and no template pick (a REGION design) is made.
 */
async function streetHintFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 16500 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Grid Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans-gc', 'walled_town.json'), 'utf8')).answer;
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
  const kinds = async () => (await dev.request('dev.region.designKinds', {}, { timeoutMs: 30_000 }).catch(() => null))?.kinds ?? null;
  const before = await kinds();
  const from = logSize();
  await cmd(`/steward describe ${id} a walled town laid out on a grid`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('street hint', 'no card');
  const kept = await waitLog(from, new RegExp(`plan for ${id}: ([A-Z_]+) after (\\d+) repair`), 240_000);
  await closeScreens();
  if (!kept) return fail('street hint', 'no plan composed');
  const after = await kinds();
  // (CA2) the request: no template pick, the block families
  const asked = logSince(from).match(/plan writer: compose \(Architect's Regions\.compose, key \S+, cap \$[\d.]+, skipPick (\S+), composeVocab (\S+), level (\S+), owner/);
  const picks = before && after ? (after.REGION ?? 0) - (before.REGION ?? 0) : null;
  if (asked?.[1] === 'true' && asked?.[2] === '"families"' && picks === 0) ok('compose request', `skipPick ${asked[1]}, composeVocab ${asked[2]}, level ${asked[3]}; designs ${JSON.stringify(before)} -> ${JSON.stringify(after)} (no template pick)`);
  else fail('compose request', `${asked ? asked[0] : 'no compose line'}; designs ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  // (CA2) Architect's $0 street round, inside the compose: the lots it left out are the result's leftOut, said to the player
  const composeLine = logSince(from).match(new RegExp(`plan for ${id}: Architect's compose ([A-Z_]+) \\((\\d+) round\\(s\\)(?:, stopped: \\w+)?(?:, street round left out: \\[([^\\]]*)\\])?\\)`));
  const told = logSince(from).match(/\[Grid Town\] Left out for room[^\n]*/);
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const town = (() => { try { return JSON.parse(plans[id]?.plan ?? '{}').zones?.find((z) => z.id === 'town'); } catch { return null; } })();
  const leftOut = composeLine?.[3] ? composeLine[3].split(', ') : [];
  const stewardFix = /as street, Architect's wouldFit applied/.test(logSince(from));
  if (town?.program?.layout === 'street' && composeLine && Number(composeLine[2]) >= 2 && (leftOut.length ? told && leftOut.every((l) => told[0].includes(l)) : !told) && !stewardFix) {
    ok('street hint', `the grid refused, Architect's street round applied inside the compose (${composeLine[1]}, ${composeLine[2]} round(s), Steward's own pass gone): kept ${kept[1]}, ${town.program.lots?.length} lots; ${told ? told[0] : 'every lot placed'}`);
  } else {
    const refused = (logSince(from).match(/Didn't fit here[^\n]*/) ?? ['no refusal said'])[0];
    fail('street hint', `kept ${kept[1]} after ${kept[2]} repairs; ${composeLine ? composeLine[0] : 'no compose line'}; town layout ${town?.program?.layout}; left out [${leftOut}]; told ${told ? told[0] : 'nothing'}; Steward's pass ${stewardFix}; ${refused}`);
  }
}

/**
 * (CA2, Architect CP) A compose that ends NO_PLAN is said in Architect's words: the market town with a mine railway the card asks for (connector.rail,
 * reserved) is written anyway, so the plan's best round waits (REQUIRED_BLOCKED). The kept summary is the round's own (CP's result.summary), not
 * Steward's plain count of buildings, and the railway's "Not yet" line is CP's waits[].say.
 */
async function composeWordsFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 19500 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Rail Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'market_town.json'), 'utf8')).answer;
  const said = 'A market town round its square; the railway to the mine waits for Architect.';
  answer.summary = said;
  answer.plan.connectors = [...(answer.plan.connectors ?? []), { id: 'mine_rail', kind: 'rail', required: true, label: 'the mine railway', notes: 'A railway to the mine.' }];
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
  const from = logSize();
  await cmd(`/steward describe ${id} a market town with a railway to the mine`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('compose words', 'no card');
  const kept = await waitLog(from, new RegExp(`plan for ${id}: ([A-Z_]+) after (\\d+) repair`), 240_000);
  await closeScreens();
  if (!kept) return fail('compose words', `no plan kept: ${logSince(from).split('\n').filter((l) => /CHAT|plan for/.test(l)).slice(-3).join(' | ')}`);
  const outcome = (logSince(from).match(new RegExp(`plan for ${id}: Architect's compose ([A-Z_]+)`)) ?? [0, '?'])[1];
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const summary = plans[id]?.summary ?? '';
  const rail = (plans[id]?.pending ?? []).find((x) => x.part === 'mine_rail');
  const notYet = logSince(from).match(/\[Rail Town\] Not yet: ([^\n]*)/);
  if (outcome === 'NO_PLAN' && summary.startsWith(said) && /^the mine railway waits for /.test(rail?.words ?? '') && notYet && /^the mine railway waits for /.test(notYet[1])) {
    ok('compose words', `NO_PLAN said in Architect's words: "${summary.slice(0, 90)}"; Not yet: ${notYet[1]}`);
  } else fail('compose words', `outcome ${outcome}; summary "${summary.slice(0, 120)}"; rail ${JSON.stringify(rail)}; ${notYet ? notYet[0] : 'no Not yet line'}`);
}

/**
 * Districts in a plan (Architect D1, through plan v1): a town of two quarters, a desert side and a jungle side, each its own street of lots, built from
 * its approved plan as one region, and undone whole.
 */
async function districtsPlanFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 24000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Two Sides';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'two_sides.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a town with a desert side and a jungle side`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('districts plan', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('districts plan', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  const laid = await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'districts plan');
  if (!built) return;
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const lots = (placed?.changes ?? []).map((c) => c.lot).filter(Boolean);
  // the jungle side's street runs north-south: its lots face east or west (logged as the plan's fronts), and both quarters stand
  const frontsLine = (logSince(from).match(/plan of [^\n]*fronts (\{[^\n]*\})/) ?? [])[1] ?? '';
  const eastWest = /east|west/.test(frontsLine);
  const quarters = ['trader', 'herbalist'].every((t) => lots.some((l) => l.includes(t)));
  if (laid && /^region:/.test(placed?.siteGroup ?? '') && eastWest && quarters) ok('districts plan', `${built.placed} placed in two quarters from the approved plan (${placed.siteGroup}): ${lots.join(', ')}; fronts ${frontsLine}`);
  else return fail('districts plan', `laid out ${!!laid}, region ${placed?.siteGroup}, placed ${built.placed}, lots ${lots.join(', ')}, fronts ${frontsLine || 'none'}`);
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 60 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length) ok('districts plan undo', `${last.text} (${last.siteIds.length} sites)`);
  else fail('districts plan undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length} sites)`);
}

/**
 * Water (Architect H): a farm hamlet whose farm has its little pond (farmPond), built from its plan. The region is placed only once the pond has settled
 * (its fluids stage), and an undo drains the pond before it takes the rest up.
 */
async function farmPondFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 21000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Pond Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'farm_pond.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a farming hamlet with a little pond`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('farm pond', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('farm pond', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'farm pond');
  if (!built) return;
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const rg = (placed?.siteGroup ?? '').replace(/^region:/, '');
  const fluids = logSince(from).match(new RegExp(`stage fluids[^\n]*`, 'g')) ?? [];
  if (/^rg/.test(rg) && fluids.some((l) => /placed/.test(l))) ok('farm pond', `${built.placed} placed (${placed.siteGroup}), its pond settled: ${fluids.at(-1).slice(0, 90)}`);
  else return fail('farm pond', `region ${placed?.siteGroup}; fluids stage ${fluids.length ? fluids.join(' | ').slice(0, 200) : 'none'}`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 90 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const drained = /drain/i.test(logSince(from));
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length) ok('farm pond undo', `${last.text}${drained ? '; the pond drained first' : ''}`);
  else fail('farm pond undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length}); ${logSince(from).split('\n').filter((l) => /CHAT|drain|fluid/i.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
}

/**
 * A material rule (Architect VOC-c): a town with no wood at all (a required rule.palette). The stub's designs are timber, so the steward's pre-check
 * (checkPalette) leaves the lots that break it as pads rather than the realise refusing the whole village; it is placed, and undone.
 */
async function paletteFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 33000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Stone Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a town with no wood at all`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('palette', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('palette', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'palette');
  if (!built) return;
  // the steward's pre-check (Architect's checkPalette): a design that breaks the required rule is left a pad, rather than the village refused at the realise
  const padded = logSince(from).match(/(\S+) is left a pad: its design breaks the plan's rule on wood[^\n]*/);
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (padded && /^region:/.test(placed?.siteGroup ?? '')) ok('palette', `${padded[0].slice(0, 140)}; the village placed (${placed.siteGroup}, ${built.placed} buildings)`);
  else return fail('palette', `pre-check ${padded ? padded[0] : 'said nothing'}; region ${placed?.siteGroup}; placed ${built.placed}`);
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 60 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind === 'PROJECT_REMOVED') ok('palette undo', last.text);
  else fail('palette undo', `last op ${last?.kind}`);
}

/**
 * Natural forms (Architect F3): a hamlet under a giant oak, with a village pond grown with coral, built from its plan through checkPlan and realiseApproved.
 * The claim is snapshotted first; after the build a leaf of the oak is set to cobblestone (a player's edit), and the undo must give back the claim exactly
 * but for that one cell, which stays the player's.
 */
async function groveFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 36000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Oak Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'grove_pond.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a hamlet under a great oak, with a coral pond`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('grove', 'no card');
  const composed = await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after[^\n]*`), 240_000);
  if (!composed) return fail('grove', 'no plan composed');
  const answer = composed[0];
  if (!/ 0 pending, 0 unfit/.test(answer)) return fail('grove', `the giant oak, the pond and its coral didn't all fit: ${answer.slice(0, 160)}`);
  await closeScreens();
  await clearAnimals();
  const st = settlements().find((x) => x.id === id);
  const r = st.claim.radius;
  // the e2e world is flat with its surface at y 64; a giant oak stands up to 64 over it
  const box = [st.claim.centerX - r, 40, st.claim.centerZ - r, st.claim.centerX + r, 160, st.claim.centerZ + r];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `grove-${id}.snap.gz`);
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  const groundBox = [box[0], 54, box[2], box[3], 64, box[5]], crownBox = [box[0], 96, box[2], box[3], box[4], box[5]];
  const snapGround = snap.replace('.snap', '-ground.snap'), snapCrown = snap.replace('.snap', '-crown.snap');
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  await dev.call('dev.region.hash', { box: groundBox, mode: 'snap', file: snapGround }, { timeoutMs: 1_800_000 });
  await dev.call('dev.region.hash', { box: crownBox, mode: 'snap', file: snapCrown }, { timeoutMs: 1_800_000 });
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'grove');
  if (!built) return;
  // animals from chunks the build loaded since the first clear: a sheep eats grass (grass to dirt) at cells the plan never wrote
  await clearAnimals();
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  // the oak (its logs and persistent leaves), the pond's coral in the ground layer, and a leaf high in its crown: the diff lists at most 2,000 cells
  const trees = await dev.call('dev.region.logs', { box }, { timeoutMs: 300_000 });
  const ground = await dev.call('dev.region.hash', { box: groundBox, mode: 'diff', file: snapGround }, { timeoutMs: 1_800_000 });
  const coral = (ground.list ?? []).filter((m) => /coral|sea_pickle/.test(String(m.now)));
  const crown = await dev.call('dev.region.hash', { box: crownBox, mode: 'diff', file: snapCrown }, { timeoutMs: 1_800_000 });
  const leaves = (crown.list ?? []).filter((m) => /_leaves\[/.test(String(m.now)) && /persistent=true/.test(String(m.now)));
  // the oak's columns (its crown seen from above): a world's change is classed only outside them (Architect's rule: never at a cell the plan wrote)
  // (its logs: F3 writes the ground only under the logs standing on it; grass under the canopy is never written, and sheep graze there)
  const oakCols = new Set((crown.list ?? []).filter((m) => /_log\[|_log$|_wood/.test(String(m.now))).map((m) => { const [x, , z] = String(m.pos).split(',').map(Number); return `${x},${z}`; }));
  if (/^region:/.test(placed?.siteGroup ?? '') && trees.logs > 50 && trees.leavesPersistent > 100 && trees.floating === 0 && coral.length > 0 && leaves.length > 0)
    ok('grove', `${built.placed} placed (${placed.siteGroup}): the oak ${trees.logs} logs, ${trees.leavesPersistent} persistent leaves, none floating; ${coral.length} coral cells in the pond`);
  else return fail('grove', `region ${placed?.siteGroup}; logs ${trees.logs}, persistent leaves ${trees.leavesPersistent}, floating ${trees.floating}, coral ${coral.length} (ground diff ${ground.mismatches}), crown leaves ${leaves.length}`);
  // a player's edit: one of the oak's leaves turned to cobblestone (the cell the undo must leave as the player made it)
  const leaf = leaves.sort((a, b) => String(a.pos).localeCompare(String(b.pos)))[Math.floor(leaves.length / 2)];
  const [lx, ly, lz] = String(leaf.pos).split(',').map(Number);
  await cmd(`/setblock ${lx} ${ly} ${lz} minecraft:cobblestone`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 120 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind !== 'PROJECT_REMOVED') return fail('grove undo', `last op ${last?.kind}`);
  await clearAnimals();
  await sleep(3000);
  const diff = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const mine = (diff.list ?? []).filter((m) => String(m.pos) === `${lx},${ly},${lz}`);
  const other = (diff.list ?? []).filter((m) => String(m.pos) !== `${lx},${ly},${lz}`);
  // the world's own change (Architect's classes): grass eaten or spread (class growth or grazed) at a column the oak never wrote; any other change fails
  const worlds = other.filter((m) => /^(growth|grazed)$/.test(String(m.class)) && /grass_block|dirt/.test(`${m.was}${m.now}`)
    && !oakCols.has(String(m.pos).split(',').filter((_, i) => i !== 1).join(',')));
  const unexplained = other.length - worlds.length;
  if (diff.mismatches === 1 + worlds.length && unexplained === 0 && mine.length === 1 && /cobblestone/.test(String(mine[0].now)))
    ok('grove undo', `${last.text}; the claim as it was (${box[3] - box[0] + 1}x${box[4] - box[1] + 1}x${box[5] - box[2] + 1}) but the player's cobblestone at ${lx},${ly},${lz}${worlds.length ? ` (and ${worlds.length} grass cell(s) grazed or spread away from the oak, the world's)` : ''}`);
  else fail('grove undo', `player's cell ${mine.length ? mine[0].now : 'not kept'}; ${diff.mismatches} cell(s) differ in all, e.g. ${other.filter((m) => !worlds.includes(m)).slice(0, 4).map((m) => `${m.pos} ${m.was} -> ${m.now} (${m.class}${oakCols.has(String(m.pos).split(',').filter((_, i) => i !== 1).join(',')) ? ', under the oak' : ''})`).join('; ').slice(0, 300)}`);
}

/**
 * (slice 8aS, Architect v0.79.0 ST) The grove's plan in survival, a coral pond built from materials: since v0.41.0 a fluid op's decor bed billed the pond's
 * shells free and its coral paid; 0.79.0 bills new plans by their compiled ops (`survival.opMap: "compiled"`): the shells paid, the coral free. The quote
 * of the realise the approval places (its artifact and lot entries, logged before the approval) is read before anything is placed: no coral or sea pickle
 * in it, the pond's piece billing its shells. Fed what it asks for, the build draws exactly that quote, item for item, and no coral. Players are told
 * nothing of past bills (Noah, 2026-11-16: no refund, no notice). The ground's time line and the terrain wait (8aS) are recorded when said.
 */
async function groveCoralFlow() {
  const label = 'grove coral bill';
  const CORAL = /coral|sea_pickle/;
  // Architect builds a region from materials only in a survival world: its toggle on and the world's default mode not creative (the player stays creative)
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let stop = false, feeder = null;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 37500 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = 'Coral Hamlet';
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'grove_pond.json'), 'utf8')).answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a hamlet under a great oak, with a coral pond`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    const composed = await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after[^\n]*`), 240_000);
    if (!composed) return fail(label, 'no plan composed');
    if (!/ 0 pending, 0 unfit/.test(composed[0])) return fail(label, `the giant oak, the pond and its coral didn't all fit: ${composed[0].slice(0, 160)}`);
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail(label, `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    const units = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    const corals = (o) => Object.keys(o ?? {}).filter((k) => CORAL.test(k));
    from = logSize();
    await cmd(`/steward start ${id} 5 30`);
    // the feeder: what the build asks for, until it is done (the quote is read at the approval, before anything is placed). Never the whole bill at
    // once: a region target builds in runs, each placed only once its whole bill is in stock (at most a quarter of the stockpile, Architect RS),
    // and the oak's ~2500 leaves and ~900 logs alone fill the 2 crates (54 of 54 stacks) while its current run waits for oak wood and dirt that then
    // never fit. So first what the targets' current runs reserve (dev.rs.state), then the rest of the need only while a quarter of the stockpile
    // stays free for the next run. It only paces the feed; what is drawn, and the bill, are unchanged.
    const fed = { polls: 0, full: 0, last: null };
    const regionOf = () => {
      const t = logSince(from);
      const i = t.indexOf(`realise ${id}: artifact`);
      return i < 0 ? null : /Queued region (rg\d+) as batch/.exec(t.slice(i))?.[1] ?? null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        const sp = await ledger().catch(() => null);
        if (!sp || !Object.keys(sp.need ?? {}).length) continue;
        fed.polls++;
        const region = regionOf();
        const rs = region ? await dev.request('dev.rs.state', { region }, { timeoutMs: 120_000 }).catch(() => null) : null;
        const want = {};
        for (const t of rs?.targets ?? []) if (!t.done) for (const [k, n] of Object.entries(t.reserving ?? {})) want[k] = (want[k] ?? 0) + n;
        const give = Object.fromEntries(Object.entries(want).map(([k, n]) => [k, Math.min(sp.need[k] ?? 0, n - (sp.stock?.[k] ?? 0))]).filter(([, n]) => n > 0));
        // the rest, a stack of each at a time, while a quarter of the stockpile stays free
        let room = (sp.capacityStacks ?? 0) - Math.ceil((sp.capacityStacks ?? 0) / 4) - (sp.usedStacks ?? 0) - Object.values(give).reduce((x, n) => x + Math.ceil(n / 64), 0);
        for (const [k, n] of Object.entries(sp.need)) {
          if (room <= 0) break;
          if (give[k] || (sp.stock?.[k] ?? 0) >= 64) continue;
          give[k] = Math.min(n, 64);
          room--;
        }
        if (!Object.keys(give).length) continue;
        const r = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: give }).catch((e) => ({ error: String(e) }));
        if (!units(r?.accepted ?? {}) && fed.full++ === 0) console.log(`(${label}: the stockpile took none of ${units(give)} items: ${sp.usedStacks} of ${sp.capacityStacks} stacks used; ${JSON.stringify(r).slice(0, 120)})`);
        fed.last = `${sp.usedStacks}/${sp.capacityStacks} stacks, ${units(sp.need)} still needed, runs reserve ${JSON.stringify(want).slice(0, 160)}`;
      }
    })();
    let sha = null, entries = null, quote = null, sp0 = null;
    const onStep = async (step) => {
      if (step !== 'Approve to place' || quote) return;
      const m = new RegExp(`placement ${id}: artifact ([0-9a-f]{64}) entries (\\{[^\\n]*\\})`).exec(logSince(from));
      if (!m) return;
      sha = m[1];
      entries = JSON.parse(m[2]);
      quote = await dev.request('dev.region.quote', { sha, lotEntries: entries }, { timeoutMs: 300_000 }).catch((e) => ({ refused: String(e?.message ?? e) }));
      sp0 = await ledger();
    };
    const built = await buildThrough(id, from, label, false, onStep, 1_200_000);
    if (!built) return console.log(`(${label} feeder: ${fed.polls} poll(s) owing, ${fed.full} took nothing; last ${fed.last})`);
    if (!quote) return fail(label, `no placement line before the approval (artifact and entries); ${chatTail(from)}`);
    if (quote.refused) return fail(label, `the realise's quote was refused: ${quote.refused} ${quote.reason ?? ''}`);
    // (1) the quote: survival, no coral anywhere in it, the pond's piece billing its shells
    const pieces = Object.entries(quote.bomParts ?? {});
    const pond = pieces.filter(([k]) => /pond/.test(k) && !/reef/.test(k));
    const reef = pieces.filter(([k]) => /reef/.test(k));
    const pondUnits = pond.reduce((a, [, v]) => a + units(v), 0), reefUnits = reef.reduce((a, [, v]) => a + units(v), 0);
    const coralQuoted = [...corals(quote.bom), ...pieces.flatMap(([k, v]) => corals(v).map((c) => `${k}:${c}`))];
    if (quote.survival && coralQuoted.length === 0 && pondUnits > 0 && reefUnits === 0)
      ok(label, `the pond's shells billed (${pond.map(([k, v]) => `${k} ${JSON.stringify(v)}`).join('; ').slice(0, 160)}), its coral free; ${units(quote.bom)} items quoted, exact ${quote.exact}`);
    else return fail(label, `survival ${quote.survival}; coral quoted ${coralQuoted.join(', ') || 'none'}; pond pieces ${pond.map(([k]) => k).join(', ') || 'none'} (${pondUnits} units); reef ${reefUnits}; pieces ${pieces.map(([k]) => k).join(', ').slice(0, 200)}`);
    // the realise bound the entries the quote was read with
    const realised = new RegExp(`realise ${id}: artifact ${sha} under key \\S+ \\(first\\) entries (\\{[^\\n]*\\})`).exec(logSince(from));
    const sameEntries = realised && JSON.stringify(JSON.parse(realised[1])) === JSON.stringify(entries);
    // (2) fed in full: built, and what it drew equals the quote item for item (no coral)
    const doneSaid = await waitLog(from, /Coral Hamlet is built: everything its plan laid out stands/, 900_000);
    stop = true;
    await feeder;
    feeder = null;
    const sp = await ledger();
    const drew = Object.fromEntries(Object.entries(sp?.consumed ?? {}).map(([k, c]) => [k, c - (sp0?.consumed?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const off = Object.keys({ ...drew, ...quote.bom }).filter((k) => (drew[k] ?? 0) !== (quote.bom[k] ?? 0)).map((k) => `${k} drew ${drew[k] ?? 0}/quoted ${quote.bom[k] ?? 0}`);
    if (doneSaid && sameEntries && off.length === 0 && corals(drew).length === 0) ok(`${label} drawn`, `drew exactly the quote: ${units(drew)} items, no coral`);
    else fail(`${label} drawn`, `${doneSaid ? 'built' : 'not built in 15 min'}; the realise's entries ${sameEntries ? 'the quoted ones' : realised ? 'differ from the quoted ones' : 'not logged'}; off ${off.slice(0, 8).join(', ') || 'none'}; coral drawn ${corals(drew).join(', ') || 'none'}; exact ${quote.exact} ${JSON.stringify(quote.notes ?? []).slice(0, 160)}`);
    // (8aS) recorded when said: how long the ground takes, and a part waiting for its ground
    const said = logSince(from);
    const time = said.match(/The ground is shaped first, and free: [^\n]*/);
    if (time) ok('ground time said', time[0].slice(0, 160));
    const waitSaid = said.match(/[^\n\]]*'s? ground is being shaped first: [^\n]*/);
    if (waitSaid) ok('terrain wait said', waitSaid[0].trim().slice(0, 160));
    if (/mis-?bill|billed wrongly|refund for (?:the )?coral/i.test(said)) fail(label, 'a past bill was mentioned to the player (Noah: no notice)');
    // taken up again (the claim left as it was for the flows after it)
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    await cmd(`/steward undo ${id}`);
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(2000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    if (last?.kind !== 'PROJECT_REMOVED') fail(`${label} undo`, `last op ${last?.kind}`);
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * Irrigation (Architect IRR): a working wheat farm with a source in every 9x9 of its field (irrigate), built from its plan; its design request carries the
 * field's reserved cells (sources, farmland sides, the air over them), it is placed once the sources settle, and undone with them drained first.
 */
async function irrigationFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 30000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Wheat Farm';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'working_farm.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a working wheat farm, watered properly`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('irrigation', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('irrigation', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'irrigation');
  if (!built) return;
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const rg = (placed?.siteGroup ?? '').replace(/^region:/, '');
  const fluids = logSince(from).match(new RegExp(`stage fluids[^\n]*`, 'g')) ?? [];
  const reservedLine = (logSince(from).match(/reserved cells for [^\n]*/) ?? [''])[0];
  if (/^rg/.test(rg) && fluids.some((l) => /placed/.test(l)) && /farm_1 \d+/.test(reservedLine)) ok('irrigation', `${built.placed} placed (${placed.siteGroup}), its field's sources settled; ${reservedLine}`);
  else return fail('irrigation', `region ${placed?.siteGroup}; ${reservedLine || 'no reserved cells'}; fluids stage ${fluids.length ? fluids.join(' | ').slice(0, 200) : 'none'}`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 90 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const drained = /drain/i.test(logSince(from));
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length) ok('irrigation undo', `${last.text}${drained ? '; the sources drained first' : ''}`);
  else fail('irrigation undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length}); ${logSince(from).split('\n').filter((l) => /CHAT|drain|fluid/i.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
}

/**
 * (slice M5a, docs/MODULES.md "M5 design"; M5b, the sorting hall) A composed town with working modules: the plan names a crop farm and a 4-slot
 * sorting storage hall as module lots (fixtures/plans/composed_modules.json, the sim compose); at Start each is bound to the live catalog and left out
 * of the design group (2 cottages designed); placed from the approved artifact with the catalog's variants on the module lots (steward_mc:module on
 * their sites, the hall's items in its params); the hall's filter hoppers filled (41 + 4); a short mix sorts in place; cargo refuses the town's undo,
 * said with exactly what was put in (the fill is never counted); emptied but for the fill, the town is undone, no filler loose.
 */
async function composedModulesFlow() {
  // (HARNESS-T) composedSource's measuring source (an uncertified pin) put back to the live catalog on every exit, early returns included
  try {
    return await composedModulesFlowBody();
  } finally {
    await cmd('/steward dev modules {}').catch(() => null);
  }
}

async function composedModulesFlowBody() {
  const label = 'composed modules';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 93000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await clearAnimals();
  await composedSource();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Field Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'composed_modules.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a farming village that feeds itself and keeps its stores in order`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
  // the compose offered the catalog's modules (the hints' modules; the key covers them)
  const composeLine = (logSince(from).match(/plan writer: compose \(Architect's Regions\.compose, key [^\n]*/) ?? [''])[0];
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, label);
  if (!built) return;
  const since = logSince(from);
  const farmSaid = (since.match(/The plan's the village field is a working crop farm from Steward's measured catalog[^\n]*/) ?? [null])[0];
  const hallSaid = (since.match(/The plan's the storage hall is a working storage hall from Steward's measured catalog[^\n]*/) ?? [null])[0];
  const designing = (since.match(/Designing (\d+) buildings?/) ?? [null, null])[1];
  const bound = since.match(/module \S+ lot (farm_1|warehouse_1): \S+ under steward\.\S+\.module\.\1/g) ?? [];
  if (farmSaid && hallSaid && /taken down, don't put items into its chests: they could be lost/.test(hallSaid) && /It sorts: 4 slots for cobblestone, iron ingot, wheat, coal/.test(hallSaid)
    && designing === '2' && bound.length === 2) ok(`${label} bound`, `${designing} designed; ${bound.join(' | ').slice(0, 220)}`);
  else return fail(`${label} bound`, `farm said ${!!farmSaid}, hall said ${!!hallSaid}, designing ${designing}, bound ${JSON.stringify(bound)}; ${composeLine.slice(0, 120)}`);
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const mods = await moduleSites(placed);
  // (batch-074 review) the modules a composed town binds are the catalog's newest (ModuleCatalog.newest, which the gate then must certify):
  // storage_hall@2 since 0.74.0, (M5b) built as the plan's 4-slot sorting hall with its items
  const fv = catalogNewest('crop_farm'), hv = catalogNewest('storage_hall');
  if (fv !== newestCertified('crop_farm') || hv !== newestCertified('storage_hall')) return fail(label, `the catalog's newest crop_farm@${fv} / storage_hall@${hv} isn't certified`);
  const farmSha = JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', 'crop_farm', String(fv), 'module.json'), 'utf8')).programSha;
  const hallSha = JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', 'storage_hall', String(hv), 'module.json'), 'utf8')).programSha;
  const farm = mods.find((m) => m.key === `crop_farm@${fv}`), hall = mods.find((m) => m.key === `storage_hall@${hv}`);
  if (/^region:rg/.test(placed?.siteGroup ?? '') && farm && hall && farmSha.startsWith(farm.sha) && hallSha.startsWith(hall.sha) && farm.params.width === 9 && hall.params.bulk === 2
    && hall.params.slots === 4 && ['cobblestone', 'iron_ingot', 'wheat', 'coal'].every((k, u) => hall.params[`item${u + 1}`] === k) && !/plain hall/.test(hallSaid))
    ok(label, `${built.placed} placed (${placed.siteGroup}); ${farm.sid} = ${farm.blueprint} ${JSON.stringify(farm.params)}; ${hall.sid} = ${hall.blueprint} ${JSON.stringify(hall.params)}`);
  else return fail(label, `entry ${placed?.siteGroup}; module sites ${JSON.stringify(mods).slice(0, 300)}`);
  // the field is watered: IRR's sources settled (the fluids stage)
  const fluids = since.match(/stage fluids[^\n]*/g) ?? [];
  if (fluids.some((l) => /placed/.test(l))) ok(`${label} water`, fluids.at(-1).slice(0, 100));
  else fail(`${label} water`, `fluids stage ${fluids.join(' | ').slice(0, 200) || 'none'}`);
  // (M5b) the hall's fill: FK filled each filter hopper with its slot's item (41) and the 4 fillers, on a first realise
  const want = ['cobblestone', 'iron_ingot', 'wheat', 'coal'];
  const fk = await dev.request('dev.fk.state', { site: hall.sid }).catch(() => null);
  const holds = (fk?.containers ?? []).map((c) => c.holds);
  if (fk?.phase === 'UNLOCKED' && holds.length === 4 && holds.every((m, u) => m?.[`minecraft:${want[u]}`] === 41 && m?.['minecraft:petrified_oak_slab'] === 4)) ok(`${label} fill`, 'UNLOCKED; every filter hopper 41 + 4 slabs');
  else return fail(`${label} fill`, JSON.stringify(fk).slice(0, 300));
  // a short mix into its input chest sorts in place: 64 cobblestone to slot 1, 64 coal to slot 4, 64 dirt to the overflow, the filters as filled;
  // conserved: what went in is in the hall, item for item
  const sb = await siteBox(hall.sid);
  const hc = sb ? await devModule({ op: 'hallCargo', owner: `steward_mc:settlement/${id}`, message: '', site: hall.sid }) : null;
  const inputCell = (hc?.cells ?? []).find((c) => c.kind === 'INPUT')?.at;
  if (!inputCell) return fail(`${label} sorts`, `no input cell for ${hall.sid}: ${JSON.stringify(hc)?.slice(0, 200)}`);
  const cs0 = await devModule({ op: 'containers', box: sb });
  const fed = { 'minecraft:cobblestone': 64, 'minecraft:coal': 64, 'minecraft:dirt': 64 };
  await devModule({ op: 'putItems', at: inputCell, stacks: Object.entries(fed).map(([k, count], slot) => ({ slot, id: k, count })) });
  let cs1 = null, judged = null;
  for (let t = 0; t < 240 && !(judged?.drained && judged.ok); t += 5) {
    await sleep(5000);
    cs1 = await devModule({ op: 'containers', box: sb });
    judged = judgeSort({ cells: hc.cells, before: cs0, after: cs1, fed, items: want.map((k) => `minecraft:${k}`) });
  }
  const conserved = Object.entries(fed).every(([k, n]) => (cs1?.totals?.[k] ?? 0) - (cs0?.totals?.[k] ?? 0) === n);
  if (judged?.ok && conserved) ok(`${label} sorts`, '192 items in: 64 cobblestone in slot 1, 64 coal in slot 4, 64 dirt in the overflow; the filters as filled');
  else return fail(`${label} sorts`, `${(judged?.why ?? ['no cells']).join('; ').slice(0, 300)}; conserved ${conserved}`);
  // cargo in the hall: the town's undo is refused and said with exactly the 192 put in (the fill, 4 x 45, is never counted), nothing removed
  from = logSize();
  const undoSaid = await cmd(`/steward undo ${id}`);
  await sleep(5000);
  const said = `${undoSaid}\n${logSince(from)}`.match(/Undo stopped: the storage hall still holds 192 items in \d+ chests and hoppers; empty it first[^\n]*/);
  const last0 = settlements().find((x) => x.id === id)?.log.at(-1);
  if (said && last0?.kind !== 'PROJECT_REMOVED') ok(`${label} undo refused`, said[0].slice(0, 160));
  else return fail(`${label} undo refused`, `said ${!!said}; last ${last0?.kind}; ${String(undoSaid).slice(0, 200)} ${logSince(from).slice(-300)}`);
  // emptied but for the filter hoppers (their fill is ours, the fillers can't be taken): the undo goes through
  const cs2 = await devModule({ op: 'containers', box: sb });
  for (const c of cs2?.containers ?? []) if (!c.slots.some(([, k]) => k === 'minecraft:petrified_oak_slab')) await devModule({ op: 'clearContainers', box: [...c.at, ...c.at] });
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 120 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  // (GPT review P2) the probe must answer both counts as numbers: a failed probe never passes as "no slab loose"
  const slabs = await dev.request('dev.fk.slabs', { pos: inputCell }).catch((e) => ({ error: String(e) }));
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length && slabs.entities === 0 && slabs.player === 0) ok(`${label} undo`, `${last.text}; no slab loose`);
  else fail(`${label} undo`, `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length}); slabs ${JSON.stringify(slabs)}; ${logSince(from).split('\n').filter((l) => /CHAT|Undo/i.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
}

/**
 * (slice M5-SCULPT, docs/MODULES.md B3) A composed plan naming working modules on a build that doesn't take it: the card's buildings go on Steward's
 * streets, and each module lot is left out and said before anything is spent; the card's farm and storage hall (the buildings the module lots stand
 * for) are not laid out or designed. Cancelled once the designs are asked for (sim, $0). (slice M5-SCULPT-2) A sculpt card whose plan carries the
 * shaping now takes its plan (composed-sculpt), so the trigger here is uneven ground: a stone pillar 25 high in the surveyed square.
 */
async function composedModulesStreetFlow() {
  const label = 'composed modules street';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 95000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward dev modules {}');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Uneven Hamlet';
  card.site.terrain = 'find';
  // (slice M5-SCULPT-2) the ground made uneven past VPlan.FLAT_RANGE (12): a pillar beside the stone, inside the surveyed square
  await cmd('/execute at @p run fill ~20 ~ ~20 ~20 ~25 ~20 minecraft:stone');
  // the buildings the plan's module lots stand for: the farm (its crop farm's `for`) and the storage hall (its hall's lot type)
  card.program.push({ role: 'village field', type: 'farm', count: 1, footprint: 'M', landmark: false, notes: 'Wheat for the village' },
    { role: 'storage hall', type: 'storage_hall', count: 1, footprint: 'M', landmark: false, notes: 'Keeps the stores in order' });
  const total = card.program.reduce((a, b) => a + b.count, 0);
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'composed_modules.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a farming village that feeds itself and keeps its stores in order`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
  await closeScreens();
  from = logSize();
  await cmd(`/steward start ${id} ${total} 30`);
  const layout = await waitLog(from, /Layout: (\d+) lots? on the street(?: \((\d+) did not fit\))?/, 120_000);
  if (!layout) return fail(label, `no layout; ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
  let since = logSince(from);
  const farmSaid = /The plan's the village field is left out of the town: the ground isn't flat enough for its plan, so the town is laid out on Steward's streets, where the working crop farm can't be placed yet\. It isn't designed as an ordinary building in its place\./.test(since);
  const hallSaid = /The plan's the storage hall is left out of the town: the ground isn't flat enough for its plan, so the town is laid out on Steward's streets, where the working storage hall can't be placed yet\./.test(since);
  const leftOut = since.match(/plan modules of \S+ left out of the card's layout: (\d+) lot\(s\), (\d+) left/);
  const laid = Number(layout[1]) + Number(layout[2] ?? 0);
  const fromPlan = /Laying out the village from its plan/.test(since);
  const ground = since.match(/survey: [^\n]*ground y (-?\d+)\.\.(-?\d+)/);
  if (!(farmSaid && hallSaid && leftOut?.[1] === '2' && Number(leftOut[2]) === total - 2 && laid === total - 2 && !fromPlan))
    return fail(label, `farm said ${farmSaid}, hall said ${hallSaid}, ${leftOut?.[0]}, laid ${laid} of ${total}, from plan ${fromPlan}; ground ${ground?.[1]}..${ground?.[2]}`);
  // the designs asked for are the street's lots only (the bible first, approved)
  let designing = null;
  const end = Date.now() + 240_000;
  let at = from;
  while (Date.now() < end && !designing) {
    since = logSince(at);
    if (/Style bible ready/.test(since)) { at = logSize(); await cmd(`/steward approve ${id}`); }
    designing = (logSince(from).match(/Designing (\d+) buildings?/) ?? [null, null])[1];
    if (!designing) await sleep(1000);
  }
  await cmd(`/steward cancel ${id}`);
  if (designing !== null && Number(designing) <= Number(layout[1])) ok(label, `${layout[0]} (${total} asked, 2 module lots left out, said); designing ${designing}`);
  else fail(label, `designing ${designing} of ${layout[1]} laid out`);
}

/**
 * (slice M5-SCULPT-2) Fixture 1's real composed plan (fixtures/real/composed_modules_real_1.json: a market town with a carved river, a channel
 * connector from claim_w via claim_s to claim_e, and a 16-slot sorting storage hall), its ordinary lots trimmed to the quay and a townhouse so the
 * run stays short, on a sculpt card: Start takes the plan (VPlan passes sculpt when the kept plan carries the shaping), keeps the hall as the
 * catalog's module and carves the river. Never the street, never the hall designed as an ordinary building.
 */
function sculptAnswer() {
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'real', 'composed_modules_real_1.json'), 'utf8')).answer;
  const prog = answer.plan.zones[0].program;
  prog.lots = prog.lots.filter((l) => ['storage_hall_1', 'shop_4', 'house_1'].includes(l.id));
  return answer;
}

function sculptCard(name) {
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = name;
  card.site = { text: 'A market town on a river carved across the plains.', template: 'waterfront', terrain: 'sculpt', size: 'M' };
  card.program = [
    { role: 'storage hall', type: 'storage_hall', count: 1, footprint: 'XL', landmark: true, notes: "Big hall that sorts the town's goods.", placement: 'central' },
    { role: 'river quay and boathouse', type: 'shop', count: 1, footprint: 'M', landmark: false, placement: 'near_water' },
    { role: 'townhouse', type: 'house', count: 1, footprint: 'S', landmark: false }];
  return card;
}

/** What a sculpt build said and placed: the plan path, the hall bound (never left out, never designed), the river's water. */
async function sculptChecks(label, id, since) {
  const fromPlan = /Laying out the village from its plan/.test(since);
  // (the plan's own lots are said as a street layout too: the street fallback is told by the left-out modules, logged before anything is spent)
  const street = since.match(/plan modules of \S+ left out of the card's layout[^\n]*/)?.[0];
  const leftOut = since.match(/The plan's [^\n]* is left out of the town: [^\n]*/)?.[0];
  const hallSaid = since.match(/The plan's storage hall is a working storage hall from Steward's measured catalog[^\n]*/)?.[0] ?? '';
  const designing = (since.match(/Designing (\d+) buildings?/) ?? [null, null])[1];
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const mods = await moduleSites(placed);
  const hall = mods.find((m) => /^storage_hall@/.test(m.key));
  if (fromPlan && !street && !leftOut && hallSaid && designing === '2' && /^region:/.test(placed?.siteGroup ?? '') && hall?.params?.slots === 16 && hall.params.bulk === 4)
    ok(`${label} plan`, `the plan taken on a sculpt card (${placed.siteGroup}); hall ${hall.key} ${hall.params.slots} slots; ${designing} designed; ${hallSaid.slice(0, 120)}`);
  else return fail(`${label} plan`, `from plan ${fromPlan}; street ${street}; left out ${leftOut?.slice(0, 160)}; hall said ${!!hallSaid}; designing ${designing}; entry ${placed?.siteGroup}; module sites ${JSON.stringify(mods).slice(0, 200)}`), null;
  // the river: its course carved and its water settled (the fluids stage), Architect's channel.course
  const fluids = since.match(/stage fluids[^\n]*/g) ?? [];
  if (fluids.some((l) => /placed/.test(l))) ok(`${label} river`, fluids.at(-1).slice(0, 120));
  else fail(`${label} river`, `fluids stage ${fluids.join(' | ').slice(0, 200) || 'none'}`);
  return placed;
}

async function composedSculptFlow() {
  try {
    return await composedSculptFlowBody();
  } finally {
    await cmd('/steward dev modules {}').catch(() => null);
  }
}

async function composedSculptFlowBody() {
  const label = 'composed sculpt';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 98000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await clearAnimals();
  await composedSource();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev sim_answer card ${JSON.stringify(sculptCard('River Market'))}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(sculptAnswer())}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a market town on a carved river with a big storage hall that sorts the town's goods`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  await waitLog(from, /Laying out the village from its plan|left out of the card's layout/, 120_000);
  const claim = settlements().find((x) => x.id === id).claim;
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius + 4}`);
  const built = await buildThrough(id, from, label, false, null, 1_200_000);
  if (!built) return;
  const placed = await sculptChecks(label, id, logSince(from));
  if (!placed) return;
  // undone: the town and its river (drained first)
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 240 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length) ok(`${label} undo`, last.text.slice(0, 160));
  else fail(`${label} undo`, `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length})`);
}

/**
 * (slice M5-SCULPT-2) The same sculpt town built from materials: the plan taken, the hall bound under its lot cap, the river carved; the carve and its
 * water are free held work (never in the bill), its lining (clay, mud, moss) is billed as the plan's parts and drawn from the stockpile. Conservation:
 * the stockpile's loss is what the region's sites drew, item by item; undone, every consumed unit comes back once, nothing stands, and the world in
 * the build's boxes is as before.
 *
 * (B092-FIX, batch 092 GPT review P2) The quote is the structured one: the realised artifact's quoteApproved (dev.region.quote) with its lot entries,
 * read at the placement approval (before the land changes), and the stockpile's draws must equal it item by item over both sides
 * (tools/lib/quote-draws.mjs: an extra draw of any item fails). `crash`: the lining is fed a little at a time, and once the river's paid lining has
 * drawn part of its bill with more to draw (the carve and the water free held work under way), the client is halted uncleanly (nothing saved) and
 * restarted; the reconcile keeps draws = charges with no overshoot, the town finishes, and the same quote = draws, refund, conservation and world
 * checks run over the whole build (a duplicate lining debit after the restart would show as a draw past the quote).
 *
 * (B092-LEFT, batch 092 GPT review P2: the crash points left) `crash` names where the client is halted uncleanly (nothing saved) and restarted:
 * - true ('lining'): part way through the river's paid lining, as above;
 * - 'carve': while the river's free carve is written (its forms stage placing, the terrain sites going down), jobs slowed to widen the window;
 * - 'water': while the river's free water is written (its fluids stage placing, before the batch is done), jobs slowed;
 * - 'refund': built, saved (as an autosave would), then undone with jobs slowed, and halted once the stockpile has credited some of the sites'
 *   refunds and not all (the group's removal not done). After the restart the removal finishes (on its own, else the player undoes again).
 * After each restart the reconcile and the same checks run: draws = charges, quote = draws, every consumed unit refunded exactly once (nothing
 * minted by a refund credited twice, nothing lost by one dropped), delivered = stock + overflow, no site left, the world as before.
 */
async function composedSculptSurvivalFlow({ crash = false } = {}) {
  const mode = crash === true ? 'lining' : crash || null;
  const label = !mode ? 'composed sculpt survival' : mode === 'lining' ? 'composed sculpt survival crash' : `composed sculpt survival crash ${mode}`;
  const LINING = ['minecraft:clay', 'minecraft:mud', 'minecraft:moss_block'];
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, feeder = null, halted = null;
  try {
    ok(`${label} source`, await composedSource());
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 99000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'River Supply';
    await cmd(`/steward dev sim_answer card ${JSON.stringify(sculptCard(name))}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(sculptAnswer())}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a market town on a carved river with a big storage hall`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail(label, `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius + 4}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (!feeding || !dev) continue;
        const sp = await ledger().catch(() => null);
        // (B092-FIX crash) until the halt, the lining a little at a time (16 of each per poll), so the river is caught part way through its paid lining
        const items = mode === 'lining' && !halted ? Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, LINING.includes(k) ? Math.min(c, 16) : c])) : sp?.need;
        if (sp && Object.keys(items ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items }).catch(() => null);
      }
    })();
    feeding = true;
    const sp0 = await ledger();
    const snap = await snapBeforeBuild(claim, `sculpt-${mode ? `crash-${mode}-` : ''}before-${id}`);
    // (B092-LEFT) the carve and the water are written in a few seconds: jobs slowed (about 16 cells a tick) so the halt lands inside them
    if (mode === 'carve' || mode === 'water') await dev.request('dev.placement.slow', { on: true });
    from = logSize();
    await cmd(`/steward start ${id} 3 30`);
    let region = null, built = false;
    // the client's log starts again at a restart: what it said before the halt is kept
    let preHalt = '', at = from;
    const said = () => preHalt + logSince(at);
    // (B092-LEFT, GPT P1) the bridge answers a failed call {ok: false} without throwing: that is a refusal, and an answer missing any of its
    // fields is too, so a failed query never reads as "drawn 0 = paid 0 + region 0"
    const CAP_FIELDS = ['maxBill', 'paid', 'regionCharged', 'drawn', 'overshoot'];
    const capOf = async (q) => {
      const r = await dev.request('dev.bc.cap', { region, rid: 0, ...q }, { timeoutMs: 30_000 }).catch((e) => ({ ok: false, error: String(e) }));
      return capAnswer(r, CAP_FIELDS);
    };
    const sum = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    // an unclean halt (nothing saved since the last save) and a restart; the client's log before it kept
    // (B092-LEFT, GPT P1) the old client's log is read whole from this run's offset once its process has exited (nothing appended between two
    // reads is lost), before the next client starts a new one
    // (B092-LEFT-2, GPT P1) atExit runs once the old client has exited, before the next one starts (and rewrites its saves): what the halt left
    // on the disk
    const haltRestart = async (lbl, atExit = null) => {
      await dev.request('dev.stockpile.halt', { mode: 'now' }, { timeoutMs: 10_000 }).catch(() => null);
      for (let i = 0; i < 120 && client.exitCode === null; i++) await sleep(1000);
      if (client.exitCode === null) { fail(lbl, 'dev.stockpile.halt did not halt the client in 120 s'); return false; }
      dev = null;
      await sleep(4000);
      preHalt += logSince(at);
      at = 0;
      if (atExit) atExit();
      launch();
      await connect();
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      await sleep(5000);
      return true;
    };
    // (B092-LEFT) the reconcile after a halt in the build: an unclean start, draws = charges, no overshoot, nothing held at a bill cap
    const reconciled = async (lbl, where) => {
      const a = await dev.request('dev.stockpile.audit', { owner }, { timeoutMs: 120_000 }).catch((e) => ({ ok: false, error: String(e) }));
      const c2 = await capOf({});
      if (a?.ok === false || c2.refused) { fail(lbl, `${where}; audit ${a?.ok === false ? `failed: ${a.error}` : 'ok'}; ${c2.refused ?? ''}`); return null; }
      const total = plusItems(c2?.paid ?? {}, c2?.regionCharged ?? {});
      const blocked = (c2?.targets ?? []).filter((t) => t.blocked === 'bill_cap').map((t) => t.id);
      if (a.uncleanStart === true && c2 && !c2.refused && sameItems(c2.drawn, total) && !Object.keys(c2.overshoot ?? {}).length && !blocked.length)
        return ok(lbl, `${where}; after the restart drawn ${sum(c2.drawn)} = paid ${sum(c2.paid)} + region ${sum(c2.regionCharged)}, no overshoot, nothing held`), { audit: a };
      fail(lbl, `${where}; unclean ${a.uncleanStart}; cap ${JSON.stringify(c2).slice(0, 400)}; held ${blocked.join(',')}`);
      return null;
    };
    const stageRe = mode === 'carve' ? /Group g\d+: stage forms approved -> placing/ : /Group g\d+: stage fluids approved -> placing/;
    // (B092-LEFT, GPT P1) each stage's own end, never the batch's (the water is written by its fluids stage; the batch stays open for settling)
    const stageDone = mode === 'carve' ? /Group g\d+: stage forms placing -> placed/ : /Group g\d+: stage fluids placing -> placed/;
    const end = Date.now() + 2_400_000;
    let approvedAt = 0;
    // (B092-LEFT) a stall fails fast with the last state: no build progress (a stage moved, a site placed or built, a draw from the stockpile) for
    // STALL_MS, once the region exists, ends the flow naming what the region's queue still holds
    const STALL_MS = 300_000;
    const progressRe = /Region target \S+: built|Group g\d+: stage \w+ \S+ -> |Placed (?:cell )?site |Construction site \S+: built|Batch b\d+ done/g;
    let lastProgress = { n: -1, consumed: -1, at: Date.now(), checked: 0 };
    const stalled = async () => {
      if (!region || Date.now() - lastProgress.checked < 30_000) return null;
      lastProgress.checked = Date.now();
      const n = (said().match(progressRe) ?? []).length;
      const sp = await ledger().catch(() => null);
      const consumed = sum(sp?.consumed);
      if (n !== lastProgress.n || consumed !== lastProgress.consumed) { lastProgress = { n, consumed, at: Date.now(), checked: Date.now() }; return null; }
      if (Date.now() - lastProgress.at < STALL_MS) return null;
      const items = await dev.request('dev.region.items', { region }, { timeoutMs: 30_000 }).catch((e) => ({ error: String(e) }));
      const open = (items?.items ?? []).filter((i) => i.status !== 'PLACED').map((i) => `${i.key ?? i.id} ${i.status}${i.reason ? ` ${i.reason}` : ''}`);
      const lastSaid = said().split('\n').filter((l) => /\(steward\) /.test(l)).slice(-2).join(' | ');
      return `no build progress for ${Math.round((Date.now() - lastProgress.at) / 1000)} s (${n} progress lines, ${consumed} consumed); phase ${savedBuild(id)?.state?.phase}; open items ${open.slice(0, 6).join('; ') || JSON.stringify(items).slice(0, 200)}; last said ${lastSaid.slice(0, 300)}`;
    };
    while (Date.now() < end) {
      // (B092-LEFT) watching for the carve or the water: a short poll of the log, so the halt lands inside the stage
      const watching = (mode === 'carve' || mode === 'water') && !halted;
      await sleep(watching ? 150 : 3000);
      const since = said();
      // inside the stage once at least one of its terrain sites is down (written, or being written) and the stage isn't done
      const sites = watching && stageRe.test(since) ? (since.slice(since.search(stageRe)).match(/Placed cell site c\d+ \(architect:terrain\)/g) ?? []).length : 0;
      if (watching && (sites > 0 || stageDone.test(since))) {
        const lbl = `${label} halt mid-${mode}`;
        if (stageDone.test(since)) return fail(lbl, `the ${mode === 'carve' ? 'forms' : 'fluids'} stage was done before the halt: ${since.match(stageDone)?.[0]}`);
        if (!(await haltRestart(lbl))) return;
        const inside = !stageDone.test(preHalt);
        if (!inside) return fail(lbl, `the stage finished before the client halted: ${preHalt.match(stageDone)?.[0]}`);
        halted = await reconciled(lbl, `halted uncleanly with the ${mode === 'carve' ? "river's carve (forms stage)" : "river's water (fluids stage)"} placing, ${sites} terrain site(s) down and the stage not done`);
        if (!halted) return;
        continue;
      }
      if (new RegExp(`${name} is built: everything its plan laid out stands`).test(since)) { built = true; break; }
      const stall = await stalled();
      if (stall) return fail(`${label}${halted ? ' after the restart' : ''} stalled`, stall);
      const stopped = since.match(/(?:^|\s)Not placed: [^\n]*|The build stopped[^\n]*|Cancelled [^\n]*|plan modules of \S+ left out of the card's layout[^\n]*/);
      if (stopped) return fail(label, `stopped: ${stopped[0].slice(0, 300)}`);
      if (!region) region = savedBuild(id)?.vRegion ?? null;
      // (B092-FIX, GPT review P2 crash) an unclean halt once the river's paid lining has drawn part of its bill with more still to draw
      if (mode === 'lining' && region && !halted) {
        const c = await capOf({});
        const sp = await ledger().catch(() => null);
        const liningDrawn = LINING.filter((k) => (c?.drawn?.[k] ?? 0) > 0);
        const liningOwed = LINING.filter((k) => (sp?.need?.[k] ?? 0) > 0);
        if (liningDrawn.length && liningOwed.length) {
          const lbl = `${label} halt mid-lining`;
          const before = { drawn: c.drawn, consumed: sp?.consumed };
          if (!(await haltRestart(lbl))) return;
          halted = await reconciled(lbl, `halted uncleanly with the lining part drawn (${liningDrawn.map((k) => `${before.drawn[k]} ${k.slice(10)}`).join(', ')}) and owed (${liningOwed.map((k) => k.slice(10)).join(', ')})`);
          if (!halted) return;
          continue;
        }
      }
      const st = savedBuild(id)?.state;
      if (st && /^AWAITING_(BIBLE|MASSING|PLACEMENT)_APPROVAL$/.test(st.phase ?? '') && Date.now() - approvedAt > 2500) {
        approvedAt = Date.now();
        await cmd(`/steward approve ${id}`);
      }
    }
    feeding = false;
    if (mode === 'carve' || mode === 'water') await dev.request('dev.placement.slow', { on: false }).catch(() => null);
    const since = said();
    if (mode && mode !== 'refund' && !halted) fail(`${label} halt mid-${mode}`, `never halted: the ${mode} never caught part way (region ${region})`);
    // (B092-LEFT-2, GPT P1) water was left to write at the halt: the halted fluids stage's group and region (named in the log before the halt) not
    // done nor its water written before it, and after the restart a terrain site placed, before that stage is placed, that was never placed before
    // the halt (tools/lib/sculpt-halts.mjs waterLeft)
    if (mode === 'water' && halted) {
      const group = [...preHalt.matchAll(/Group (g\d+): stage fluids approved -> placing/g)].at(-1)?.[1] ?? null;
      const rg = [...preHalt.matchAll(/Region (\S+): fluids stage checked/g)].at(-1)?.[1] ?? null;
      const w = waterLeft({ preHalt, after: said().slice(preHalt.length), group, region: rg });
      if (w.ok) ok(`${label} water left at the halt`, `group ${group} of ${rg}: ${w.why}`);
      else return fail(`${label} water left at the halt`, `group ${group} of ${rg}: ${w.why}`);
    }
    if (!built) return fail(label, `not built in 40 min; region ${region}; phase ${savedBuild(id)?.state?.phase}; ${since.split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
    const placed = await sculptChecks(label, id, since);
    if (!placed) return;
    region = region ?? /^region:(.+)$/.exec(placed.siteGroup ?? '')?.[1];
    // the words: the plan's parts billed with the river's lining, the carve never called paid (words only: the quote check below is the structured one)
    {
      const lbl = `${label} bill words`;
      const bill = since.match(/From materials, the plan's ground, streets and parts need [^\n]*/)?.[0] ?? '';
      const lining = ['clay', 'mud', 'moss block'].filter((k) => new RegExp(`\\d+ ${k}\\b`).test(bill));
      const carvePaid = /carv[^\n]*(?:cost|pay|need|bill)|(?:cost|pay|bill)[^\n]*carv/i.test(since.split('\n').filter((l) => /\(steward\)|CHAT/.test(l)).join('\n'));
      if (bill && lining.length >= 1 && !carvePaid) ok(lbl, `${bill.slice(0, 200)} (lining named: ${lining.join(', ')})`);
      else fail(lbl, `bill ${bill.slice(0, 200) || 'none'}; lining ${lining.join(',')}; the carve called paid ${carvePaid}`);
    }
    // the hall's lot drew within its own cap (its measured bound), no overshoot; no region maxBill
    {
      const lbl = `${label} hall cap`;
      const c = await capOf({ lot: 'storage_hall_1' });
      const region0 = await capOf({});
      // (B092-LEFT-2, GPT P2) a refused answer, the hall's or the region's, is never "no region maxBill"
      const { ok: capOk, over } = hallCap(c, region0);
      if (capOk)
        ok(lbl, `the hall drew ${sum(c.lotCap.drawn)} within its cap of ${sum(c.lotCap.maxBill)}; no region maxBill`);
      else fail(lbl, `cap ${JSON.stringify(c).slice(0, 300)}; over ${JSON.stringify(over)}; region ${region0?.refused ? `refused: ${region0.refused}` : `maxBill ${JSON.stringify(region0?.maxBill)}`}`);
    }
    // conservation: the stockpile's loss is what the region's sites drew, item by item, the lining among it
    const spB = await ledger();
    {
      const lbl = `${label} stock = draws`;
      const c = await capOf({});
      const lost = minusItems(spB?.consumed, sp0?.consumed);
      const drawn = c?.drawn ?? {};
      const total = plusItems(c?.paid ?? {}, c?.regionCharged ?? {});
      const liningDrawn = ['minecraft:clay', 'minecraft:mud', 'minecraft:moss_block'].filter((k) => (lost[k] ?? 0) > 0);
      // (B092-FIX, batch 092 GPT review P2) the whole quote of the realised artifact and the stockpile's draws, item by item over both sides
      // (tools/lib/quote-draws.mjs): the quote is Architect's quoteApproved of exactly the realise sent (its artifact and its lot entries, the module
      // lots' bound entries among them), taken by the steward just before it and logged piece by piece with its exactness and notes; an extra draw
      // of any item, a draw past the quote or a lining drawn short of it fails (the carve and its water are in neither: free held work)
      {
        const qlbl = `${label} quote = draws`;
        const realised = [...since.matchAll(new RegExp(`realise ${id}: artifact ([0-9a-f]{64}) under key \\S+ \\((?:first|after a re-check)\\) entries (\\{[^\\n]*\\})`, 'g'))].at(-1);
        const quoted = realised ? [...since.slice(0, realised.index).matchAll(new RegExp(`composed modules ${id} quote ([0-9a-f]{64}): (\\{.*?\\}) \\(exact (true|false), notes \\[(.*)\\]\\)$`, 'gm'))].at(-1) : null;
        if (!realised || !quoted || quoted[1] !== realised[1]) return fail(qlbl, `no quote of the last realise (realise ${realised?.[1]?.slice(0, 12) ?? 'none'}; quote ${quoted?.[1]?.slice(0, 12) ?? 'none'})`);
        let parts = null, entries = null;
        try { parts = JSON.parse(quoted[2]); entries = JSON.parse(realised[2]); } catch (e) { return fail(qlbl, `the quote's pieces or the realise's entries unreadable: ${e.message}`); }
        // (B092-LEFT, batch 092 GPT review P2) the quote's lot pieces are exactly the realise's entries: a lot quoted then left a pad (fitting,
        // palette) under the same artifact, or a lot realised unquoted, fails
        const lotsMiss = lotsOff(parts, entries);
        if (lotsMiss.length) return fail(qlbl, `the quote's lots aren't the realise's: ${lotsMiss.join(', ')} (entries ${Object.keys(entries).join(', ')})`);
        const quote = { bom: partsTotal(parts), exact: quoted[3] === 'true', notes: [quoted[4]] };
        const drew = drawsBetween(sp0, spB);
        const j = judgeQuote(quote, drew, LINING);
        const liningQuoted = LINING.filter((k) => (quote.bom[k] ?? 0) > 0);
        if (liningQuoted.length && !j.fails.length)
          ok(qlbl, `the realised artifact's quote (lots = the realise's ${Object.keys(entries).length} entries; ${sum(quote.bom)} units over ${Object.keys(quote.bom).length} items in ${Object.keys(parts).length} pieces, exact ${quote.exact}) against the stockpile's draws (${sum(drew)} over ${Object.keys(drew).length}): nothing unquoted, nothing past it, lining ${liningQuoted.map((k) => `${drew[k] ?? 0}/${quote.bom[k]} ${k.slice(10)}`).join(', ')}; under the quote (its upper bound): ${j.short.slice(0, 8).join(', ') || 'none'}`);
        else return fail(qlbl, `lining quoted ${liningQuoted.join(',') || 'none'}; ${j.fails.slice(0, 10).join(', ') || 'no fails'}; under ${j.short.slice(0, 6).join(', ')}; pieces ${Object.keys(parts).join(', ')}`);
      }
      if (c && !c.refused && sameItems(lost, drawn) && sameItems(drawn, total) && liningDrawn.length)
        ok(lbl, `the stockpile lost ${sum(lost)} units over ${Object.keys(lost).length} items, exactly what the sites drew (paid ${sum(c.paid)} + region ${sum(c.regionCharged)}); lining ${liningDrawn.map((k) => `${lost[k]} ${k.slice(10)}`).join(', ')}`);
      else fail(lbl, `lost-drawn ${JSON.stringify(minusItems(lost, drawn)).slice(0, 200)}; drawn-total ${JSON.stringify(minusItems(drawn, total)).slice(0, 200)}; lining ${liningDrawn.join(',')}; ${JSON.stringify(c).slice(0, 200)}`);
    }
    let lastOp = null;
    const removedBy = async (ms) => {
      for (const until = Date.now() + ms; Date.now() < until && lastOp?.kind !== 'PROJECT_REMOVED';) {
        await sleep(2000);
        lastOp = settlements().find((x) => x.id === id)?.log.at(-1);
      }
      return lastOp?.kind === 'PROJECT_REMOVED';
    };
    if (mode === 'refund') {
      // (B092-LEFT) the built town saved as an autosave would, then undone with jobs slowed, and halted once the stockpile has credited some of the
      // sites' refunds and before every paid site is credited. (GPT P1s) Each paid site's record (Architect's ledger, `paid` by key) is read
      // before the undo; the halt must leave at least one paid site uncredited; and across the halt every paid site is credited exactly what it
      // consumed, once. (B092-LEFT-2, GPT P1) Once judged against the ledger saved at the halt, never by what is credited again after it
      const lbl = `${label} halt mid-refund`;
      const bar = await saveBarrier(dev).then((x) => x.how, (e) => `failed: ${e?.message ?? e}`);
      if (/^failed/.test(bar)) return fail(lbl, `the built town couldn't be saved before the undo: ${bar}`);
      const st0 = await dev.request('dev.stockpile.state', { owner }, { timeoutMs: 60_000 }).catch((e) => ({ ok: false, error: String(e) }));
      const paidBy = Object.fromEntries(Object.entries(st0?.stockpile?.ledger?.paid ?? {}).map(([k, m]) => [k, Object.fromEntries(Object.entries(m ?? {}).filter(([, n]) => n > 0))])
        .filter(([, m]) => Object.keys(m).length));
      if (st0?.ok === false || !Object.keys(paidBy).length) return fail(lbl, `no paid site records before the undo: ${st0?.error ?? JSON.stringify(st0?.stockpile?.ledger ?? null).slice(0, 200)}`);
      await dev.request('dev.placement.slow', { on: true });
      // (B092-LEFT-2, GPT P1/P2) a credit is a refund line that gave something back (an empty "returned {}" is none); whether it was kept is
      // read from the ledger saved at the halt (Architect's stockpiles.json once the client exited), never inferred from what is made again
      const credits = (text) => creditsOf(text, owner);
      const stockFile = path.join(WORLD, 'architect', 'stockpiles.json');
      const doneRe = /Removal done of group g\d+/;
      const mark = said().length;
      await cmd(`/steward undo ${id}`);
      let done = false, seen = [];
      for (const until = Date.now() + 600_000; Date.now() < until;) {
        await sleep(100);
        const u = said().slice(mark);
        seen = credits(u).filter((c) => creditedSome(c) && paidBy[c.key]);
        done = doneRe.test(u);
        if (seen.length > 0 || done) break;
      }
      if (done || !seen.length) return fail(lbl, `the removal ${done ? 'was done' : 'credited no paid site'} before the halt`);
      let saved = null, savedErr = null;
      if (!(await haltRestart(lbl, () => { try { saved = savedLedger(stockFile, owner); } catch (e) { savedErr = String(e?.message ?? e); } }))) return;
      if (!saved) return fail(lbl, `the ledger saved at the halt couldn't be read: ${savedErr}`);
      const atHalt = credits(preHalt.slice(mark));
      if (doneRe.test(preHalt.slice(mark))) return fail(lbl, `the removal finished before the client halted (${atHalt.length} credit(s))`);
      const creditedBefore = atHalt.filter((c) => creditedSome(c) && paidBy[c.key]);
      if (!creditedBefore.length) return fail(lbl, 'no paid site credited anything before the halt');
      const a = await dev.request('dev.stockpile.audit', { owner }, { timeoutMs: 120_000 }).catch((e) => ({ ok: false, error: String(e) }));
      // automatic recovery is required: the removal finishes after the restart with no second undo
      if (!(await removedBy(600_000))) return fail(lbl, `the undo didn't finish on its own after the restart (last op ${lastOp?.kind}); no second undo is sent`);
      await sleep(5000);
      // per paid site against the saved ledger (tools/lib/sculpt-halts.mjs refundOnce): credited there, exactly its record before the halt and
      // nothing again after it; not credited there, exactly its record once after the restart
      const after = credits(logSince(0));
      const r = refundOnce({ paidBy, saved, before: atHalt, after });
      if (!r.owed.length) return fail(lbl, `every paid site (${Object.keys(paidBy).length}) was credited in the ledger saved at the halt: nothing owed at it`);
      if (a?.ok !== false && a.uncleanStart === true && !r.off.length)
        ok(lbl, `halted uncleanly with ${creditedBefore.length} paid credit(s) made; the ledger saved at the halt: ${r.durable.length} credited, ${r.owed.length} of ${Object.keys(paidBy).length} paid site(s) still owed (e.g. ${r.owed[0]}); after the restart the undo finished on its own; every paid site credited exactly what it consumed, once (${after.filter((c) => creditedSome(c)).length} credited after the restart, ${after.filter((c) => c.again).length} already credited)`);
      else return fail(lbl, `unclean ${a?.uncleanStart}${a?.ok === false ? ` (audit failed: ${a.error})` : ''}; per site: ${r.off.slice(0, 8).join('; ')}`);
    } else {
      await cmd(`/steward undo ${id}`);
      await removedBy(600_000);
    }
    await sleep(10_000);
    const spR = await ledger();
    const off = [];
    for (const [item, all] of Object.entries(spB?.consumed ?? {})) {
      const used = all - (spB.returned?.[item] ?? 0) - (spB.refundOverflow?.[item] ?? 0);
      if (used <= 0) continue;
      const back = (spR?.returned?.[item] ?? 0) + (spR?.refundOverflow?.[item] ?? 0) - (spB.returned?.[item] ?? 0) - (spB.refundOverflow?.[item] ?? 0);
      if (back !== used) off.push(`${item} ${back}/${used}`);
    }
    if (overflowGrew(spB, spR)) off.push(overflowGrew(spB, spR));
    if (lastOp?.kind === 'PROJECT_REMOVED' && off.length === 0) ok(`${label} refund`, `${lastOp.text.slice(0, 120)}; every consumed unit came back (${sum(spB?.consumed)})`);
    else fail(`${label} refund`, `${lastOp?.kind}; refunds off: ${off.slice(0, 8).join(', ')}`);
    const leak = [];
    for (const item of new Set([...Object.keys(spR?.delivered ?? {}), ...Object.keys(spR?.stock ?? {}), ...Object.keys(spR?.refundOverflow ?? {})])) {
      const inn = spR?.delivered?.[item] ?? 0, out = (spR?.stock?.[item] ?? 0) + (spR?.refundOverflow?.[item] ?? 0);
      if (inn !== out) leak.push(`${item} in ${inn} / held ${out}`);
    }
    const standing = [...(spR?.sites ?? []), ...(spR?.tiles ?? [])].filter((x) => x.state !== 'REMOVED' && !/stockpile/i.test(`${x.kind} ${x.id}`));
    if (overflowGrew(sp0, spR)) leak.push(overflowGrew(sp0, spR));
    if (spR && leak.length === 0 && standing.length === 0) ok(`${label} conserved`, `delivered = stock + overflow for ${Object.keys(spR.delivered ?? {}).length} items; no site or tile left standing (${(spB?.tiles ?? []).length} tiles before the undo)`);
    else fail(`${label} conserved`, `${leak.slice(0, 8).join(', ')}; standing ${JSON.stringify(standing).slice(0, 200)}`);
    await undoWorldAudit(`${label} world restored`, snap, { start: sp0, built: spB, undone: spR });
  } finally {
    stop = true;
    if (feeder) await feeder;
    // (batch 093 GPT P2) placement is slowed for the carve, water and refund halts: a missed halt window returns early, so put it back here too
    if (mode && dev) await dev.request('dev.placement.slow', { on: false }).catch(() => null);
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (B092-LEFT; B092-FIX's verifier leftover) A stale artifact on a sculpt site, end to end: the sculpt survival town held at its placement approval,
 * its ledger read, then pillars stood on the plan's land so Architect refuses the realise ARTIFACT_STALE (its re-survey of the
 * plan's tiles). SettlementRunner.sendApproved's stale handler stops a sculpt site at VPlan.staleRecheckStop before any pin, quote again, realise
 * or spend: the stop said to the player, no re-check (no second realise, no other artifact), nothing drawn (stock and consumed as before), nothing
 * placed (no region, no placed history, the world as it stood with the pillars), the approved artifact's pin let go. The pillars taken down, a
 * new Start plans the site anew (another artifact) and reaches its placement approval; cancelled there.
 */
async function composedSculptStaleFlow() {
  const label = 'composed sculpt stale';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let pillars = [];
  try {
    ok(`${label} source`, await composedSource());
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 96500 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'River Stale';
    await cmd(`/steward dev sim_answer card ${JSON.stringify(sculptCard(name))}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(sculptAnswer())}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a market town on a carved river with a big storage hall`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius + 4}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    from = logSize();
    await cmd(`/steward start ${id} 3 30`);
    // the bible and the massings approved; held at the placement approval
    let st = null;
    for (const end = Date.now() + 1_200_000; Date.now() < end;) {
      await sleep(3000);
      st = savedBuild(id)?.state;
      if (st?.phase === 'AWAITING_PLACEMENT_APPROVAL') break;
      if (/^AWAITING_(BIBLE|MASSING)_APPROVAL$/.test(st?.phase ?? '')) await cmd(`/steward approve ${id}`);
      if (/^(DONE|FAILED|CANCELLED)$/.test(st?.phase ?? '')) break;
    }
    const sha = logSince(from).match(new RegExp(`plan of ${id}: artifact ([0-9a-f]{64})`))?.[1] ?? null;
    if (st?.phase !== 'AWAITING_PLACEMENT_APPROVAL' || !sha || !/Laying out the village from its plan/.test(logSince(from)))
      return fail(`${label} held`, `phase ${st?.phase}; artifact ${sha}; ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
    // (a crate takes only what a build owes, as a hopper would: nothing can be stocked ahead of the realise) the ledger before the approval; a
    // realise that went on would owe the town's bill (need), and draw it as it came
    const sp0 = await ledger();
    if (!sp0) return fail(`${label} held`, 'no stockpile ledger');
    // pillars over the claim at the surface: the plan's tiles' columns change under it
    const step = 8, r = claim.radius - 6;
    for (let dx = -r; dx <= r; dx += step) for (let dz = -r; dz <= r; dz += step) pillars.push([claim.centerX + dx, claim.centerZ + dz]);
    for (const [x, z] of pillars) await cmd(`/execute positioned ${x} 0 ${z} positioned over world_surface run fill ~ ~ ~ ~ ~2 ~ minecraft:cobblestone replace air`);
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius + 4}`);
    await clearAnimals();
    const snap = await snapBeforeBuild(claim, `sculpt-stale-${id}`);
    const pinsOf = async (s) => JSON.stringify((await dev.call('dev.coa.artifact', { sha: s }).catch(() => ({})))?.pins ?? null);
    const pinBefore = await pinsOf(sha);
    // (B092-LEFT, GPT P1) Architect's artifact store as it stands before the approval: every artifact (<sha>.json) and pins file (<sha>.pins.json,
    // written at every pin and unpin) with its time, so any artifact made or any pin written while the stop is handled shows
    // (B092-LEFT-2, GPT P1/P2) every file with its size, time and inode (tools/lib/sculpt-halts.mjs artifactSnapshot); a store that can't be read
    // fails, never reads as an empty one
    const artDir = path.join(WORLD, 'architect-regions', 'artifacts');
    const artFiles = () => { try { return { files: artifactSnapshot(artDir) }; } catch (e) { return { error: String(e?.message ?? e) }; } };
    const art0 = artFiles();
    if (art0.error || !Object.keys(art0.files).length) return fail(`${label} held`, `Architect's artifact store unreadable or empty before the approval: ${art0.error ?? 'no files'}`);
    // (B092-LEFT-2, GPT P1) the plan checks this settlement entered (Composer.check, counted at its entry in a development environment:
    // /steward dev checks) before the approval
    const checksOf = async () => Number((await cmd(`/steward dev checks ${id}`)).match(new RegExp(`checks ${id} (\\d+)`))?.[1] ?? NaN);
    const checks0 = await checksOf();
    if (!Number.isInteger(checks0) || checks0 < 1) return fail(`${label} held`, `the plan checks entered before the approval: ${checks0} (the probe answers none, or this plan was never checked)`);
    from = logSize();
    const stopRe = /the land changed under the shaped site while its buildings were designed[^\n]*start the build again to plan the site anew/;
    // approved; the composed quote of a town from materials is inexact (natural cells may stand), so its bills are held and asked: approved too
    let stopped = null, approvals = 0;
    for (let lastApprove = 0, end = Date.now() + 600_000; Date.now() < end && !(stopped = logSince(from).match(stopRe));) {
      const p = savedBuild(id)?.state?.phase;
      if (p === 'AWAITING_PLACEMENT_APPROVAL' && Date.now() - lastApprove > 5000) { lastApprove = Date.now(); approvals++; await cmd(`/steward approve ${id}`); }
      if (/^(DONE|FAILED|CANCELLED)$/.test(p ?? '') && !logSince(from).match(stopRe)) { await sleep(3000); stopped = logSince(from).match(stopRe); break; }
      await sleep(1000);
    }
    await sleep(8000);
    const since = logSince(from);
    const chat = since.split('\n').filter((l) => /CHAT/.test(l));
    // the stop: Architect's stale refusal, the sculpt stop logged and said, and no re-check
    {
      const lbl = `${label} stop`;
      const staleSeen = new RegExp(`${id}: the artifact ${sha} is stale`).test(since);
      const sculptStop = new RegExp(`${id}: a stale artifact on a sculpted site: stopped, not checked again`).test(since);
      const said = chat.find((l) => stopRe.test(l));
      const recheck = /checking it again/.test(since);
      if (stopped && staleSeen && sculptStop && said && !recheck) ok(lbl, said.replace(/^.*\[CHAT\] /, '').slice(0, 220));
      else fail(lbl, `stale ${staleSeen}; sculpt stop ${sculptStop}; said ${!!said}; re-check said ${recheck}; ${chat.slice(-3).join(' | ').slice(0, 300)}`);
    }
    // nothing more pinned, quoted or realised: one realise (the stale one), none after a re-check, no other artifact; the approved one let go
    {
      const lbl = `${label} no re-check`;
      const realises = [...since.matchAll(new RegExp(`realise ${id}: artifact ([0-9a-f]{64}) under key \\S+ \\((first|after a re-check)\\)`, 'g'))];
      const others = [...since.matchAll(new RegExp(`plan of ${id}: artifact ([0-9a-f]{64})`, 'g'))];
      const quotes = [...since.matchAll(new RegExp(`composed modules ${id} quote ([0-9a-f]{64})`, 'g'))];
      const pinAfter = await pinsOf(sha);
      // bounded at the refusal: every quote of the approved artifact before its one realise, at most one per approval, none after the stale answer
      const staleAt = since.search(new RegExp(`${id}: the artifact ${sha} is stale`));
      const realiseAt = realises[0]?.index ?? -1;
      const quotesOk = quotes.length >= 1 && quotes.length <= approvals && quotes.every((q) => q[1] === sha && q.index < realiseAt) && realiseAt < staleAt;
      // Composer.check never ran: Architect logs "Plan check: read N volumes" for each check of this plan (its river reads volumes); none after
      // the stale answer (the positive control, that a check of this plan logs it, is the new Start's below)
      const checksAfter = staleAt < 0 ? -1 : (since.slice(staleAt).match(/\(architect\) Plan check: /g) ?? []).length;
      if (realises.length === 1 && realises[0][1] === sha && realises[0][2] === 'first' && others.length === 0 && quotesOk && checksAfter === 0
        && pinBefore.includes(owner) && !pinAfter.includes(owner))
        ok(lbl, `one realise of ${sha.slice(0, 12)} (refused stale) after ${approvals} approval(s); ${quotes.length} quote(s), all of it and before the realise, none after; no plan check line after the stale answer (its pin let go: ${pinBefore} -> ${pinAfter})`);
      else fail(lbl, `realises ${realises.map((x) => `${x[1].slice(0, 8)} ${x[2]}`).join('; ')}; other plans ${others.length}; quotes ${quotes.map((q) => `${q[1].slice(0, 8)}@${q.index}`).join(',')} (realise @${realiseAt}, stale @${staleAt}, ok ${quotesOk}); plan checks after ${checksAfter}; pins ${pinBefore} -> ${pinAfter}`);
    }
    // nothing drawn or charged: the stock and the consumed as before the approval, nothing owed
    const sp1 = await ledger();
    {
      const lbl = `${label} no charge`;
      const drew = drawsBetween(sp0, sp1);
      const stockOff = minusItems(sp1?.stock, sp0?.stock);
      const owed = Object.keys(sp1?.need ?? {});
      if (sp1 && !Object.keys(drew).length && !Object.keys(stockOff).length && !Object.keys(minusItems(sp0?.stock, sp1?.stock)).length && !owed.length)
        ok(lbl, `nothing drawn, consumed and stock as before (${Object.values(sp1.consumed ?? {}).reduce((a, b) => a + b, 0)} consumed), nothing owed (no bill put on the stockpile)`);
      else fail(lbl, `drew ${JSON.stringify(drew)}; stock moved ${JSON.stringify(minusItems(sp1?.stock, sp0?.stock))}/${JSON.stringify(minusItems(sp0?.stock, sp1?.stock))}; owed ${owed.join(',')}`);
    }
    // nothing placed: no region, no placed history, the build ended, and the world in the claim as it stood with the pillars
    {
      const lbl = `${label} nothing placed`;
      const b = savedBuild(id);
      const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED');
      const exclude = crateBoxes(sp0, sp1, sp1);
      const d = snap?.error ? { error: snap.error } : await dev.call('dev.region.hash', { box: snap.box, mode: 'diff', file: snap.file, exclude, limit: 10_000 }, { timeoutMs: 1_800_000 })
        .catch((e) => ({ error: String(e?.message ?? e) }));
      const cells = (d?.list ?? []).filter((m) => !/^(growth|grazed)$/.test(String(m.class)));
      const regions = since.match(/Group g\d+: stage \w+ approved -> placing/g) ?? [];
      if (!d?.error && !b?.vRegion && !placed.length && !regions.length && !cells.length && /^(FAILED|CANCELLED|DONE)$|^$/.test(b?.state?.phase ?? ''))
        ok(lbl, `no region, no placed history, no stage placing; the claim's ${d.checked ?? 'boxed'} cells as they stood (phase ${b?.state?.phase ?? 'ended'})`);
      else fail(lbl, `region ${b?.vRegion}; placed ${placed.length}; stages ${regions.length}; phase ${b?.state?.phase}; ${d?.error ?? `${cells.length} cell(s) differ, e.g. ${cells.slice(0, 4).map((m) => `${m.pos} ${m.was} -> ${m.now} (${m.class})`).join('; ').slice(0, 300)}`}`);
    }
    // the pillars down; a new Start plans the site anew (another artifact) and lays out from it, held at its placement approval
    for (const [x, z] of pillars) await cmd(`/fill ${x} -60 ${z} ${x} 300 ${z} minecraft:air replace minecraft:cobblestone`);
    pillars = [];
    // (B092-LEFT-2, GPT P1; its early review P1) read as late as can be, the pillars down, immediately before the new Start: no plan check entered
    // since the approval (the probe counts a check at its entry, a check that fails early or ends late among them), and in Architect's artifact
    // store nothing added, removed or changed but the approved artifact let go (its pins file, its body swept to a tombstone): no artifact made,
    // no other one pinned, unpinned or swept, whatever the sweep left (tools/lib/sculpt-halts.mjs artifactChanges)
    const checks1 = await checksOf();
    {
      const lbl = `${label} nothing checked or pinned`;
      const art1 = artFiles();
      const changes = art1.error ? null : artifactChanges(art0.files, art1.files, sha);
      const shaFiles = art1.error ? [] : Object.keys(art1.files).filter((n) => n.startsWith(sha));
      let pinsNow = null;
      try { pinsNow = shaFiles.includes(`${sha}.pins.json`) ? JSON.parse(fs.readFileSync(path.join(artDir, `${sha}.pins.json`), 'utf8')).owners ?? [] : []; } catch (e) { pinsNow = null; }
      if (checks1 === checks0 && changes && !changes.length && Array.isArray(pinsNow) && !pinsNow.includes(owner))
        ok(lbl, `plan checks entered ${checks0} -> ${checks1}; the artifact store (${Object.keys(art0.files).length} files before) changed only by the approved artifact let go (its files now: ${shaFiles.map((n) => n.slice(65)).join(', ') || 'none'}; pins ${JSON.stringify(pinsNow)})`);
      else fail(lbl, `plan checks entered ${checks0} -> ${checks1}; store ${art1.error ? `unreadable: ${art1.error}` : `changes ${changes.slice(0, 8).map((c) => `${c.name.slice(0, 12)}..${c.name.slice(64)} ${c.how}`).join('; ') || 'none'}`}; approved artifact's pins ${JSON.stringify(pinsNow)}`);
    }
    from = logSize();
    await cmd(`/steward start ${id} 3 30`);
    let st2 = null;
    for (const end = Date.now() + 1_200_000; Date.now() < end;) {
      await sleep(3000);
      st2 = savedBuild(id)?.state;
      if (st2?.phase === 'AWAITING_PLACEMENT_APPROVAL') break;
      if (/^AWAITING_(BIBLE|MASSING)_APPROVAL$/.test(st2?.phase ?? '')) await cmd(`/steward approve ${id}`);
      if (/^(DONE|FAILED|CANCELLED)$/.test(st2?.phase ?? '')) break;
    }
    const since2 = logSince(from);
    const sha2 = since2.match(new RegExp(`plan of ${id}: artifact ([0-9a-f]{64})`))?.[1] ?? null;
    // the positive control for "no plan check after the stale answer": this plan's check logs Architect's "Plan check:" line
    const checks2 = (since2.match(/\(architect\) Plan check: /g) ?? []).length;
    // (B092-LEFT-2, its early review P1) and the probe's control: the new Start's one check counted, and nothing more (a late check of the stale
    // path, logged or failing early, would make two)
    const entered2 = await checksOf();
    if (st2?.phase === 'AWAITING_PLACEMENT_APPROVAL' && sha2 && sha2 !== sha && /Laying out the village from its plan/.test(since2) && checks2 === 1 && entered2 === checks1 + 1)
      ok(`${label} new start`, `planned anew: artifact ${sha2.slice(0, 12)} (was ${sha.slice(0, 12)}), ${checks2} plan check line(s) and plan checks entered ${checks1} -> ${entered2} (the controls), laid out from its plan, held at the placement approval`);
    else fail(`${label} new start`, `phase ${st2?.phase}; artifact ${sha2} (was ${sha}); plan check lines ${checks2}; plan checks entered ${checks1} -> ${entered2}; ${since2.split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
    await cmd(`/steward cancel ${id}`);
    await sleep(3000);
  } finally {
    if (pillars.length) for (const [x, z] of pillars) await cmd(`/fill ${x} -60 ${z} ${x} 300 ${z} minecraft:air replace minecraft:cobblestone`).catch(() => null);
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (slice LIFT-S, Architect LCAP v0.78.0; docs/MODULES.md "M5 design", "The guard") A composed town built from materials, its working modules built
 * and each billed within its own cap: at the start each module lot says its bound's rule with the crash exception; the first realise is sent with
 * one item of the farm's lot cap as 0 (/steward dev cap_short), so Architect refuses it at put-down (BILL_CAP, lot:<farm>), said naming the farm,
 * saved and asked again; approved, the quote says each module's bill and limit, and the realise is sent with maxBillPerLot = each lot's bound (no
 * region maxBill: the rest of the town is billed as before); an unclean halt mid-build, the reconcile under the lot caps; built, each lot's draws within its cap (no
 * overshoot), the stockpile's loss = what the region's sites drew, item by item; undone, every consumed unit comes back once.
 *
 * (CHECK-079, Architect LIFT-S-1 fixed in v0.79.0) `fillHalt`: the same town, but no put-down refusal and no halt in the farm's lot. The sorting
 * hall's fill items are held back until its structure stands and its site waits for the fill alone; then half of each is stocked (none drawn: the
 * filter hoppers take the whole fill at once), the client halted uncleanly and restarted. After the restart the fill must still be owed (the
 * stockpile's outstanding as before the halt, the stock still the half, the site still waiting for the rest) and the rest accepted at the crate;
 * fed, the hall fills once (its fill charged exactly once, nothing past the lot caps) and the town finishes, with the same conservation checks.
 */
async function composedModulesSurvivalFlow({ fillHalt = false } = {}) {
  const label = fillHalt ? 'composed hall fill restart' : 'composed modules survival';
  // the storage hall's filter items: its fill, which the hoppers take whole (41 of each); no other part of this town bills them
  const FILL_ITEMS = ['minecraft:cobblestone', 'minecraft:iron_ingot', 'minecraft:wheat', 'minecraft:coal'];
  const onlyFill = (m) => Object.fromEntries(Object.entries(m ?? {}).filter(([k, v]) => FILL_ITEMS.includes(k) && v));
  const countsOf = (x) => Array.isArray(x) ? Object.fromEntries(x.map((e) => [e.item ?? e.id, e.count])) : (x ?? {});
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, feeder = null, fillFed = !fillHalt;
  try {
    ok(`${label} source`, await composedSource());
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 96000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Field Supply';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'composed_modules.json'), 'utf8')).answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a farming village that feeds itself`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail(label, `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (!feeding || !dev) continue;
        const sp = await ledger().catch(() => null);
        // (CHECK-079) the fill's items held back until the fill case has been through its restart
        const items = fillFed ? sp?.need : Object.fromEntries(Object.entries(sp?.need ?? {}).filter(([k]) => !FILL_ITEMS.includes(k)));
        if (sp && Object.keys(items ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items }).catch(() => null);
      }
    })();
    feeding = true;
    // the farm's lot cap sent with its composter as 0, once: Architect refuses the first realise at put-down, naming the farm's lot
    const shortItem = 'minecraft:composter';
    if (!fillHalt) await cmd(`/steward dev cap_short ${shortItem}`);
    const sp0 = await ledger();
    // (M5-HARD) the ground before the build, for the undo's world audit
    const snap = await snapBeforeBuild(claim, `${fillHalt ? 'composed-fill' : 'composed'}-before-${id}`);
    from = logSize();
    const startAt = from;
    await cmd(`/steward start ${id} 3 30`);
    // approved as it comes (the bible, massings, placement, a held bill); halted once mid-build, within the caps
    const holds = [];
    let region = null, halted = null, built = false;
    // the client's log starts again at a restart: what it said before the halt is kept
    let preHalt = '', at = startAt;
    const said = () => preHalt + logSince(at);
    const capOf = async (q) => dev.request('dev.bc.cap', { region, rid: 0, ...q }, { timeoutMs: 30_000 }).catch((e) => ({ refused: String(e) }));
    const sum = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    /** An unclean halt (dev.stockpile.halt now) and a restart, the log before it kept; the post-restart audit, or a failure's words. */
    const haltAndRestart = async () => {
      preHalt = said();
      at = logSize();
      await dev.request('dev.stockpile.halt', { mode: 'now' }, { timeoutMs: 10_000 }).catch(() => null);
      for (let i = 0; i < 120 && client.exitCode === null; i++) await sleep(1000);
      if (client.exitCode === null) return { error: 'dev.stockpile.halt did not halt the client in 120 s' };
      dev = null;
      await sleep(4000);
      preHalt += logSince(at);
      at = 0;
      launch();
      await connect();
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      await sleep(5000);
      return { audit: await dev.request('dev.stockpile.audit', { owner }, { timeoutMs: 120_000 }).catch(() => ({})) };
    };
    // (CHECK-079) the hall's fill: its site, and its fill's bill and consumption before the half went in
    let hallSid = null, fillBill = null, fillCase = null;
    const fkState = async () => (hallSid ? dev.request('dev.fk.state', { site: hallSid }, { timeoutMs: 30_000 }).catch((e) => ({ error: String(e) })) : null);
    const end = Date.now() + 2_400_000;
    while (Date.now() < end) {
      await sleep(3000);
      const since = said();
      if (new RegExp(`${name} is built: everything its plan laid out stands`).test(since)) { built = true; break; }
      const stopped = since.match(/(?:^|\s)Not placed: [^\n]*|The build stopped[^\n]*|Cancelled [^\n]*/);
      if (stopped) return fail(label, `stopped: ${stopped[0].slice(0, 300)}`);
      // the region once the realise is answered (the saved build's), else the history's entry
      if (!region) region = savedBuild(id)?.vRegion ?? /^region:(.+)$/.exec((settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1] ?? null;
      // (CHECK-079, LIFT-S-1) the fill case: once the hall's structure stands and its site waits for the fill alone, half of each fill item
      // stocked, an unclean halt, a restart: the fill still owed, the rest accepted
      if (fillHalt && region && !halted) {
        // the hall's site: the stockpile's target whose fill bills the filter items (the history's PROJECT_PLACED entry, which moduleSites
        // reads, is written only once the town is built)
        if (!hallSid) {
          const targets = Object.keys((await dev.request('dev.stockpile.state', { owner }, { timeoutMs: 60_000 }).catch(() => null))?.stockpile?.targets ?? {});
          for (const t of targets) {
            const f = await dev.request('dev.fk.state', { site: t }, { timeoutMs: 30_000 }).catch(() => null);
            if (f?.hasFill && FILL_ITEMS.every((k) => (countsOf(f.fillItems)[k] ?? 0) > 0)) { hallSid = t; break; }
          }
        }
        const s = await fkState();
        const next = countsOf(s?.wait?.nextNeeded);
        // (GPT review P2) nextNeeded counts shortfalls after the stock, so every structural cell built is read from the run itself (built ===
        // queued), every declared container loaded and empty (an unloaded one has no holds), and no typed blocker
        const run = hallSid ? (await dev.request('dev.stockpile.state', { owner }, { timeoutMs: 60_000 }).catch(() => null))?.stockpile?.targets?.[hallSid] : null;
        const waitsForFill = s && !s.error && s.hasFill && s.state === 'BUILDING' && s.wait?.waiting === true && !s.wait?.blocked && Object.keys(next).length > 0
          && Object.keys(next).every((k) => FILL_ITEMS.includes(k)) && (s.containers ?? []).length > 0 && (s.containers ?? []).every((c) => c.holds && sum(c.holds) === 0)
          && run && run.queued > 0 && run.built === run.queued;
        if (waitsForFill) {
          const lbl = `${label} half stocked`;
          fillBill = onlyFill(countsOf(s.fillItems));
          const sp1 = await ledger();
          const half = Object.fromEntries(Object.entries(fillBill).map(([k, v]) => [k, Math.floor(v / 2)]));
          const rest = minusItems(fillBill, half);
          if (Object.keys(fillBill).length !== FILL_ITEMS.length || Object.keys(onlyFill(sp1?.stock)).length)
            return fail(lbl, `harness: the hall's fill bill ${JSON.stringify(s.fillItems)} is not the ${FILL_ITEMS.length} filter items, or some are in stock before the half (${JSON.stringify(onlyFill(sp1?.stock))})`);
          const hIn = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half, exact: true }, { timeoutMs: 120_000 }).catch((e) => ({ error: String(e) }));
          await sleep(5000);
          const sp2 = await ledger();
          const s2 = await fkState();
          const outPre = onlyFill(sp2?.outstanding);
          const drewFill = minusItems(onlyFill(sp2?.consumed), onlyFill(sp1?.consumed));
          // the half in the stock, none of it drawn (the hoppers take the whole fill at once), the whole fill still owed
          if (!sameItems(onlyFill(hIn?.accepted), half) || !sameItems(onlyFill(sp2?.stock), half) || Object.keys(drewFill).length || !sameItems(outPre, fillBill) || s2?.wait?.waiting !== true)
            return fail(lbl, `accepted ${JSON.stringify(hIn?.accepted ?? hIn)} of ${JSON.stringify(half)}; stock ${JSON.stringify(onlyFill(sp2?.stock))}; drew ${JSON.stringify(drewFill)}; outstanding ${JSON.stringify(outPre)} (fill ${JSON.stringify(fillBill)}); waiting ${s2?.wait?.waiting}`);
          // (GPT review P1) the half saved before the halt (an insert is in memory until a save), so the restart starts from it: the barrier, then
          // the saved ledger's stock of the fill items (delivered + returned - consumed - withdrawn - dropped) is the half
          const bar = await saveBarrier(dev).then((x) => x.how, (e) => `failed: ${e?.message ?? e}`);
          // (GPT fix-check P2) a refused or in-doubt barrier is no baseline, even when the file already reads the half
          if (bar !== 'save' && bar !== 'periodic') return fail(lbl, `harness: the save barrier before the halt ${bar}`);
          const saved = await dev.request('dev.stockpile.saved', {}, { timeoutMs: 30_000 }).catch(() => null);
          const L = (saved?.file?.stockpiles ?? []).find((x) => x.owner === owner)?.ledger;
          const savedStock = onlyFill(minusItems(plusItems(L?.delivered, L?.returned), plusItems(plusItems(L?.consumed, L?.withdrawn), L?.dropped)));
          if (!sameItems(savedStock, half)) return fail(lbl, `harness: the half not saved before the halt (barrier ${bar}; saved stock ${JSON.stringify(savedStock)} of ${JSON.stringify(half)})`);
          ok(lbl, `the hall (${hallSid}) stands (${run.built}/${run.queued} cells) and waits for its fill ${JSON.stringify(fillBill)}; half stocked ${JSON.stringify(half)} and saved (${bar}), none drawn, the whole fill owed`);
          const lblR = `${label} fill kept across an unclean start`;
          const r = await haltAndRestart();
          if (r.error) return fail(lblR, r.error);
          await sleep(9000); // a site's wait latches after 100 ticks without a placement
          const spL = await ledger();
          const sL = await fkState();
          const outL = onlyFill(spL?.outstanding);
          const nextL = onlyFill(countsOf(sL?.wait?.nextNeeded));
          const good = r.audit?.uncleanStart === true && sameItems(outL, outPre) && sameItems(onlyFill(spL?.stock), half) && sL?.state === 'BUILDING' && sL?.wait?.waiting === true && sameItems(nextL, rest);
          const words = `unclean ${r.audit?.uncleanStart}; outstanding ${JSON.stringify(outL)} (before the halt ${JSON.stringify(outPre)}); stock ${JSON.stringify(onlyFill(spL?.stock))} (half ${JSON.stringify(half)}); site ${sL?.state} waiting ${sL?.wait?.waiting}, next ${JSON.stringify(sL?.wait?.nextNeeded ?? []).slice(0, 200)} (rest ${JSON.stringify(rest)})`;
          if (!good) return fail(lblR, `${words}; Architect LIFT-S-1's signature if the fill left the outstanding and the site waits with nothing named`);
          // the rest accepted at the crate (on 0.78.0 it was refused: the stockpile no longer owed it)
          const rIn = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: rest, exact: true }, { timeoutMs: 120_000 }).catch((e) => ({ error: String(e) }));
          if (!sameItems(onlyFill(rIn?.accepted), rest)) return fail(lblR, `${words}; the rest ${JSON.stringify(rest)} not accepted: ${JSON.stringify(rIn?.accepted ?? rIn).slice(0, 200)}`);
          ok(lblR, `${words}; the rest accepted ${JSON.stringify(rIn.accepted)}`);
          fillCase = { sp1, half, rest };
          halted = { audit: r.audit };
          fillFed = true;
          continue;
        }
      }
      // (BC-c, LCAP) an unclean halt once the farm's lot has drawn part of its bill with more to draw
      if (!fillHalt && region && !halted) {
        // fed half of what it needs from now on, so the farm's lot is caught part way; the hall's fill items in full (its filter hoppers take 41 of
        // each at once: an unclean start with them half stocked leaves the fill out of the stockpile's outstanding and the hall waiting with
        // nothing named, an Architect gap seen in LIFT-S run 2)
        feeding = false;
        const sp = await ledger().catch(() => null);
        const fillItems = new Set(['minecraft:cobblestone', 'minecraft:iron_ingot', 'minecraft:wheat', 'minecraft:coal']);
        const part = Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, fillItems.has(k) ? c : Math.max(1, Math.floor(c / 2))]));
        if (Object.keys(part).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: part }).catch(() => null);
        await sleep(5000);
        const c = await capOf({ lot: 'farm_1' });
        const sp2 = await ledger().catch(() => null);
        if (sum(c?.lotCap?.drawn) > 0 && Object.keys(sp2?.need ?? {}).length) {
          const lbl = `${label} crash within the lot caps`;
          const r = await haltAndRestart();
          if (r.error) return fail(lbl, r.error);
          const a = r.audit;
          const lots = {};
          for (const lot of ['farm_1', 'warehouse_1']) lots[lot] = await capOf({ lot });
          const overs = Object.entries(lots).filter(([, x]) => Object.keys(x?.lotCap?.overshoot ?? {}).length);
          const capKept = Object.values(lots).every((x) => x && !x.refused && Object.keys(x.lotCap?.maxBill ?? {}).length);
          halted = { audit: a, lots };
          feeding = true;
          if (a.uncleanStart === true && capKept && !overs.length)
            ok(lbl, `unclean start; the lot caps read back after the restart (${Object.keys(lots).join(', ')}), none past its cap; farm drew ${sum(lots.farm_1?.lotCap?.drawn)}`);
          else return fail(lbl, `unclean ${a.uncleanStart}; caps ${JSON.stringify(lots).slice(0, 400)}; past ${overs.map(([k]) => k).join(',')}`);
          continue;
        }
      }
      const st = savedBuild(id)?.state;
      if (st && /^AWAITING_(BIBLE|MASSING|PLACEMENT)_APPROVAL$/.test(st.phase ?? '')) {
        if (st.heldNote && !holds.includes(st.heldNote)) holds.push(st.heldNote);
        await cmd(`/steward approve ${id}`);
      }
    }
    await cmd('/steward dev cap_short none').catch(() => null);
    feeding = false;
    const since = said();
    if (!halted && fillHalt) return fail(`${label} half stocked`, `never halted: the hall never waited for its fill alone (region ${region}; hall ${hallSid}; ${JSON.stringify(await fkState())?.slice(0, 300)})`);
    if (!halted) fail(`${label} crash within the lot caps`, `never halted: the farm's lot never caught part way (region ${region})`);
    if (!built) return fail(label, `not built in 40 min; region ${region}; phase ${savedBuild(id)?.state?.phase}; ${since.split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
    // the modules bound and placed (never left out, never designed): 2 cottages designed
    const designing = (since.match(/Designing (\d+) buildings?/) ?? [null, null])[1];
    const leftOut = since.match(/The plan's [^\n]* is left out of the town: [^\n]*/);
    const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const mods = await moduleSites(placed);
    const rule = /From materials, its bill is held to its measured bound: if it would take more, I ask first; I stop before passing it, except to pay for blocks already standing after a crash\./;
    const farmSaid = since.match(/The plan's [^\n]* is a working crop farm from Steward's measured catalog[^\n]*/)?.[0] ?? '';
    const hallSaid = since.match(/The plan's [^\n]* is a working storage hall from Steward's measured catalog[^\n]*/)?.[0] ?? '';
    if (!leftOut && designing === '2' && mods.length === 2 && rule.test(farmSaid) && rule.test(hallSaid))
      ok(`${label} built`, `both modules placed from the catalog (${mods.map((m) => m.key).join(', ')}), ${designing} designed; said: ${farmSaid.slice(0, 160)}`);
    else return fail(`${label} built`, `left out ${leftOut?.[0]?.slice(0, 160)}; designing ${designing}; module sites ${mods.length}; farm said ${farmSaid.slice(0, 120)}; hall said ${hallSaid.slice(0, 120)}`);
    // (CHECK-079) the fill case: the hall filled, its fill charged exactly once (no double charge across the restart), the hoppers holding it
    if (fillHalt) {
      const lbl = `${label} filled once`;
      const hallMod = mods.find((m) => /^storage_hall@/.test(m.key));
      if (hallMod?.sid !== hallSid) fail(lbl, `the site halted on (${hallSid}) is not the storage hall module's (${hallMod?.sid ?? 'none'})`);
      const s = await fkState();
      const spF = await ledger();
      const charged = minusItems(onlyFill(spF?.consumed), onlyFill(fillCase?.sp1?.consumed));
      const held = (s?.containers ?? []).reduce((o, c) => plusItems(o, onlyFill(c.holds)), {});
      if (s?.state === 'BUILT' && s.filled === true && sameItems(charged, fillBill) && sameItems(held, fillBill) && !Object.keys(onlyFill(spF?.stock)).length && !Object.keys(onlyFill(spF?.outstanding)).length)
        ok(lbl, `the hall built and filled (${JSON.stringify(held)} in its hoppers); the fill charged once (${JSON.stringify(charged)}), none left in stock or owed`);
      else fail(lbl, `site ${s?.state} filled ${s?.filled}; charged ${JSON.stringify(charged)} of ${JSON.stringify(fillBill)}; held ${JSON.stringify(held)}; stock ${JSON.stringify(onlyFill(spF?.stock))}; owed ${JSON.stringify(onlyFill(spF?.outstanding))}`);
    }
    // the put-down refusal: sent with the composter 0 in the farm's cap, refused lot:farm_1, said naming the farm, asked again (saved refused)
    const sends = [...since.matchAll(new RegExp(`composed modules ${id} realise \\S+ under \\S+: maxBillPerLot \\{(.*)\\}\\s*$`, 'gm'))];
    const parseMap = (t) => Object.fromEntries(t.split(', ').filter(Boolean).map((kv) => kv.split('=')).map(([k, c]) => [k, Number(c)]));
    const lotsOf = (t) => Object.fromEntries([...t.matchAll(/(\w+)=\{([^}]*)\}/g)].map((m) => [m[1], parseMap(m[2])]));
    const sent = sends.map((m) => ({ perLot: lotsOf(m[1]) }));
    if (!fillHalt) {
      const lbl = `${label} lot cap refusal`;
      const shorted = new RegExp(`composed modules ${id}: dev cap_short ${shortItem} in lot farm_1`).test(since);
      const refused = new RegExp(`composed modules ${id} realise refused at put-down \\(CapRefusal\\[scope=LOT, lot=farm_1\\]\\)`).test(since);
      const named = /Not placed yet: when it was put down, the materials the working crop farm needed went past its (?:measured |approved )?limit\. Nothing was taken from the stockpile; I'll ask you again\./.test(since);
      const reask = holds.find((h) => /When it was put down, the materials (the working \w[\w ]*|a working module) needed went past its (measured |approved )?limit\./.test(h));
      const first = sent[0], last = sent.at(-1);
      if (shorted && refused && named && reask && sent.length >= 2 && first.perLot.farm_1?.[shortItem] === 0 && last.perLot.farm_1?.[shortItem] > 0)
        ok(lbl, `refused at put-down naming the farm's lot, said so; asked again "${reask.slice(0, 140)}"; approved, sent with ${shortItem} ${last.perLot.farm_1[shortItem]}`);
      else return fail(lbl, `shorted ${shorted}; refused ${refused}; said ${named}; reask ${!!reask}; sends ${JSON.stringify(sent).slice(0, 300)}; holds ${holds.map((h) => h.slice(0, 80)).join(' | ')}`);
    }
    // the quote's words: each module's bill and limit, with the crash exception
    {
      const lbl = `${label} quote words`;
      const q = since.match(/From materials, the working crop farm takes [^\n]*/)?.[0] ?? '';
      // (batch-077 ef4d9d9) a bound the player approved (an inexact quote held, or the re-ask) is "its approved limit", else "its measured limit"; each module's limit is matched in its own clause (batch-079 GPT P2)
      // (batch-079 gate-verifier) each module's own clause carries its limit; the farm's is the approved one after its re-ask, either word when it wasn't refused
      const clauses = q.split('; ');
      const farm = clauses.find((c) => c.includes('the working crop farm takes ')) ?? '';
      const hall = clauses.find((c) => c.includes('the working storage hall takes ')) ?? '';
      const farmLimit = new RegExp(`\\(its ${fillHalt ? '(?:measured|approved)' : 'approved'} limit: [^)]*\\)`);
      if (farmLimit.test(farm) && /\(its (?:measured|approved) limit: [^)]*\)/.test(hall) && q.includes('I stop before passing it, except to pay for blocks already standing after a crash.'))
        ok(lbl, q.slice(0, 240));
      else return fail(lbl, `no quote words with both limits: ${q.slice(0, 240) || 'none'}`);
    }
    // each lot's cap as sent (its bound), Architect's record of it, its draws within it and no overshoot; no region-wide maxBill (the rest of the
    // town is billed as before)
    const last = sent.at(-1);
    {
      const lbl = `${label} lot caps`;
      const off = [];
      for (const lot of ['farm_1', 'warehouse_1']) {
        const c = await capOf({ lot });
        const cap = last?.perLot?.[lot];
        if (!cap || !c?.lotCap) { off.push(`${lot}: no cap sent or recorded (${JSON.stringify(c).slice(0, 160)})`); continue; }
        if (!sameItems(c.lotCap.maxBill, cap)) off.push(`${lot}: recorded ${JSON.stringify(c.lotCap.maxBill)} != sent ${JSON.stringify(cap)}`);
        for (const [k, v] of Object.entries(c.lotCap.drawn ?? {})) if (v > (cap[k] ?? 0)) off.push(`${lot}: drew ${v} ${k} past its cap ${cap[k] ?? 0}`);
        if (Object.keys(c.lotCap.overshoot ?? {}).length) off.push(`${lot}: overshoot ${JSON.stringify(c.lotCap.overshoot)}`);
      }
      const region0 = await capOf({});
      if (region0?.maxBill && Object.keys(region0.maxBill).length) off.push(`a region maxBill was recorded: ${JSON.stringify(region0.maxBill).slice(0, 160)}`);
      if (!off.length) ok(lbl, `each module lot drew within its own cap, as sent and as Architect recorded it; no region maxBill (${Object.keys(last.perLot).join(', ')})`);
      else fail(lbl, off.slice(0, 6).join('; '));
    }
    // conservation: the stockpile's loss is what the region's sites drew, item by item
    const spB = await ledger();
    {
      const lbl = `${label} stock = draws`;
      const c = await capOf({});
      const lost = minusItems(spB?.consumed, sp0?.consumed);
      const drawn = c?.drawn ?? {};
      const total = plusItems(c?.paid ?? {}, c?.regionCharged ?? {});
      if (c && !c.refused && sameItems(lost, drawn) && sameItems(drawn, total))
        ok(lbl, `the stockpile lost ${sum(lost)} units over ${Object.keys(lost).length} items, exactly what the sites drew (paid ${sum(c.paid)} + region ${sum(c.regionCharged)})`);
      else fail(lbl, `lost ${JSON.stringify(minusItems(lost, drawn)).slice(0, 200)} more than drawn; drawn-total ${JSON.stringify(minusItems(drawn, total)).slice(0, 200)}; ${JSON.stringify(c).slice(0, 200)}`);
    }
    // undone: every unit consumed comes back once
    await cmd(`/steward undo ${id}`);
    let lastOp = null;
    for (let i = 0; i < 300 && lastOp?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(2000);
      lastOp = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    await sleep(10_000);
    const spR = await ledger();
    const off = [];
    for (const [item, all] of Object.entries(spB?.consumed ?? {})) {
      const used = all - (spB.returned?.[item] ?? 0) - (spB.refundOverflow?.[item] ?? 0);
      if (used <= 0) continue;
      const back = (spR?.returned?.[item] ?? 0) + (spR?.refundOverflow?.[item] ?? 0) - (spB.returned?.[item] ?? 0) - (spB.refundOverflow?.[item] ?? 0);
      if (back !== used) off.push(`${item} ${back}/${used}`);
    }
    // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows
    if (overflowGrew(spB, spR)) off.push(overflowGrew(spB, spR));
    const units = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    if (lastOp?.kind === 'PROJECT_REMOVED' && off.length === 0) ok(`${label} refund`, `${lastOp.text}; every consumed unit came back (${units(spB?.consumed)})`);
    else fail(`${label} refund`, `${lastOp?.kind}; refunds off: ${off.slice(0, 8).join(', ')}`);
    // (M5b) conservation over the stockpile, the world and the ledger: undone, every item delivered is in the stock again or in the refund's
    // overflow (delivered = stock + overflow), and nothing of the settlement stands in the world (no site left but the stockpile's own)
    const leak = [];
    for (const item of new Set([...Object.keys(spR?.delivered ?? {}), ...Object.keys(spR?.stock ?? {}), ...Object.keys(spR?.refundOverflow ?? {})])) {
      const inn = spR?.delivered?.[item] ?? 0, out = (spR?.stock?.[item] ?? 0) + (spR?.refundOverflow?.[item] ?? 0);
      if (inn !== out) leak.push(`${item} in ${inn} / held ${out}`);
    }
    // (M5-HARD) the region's ground tiles too (sites.list(owner) hides them; the ledger's tiles are list(owner, true)'s rest)
    const standing = [...(spR?.sites ?? []), ...(spR?.tiles ?? [])].filter((x) => x.state !== 'REMOVED' && !/stockpile/i.test(`${x.kind} ${x.id}`));
    // (CHECK-079) nothing of it left as overflow over the whole flow: refundOverflow as it was before the start
    if (overflowGrew(sp0, spR)) leak.push(overflowGrew(sp0, spR));
    if (spR && leak.length === 0 && standing.length === 0) ok(`${label} conserved`, `delivered = stock + overflow for ${Object.keys(spR.delivered ?? {}).length} items; no site or tile left standing (${(spB?.tiles ?? []).length} tiles before the undo)`);
    else fail(`${label} conserved`, `${leak.slice(0, 8).join(', ')}; standing ${JSON.stringify(standing).slice(0, 200)}`);
    // (M5-HARD) the world: every site and tile the build added gone, the ground in their boxes as before the build
    await undoWorldAudit(`${label} world restored`, snap, { start: sp0, built: spB, undone: spR });
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/steward dev cap_short none').catch(() => null);
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (LIFT-S) Whether the catalog's composed modules (crop_farm@1, storage_hall@2) are certified on the pinned Architect (their measured.json names it).
 */
function modulesCertified() {
  const pin = /^architect_version=(.*)$/m.exec(fs.readFileSync(path.join(ROOT, 'mod', 'gradle.properties'), 'utf8'))?.[1]?.trim();
  return ['crop_farm/1', 'storage_hall/2', 'storage_hall/1'].every((m) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', m, 'measured.json'), 'utf8')).architect.includes(pin);
    } catch {
      return false;
    }
  });
}

/**
 * (LIFT-S) The composed flows' modules: the live catalog when it certifies the pinned Architect; until the pin's smoke carry does, the same catalog
 * (its measured bounds) under a measuring gate, the farm and the hall both (a dev source: never a player's game).
 */
/**
 * (slice MODULE-TYPE-2; Noah 11-20, "Leave it out and say why") A composed town whose plan holds a bare crop_farm lot (no module marker) while the
 * catalog offers only the storage hall: the lot is left out of the first build, said once before anything is designed, and the rest builds (the
 * two cottages: 2 lots laid out, 2 designed); never designed as an ordinary crop farm.
 */
async function composedUnofferedFlow() {
  try {
    return await composedUnofferedFlowBody();
  } finally {
    await cmd('/steward dev modules {}').catch(() => null);
  }
}

async function composedUnofferedFlowBody() {
  const label = 'composed unoffered';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 97000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd(`/steward dev modules ${JSON.stringify({ dir: path.join(ROOT, 'modules'), id: 'storage_hall', measuring: true })}`);
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Bare Field Hamlet';
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'composed_modules.json'), 'utf8')).answer;
  const lots = answer.plan.zones[0].program.params.lots;
  // the farm's lot bare (as a composer that wasn't offered the module could write it), the hall's lot gone
  answer.plan.zones[0].program.params.lots = lots.filter((l) => l.id !== 'warehouse_1').map((l) => (l.id === 'farm_1' ? { id: l.id, type: l.type, role: l.role, label: l.label, size: l.size } : l));
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a farming village with a field and two cottages`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, label);
  if (!built) return;
  const since = logSince(from);
  // the steward's own line (the server's; the chat echoes it)
  const said = since.match(/\(steward\) settlement: The plan's the village field is left out of this first build: a crop farm comes as a working module from the catalog once the town qualifies[^\n]*/g) ?? [];
  const layout = (since.match(/Layout: (\d+) lots?/) ?? [null, null])[1];
  const designing = (since.match(/Designing (\d+) buildings?/) ?? [null, null])[1];
  const saidAt = since.indexOf(said[0] ?? '\u0000'), designAt = since.search(/Designing \d+ buildings?/);
  if (said.length === 1 && layout === '2' && designing === '2' && saidAt >= 0 && saidAt < designAt) ok(label, `${said[0].slice(0, 160)}; ${layout} lots, ${designing} designed, ${built.placed} placed`);
  else fail(label, `said ${said.length}x; layout ${layout}; designing ${designing}; said before designs ${saidAt >= 0 && saidAt < designAt}`);
}

async function composedSource() {
  if (modulesCertified()) return cmd('/steward dev modules {}');
  return `${await cmd(`/steward dev modules ${JSON.stringify({ dir: path.join(ROOT, 'modules'), id: 'crop_farm,storage_hall', measuring: true })}`)} (not certified on this Architect yet)`;
}

/** (slice M5a) The build's saved state (steward-builds.json), or null. */
function savedBuild(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id) ?? null;
  } catch {
    return null;
  }
}

/**
 * (slice M5a) Approves a build's bible, massings and placement as they come, until a bill is held (its saved held note) or {@code ms} pass; never
 * approves a held bill. Returns the held note, or null.
 */
async function approveUntilHeld(id, ms = 1_200_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(3000);
    const st = savedBuild(id)?.state;
    if (!st) continue;
    if (st.heldNote) return st.heldNote;
    if (/^AWAITING_(BIBLE|MASSING|PLACEMENT)_APPROVAL$/.test(st.phase ?? '')) await cmd(`/steward approve ${id}`);
    if (/^(DONE|FAILED|CANCELLED)$/.test(st.phase ?? '')) return null;
  }
  return null;
}

/**
 * (slice M5a, docs/MODULES.md "M5 design" 8 and 9) A composed town from materials, its farm bound and its bill held (the dev source's 1-dirt bound): a
 * restart while it is held keeps the hold and the binding (found by its key after the restart, never made again); then pillars on the plan's land
 * make its artifact stale at the realise: checked again, the farm is bound to the new artifact's lot (again only where it moved), quoted again within
 * the bill approved, and realised from the stockpile.
 */
async function composedModulesRestartFlow() {
  const label = 'composed modules restart';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, feeder = null;
  try {
    const sides = [9, 18, 27];
    const tiny = sides.flatMap((width) => sides.flatMap((depth) => ['wheat', 'carrots', 'potatoes', 'beetroots'].map((crop) => ({ params: { crop, depth, width }, bom: { 'minecraft:dirt': 1 } }))));
    ok(`${label} source`, await moduleSource(tiny));
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 99000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Field Restart';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'composed_modules.json'), 'utf8')).answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a farming village that feeds itself`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      if (!dev) return null;
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? JSON.parse(m[1]) : null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (!feeding || !dev) continue;
        const sp = await ledger().catch(() => null);
        if (sp && Object.keys(sp.need ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      }
    })();
    from = logSize();
    await cmd(`/steward start ${id} 3 30`);
    const held = await approveUntilHeld(id);
    const b0 = savedBuild(id);
    const bind0 = b0?.moduleBindings?.farm_1;
    if (!held || !bind0?.entryId) return fail(`${label} held`, `held ${held}; binding ${JSON.stringify(bind0)}; phase ${b0?.state?.phase}`);
    ok(`${label} held`, `${String(held).slice(0, 120)}; farm_1 bound to ${bind0.entryId} under ${bind0.opKey}`);
    const made0 = (logSince(from).match(/module \S+ lot farm_1: \S+ under \S+/g) ?? []).length;
    // a restart while held: the hold and the binding are kept
    await quit();
    launch();
    await connect();
    await waitLog(0, new RegExp(`resume ${id}: village [^\\n]*phase AWAITING_PLACEMENT_APPROVAL`), 120_000);
    await sleep(5000);
    const b1 = savedBuild(id);
    if (b1?.state?.phase === 'AWAITING_PLACEMENT_APPROVAL' && b1?.state?.heldNote && JSON.stringify(b1.moduleBindings?.farm_1) === JSON.stringify(bind0) && !b1.vRegion)
      ok(`${label} restart`, `still held after the restart, the binding as saved (${bind0.opKey})`);
    else return fail(`${label} restart`, `phase ${b1?.state?.phase}; held ${!!b1?.state?.heldNote}; binding ${JSON.stringify(b1?.moduleBindings?.farm_1)}; region ${b1?.vRegion}`);
    // pillars on the plan's land: its artifact goes stale at the realise
    for (const [dx, dz] of [[12, 0], [-12, 0], [0, 12], [0, -12], [20, 0], [-20, 0], [0, 20], [0, -20]]) {
      await cmd(`/fill ${claim.centerX + dx} 65 ${claim.centerZ + dz} ${claim.centerX + dx} 67 ${claim.centerZ + dz} minecraft:cobblestone`);
    }
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    feeding = true;
    from = logSize();
    await cmd(`/steward approve ${id}`);
    const built = await buildThrough(id, from, label, false, null, 1_800_000);
    if (!built) return;
    const done = await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000);
    feeding = false;
    const since = logSince(from);
    const realises = [...since.matchAll(new RegExp(`realise ${id}: artifact ([0-9a-f]{64}) under key (\\S+) \\((first|after a re-check)\\)`, 'g'))];
    const stale = /land under the plan changed/.test(since);
    const rebinds = since.match(/module \S+ lot farm_1: \S+ under \S+/g) ?? [];
    const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const farm = (await moduleSites(placed)).find((m) => m.key === 'crop_farm@1');
    // the binding held across the restart and the re-check (the lot didn't move): no variant made again, the one bound before is placed; a lot the
    // re-check moved is bound again under the next key (.2), said
    const moved = /made again for its new lot/.test(since);
    if (farm && (moved ? rebinds.some((l) => /\.module\.farm_1\.2$/.test(l)) : rebinds.length === 0 && farm.blueprint === bind0.entryId))
      ok(`${label} binding by key`, moved ? `the re-check moved the lot: ${rebinds.join(' | ').slice(0, 200)}` : `no variant made again after the restart or the re-check: ${farm.blueprint} placed, as bound under ${bind0.opKey} (made ${made0} time(s) before)`);
    else fail(`${label} binding by key`, `before ${bind0.entryId} under ${bind0.opKey}; after ${JSON.stringify(rebinds)}; moved ${moved}; placed ${farm?.blueprint}`);
    if (stale && realises.some((r) => r[3] === 'after a re-check')) ok(`${label} stale`, `${realises.length} realises, the last after a re-check`);
    else fail(`${label} stale`, `stale said ${stale}; realises ${realises.map((r) => `${r[1].slice(0, 8)} ${r[3]}`).join('; ') || 'none'}`);
    if (done && farm) ok(label, `built from the stockpile (${placed.siteGroup}); ${farm.sid} = ${farm.blueprint}`);
    else fail(label, `built ${!!done}; farm ${JSON.stringify(farm)}; entry ${placed?.siteGroup}`);
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/steward dev modules {}');
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * Water courses (Architect HY): a market garden with an irrigation ditch along its field (channel.ditch), built from its plan; placed once the ditch has
 * settled, and undone (the ditch drained first, the reverse of its writing).
 */
async function ditchFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 27000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Ditch Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'ditch_hamlet.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a market garden with a ditch along its field`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('ditch', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('ditch', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'ditch');
  if (!built) return;
  const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const rg = (placed?.siteGroup ?? '').replace(/^region:/, '');
  const fluids = logSince(from).match(new RegExp(`stage fluids[^\n]*`, 'g')) ?? [];
  if (/^rg/.test(rg) && fluids.some((l) => /placed/.test(l))) ok('ditch', `${built.placed} placed (${placed.siteGroup}), its ditch settled: ${fluids.at(-1).slice(0, 90)}`);
  else return fail('ditch', `region ${placed?.siteGroup}; fluids stage ${fluids.length ? fluids.join(' | ').slice(0, 200) : 'none'}`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 90 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const drained = /drain/i.test(logSince(from));
  if (last?.kind === 'PROJECT_REMOVED' && last.siteIds.length === placed.siteIds.length) ok('ditch undo', `${last.text}${drained ? '; the ditch drained first' : ''}`);
  else fail('ditch undo', `last op ${last?.kind} (${last?.siteIds?.length} of ${placed.siteIds.length}); ${logSince(from).split('\n').filter((l) => /CHAT|drain|fluid/i.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
}

/**
 * A waiting part offered once Architect builds it (docs/COMPOSITION.md section 11): a market town built from its plan, then a wall kept as waiting from
 * before walls existed (as a plan kept before K1); the steward offers it, Claude fits it round the town as it stands (the scripted answer), Architect builds
 * it as a region of its own, and an undo takes the wall away and leaves the town.
 */
async function wallOfferFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 18000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Market Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'market_town.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little market town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('wall offer', 'no card');
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('wall offer', 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'wall offer');
  if (!built) return;
  const town = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!/^region:/.test(town?.siteGroup ?? '')) return fail('wall offer', `the town was not built from its plan: ${town?.siteGroup}`);
  // a wall kept as waiting from before walls existed (no shape: Claude gives it one now)
  await cmd(`/steward dev pend ${id} connector.wall {"id":"town_wall","kind":"wall","required":true,"label":"the town wall","notes":"A stone wall round the town."}`);
  const offered = await cmd(`/steward dev offer_parts ${id}`);
  const offer = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key === 'part_town_wall');
  if (!offer) return fail('wall offer', `not offered: ${offered}`);
  ok('wall offer', `${offer.title}: ${offer.why.slice(0, 90)}`);
  await cmd(`/steward dev sim_answer part ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'wall_part.json'), 'utf8')).answer)}`);
  // the world before the wall: what the wall and a district through its gate must leave behind, both gone
  const cl = settlements().find((x) => x.id === id).claim;
  const before = { box: [cl.centerX - cl.radius - 40, 40, cl.centerZ - cl.radius - 40, cl.centerX + cl.radius + 120, 140, cl.centerZ + cl.radius + 40], file: path.join(ROOT, 'artifacts', 'e2e', `before-wall-${id}.snap.gz`) };
  fs.mkdirSync(path.dirname(before.file), { recursive: true });
  await clearAnimals();
  await dev.call('dev.region.hash', { box: before.box, mode: 'snap', file: before.file }, { timeoutMs: 1_800_000 });
  await cmd(`/steward proposals ${id} accept part_town_wall`);
  let wall = null;
  for (let i = 0; i < 180 && !wall; i++) {
    await sleep(1000);
    wall = (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'PROJECT_PLACED' && /Built the town wall/.test(e.text)) ?? null;
  }
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const stillWaits = plans[id]?.pending?.some((x) => x.part === 'town_wall');
  if (wall && /^region:/.test(wall.siteGroup) && wall.siteGroup !== town.siteGroup && !stillWaits) ok('wall built', `${wall.text}: ${wall.siteIds.length} sites in ${wall.siteGroup} (the town is ${town.siteGroup}); no longer waits`);
  else return fail('wall built', `history ${JSON.stringify(wall)?.slice(0, 160)}; still waits ${stillWaits}; ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
  const townRegion = town.siteGroup.replace(/^region:/, '');
  const wallRegion = wall.siteGroup.replace(/^region:/, '');
  // (slice LYW) the overview's map of the walled town: the wall at its thickness, its gate, its corner towers (Architect's layoutWalls)
  await wallMapShot(id, wallRegion);
  // (Architect GJ, Steward's RC) a district joins the walled town through its gate; the wall undone first leaves it standing, its gate gone
  const gj = await gateJoinFlow(id, townRegion, wallRegion, before);
  if (!gj) return;
  // the wall undone first, through Architect (Steward's undo takes the latest build, here the district): the town stands, then the district goes
  await gj.afterWallUndo(async () => {
    const rm = await dev.request('dev.region.remove', { region: wallRegion, force: true }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
    const gone = await regionUntil(wallRegion, ['REMOVED'], 120_000);
    const removed = rm?.removed === true || (gone?.view?.state ?? gone?.state) === 'REMOVED';
    const townStands = /stands/.test(await cmd(`/steward dev site ${town.siteIds[0]}`));
    if (removed && townStands) ok('wall undo', `${wallRegion} removed; the town stands`);
    else fail('wall undo', `removal ${JSON.stringify(rm).slice(0, 200)}; town stands ${townStands}`);
  });
}

/**
 * (slice LYW) The settlement screen's map of a walled town, shot (artifacts/shots/e2e-wall-map.png); with Architect's layoutWalls (0.83.0 on) the
 * wall region's layout, as the server logs it when the screen reads it, holds the wall (with its thickness) and a gate. Before 0.83.0 a note only.
 */
async function wallMapShot(id, wallRegion) {
  await closeScreens();
  const from = logSize();
  await cmd(`/steward view ${id}`);
  await sleep(1500);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-wall-map', frames: 5 }, { timeoutMs: 120_000 }).catch(() => null))?.path ?? '';
  await closeScreens();
  const line = logSince(from).split('\n').find((l) => l.includes(`map layout of ${id} ${wallRegion}:`)) ?? '';
  const walls = /connector\.wall \S+ \[[^\]]+\] ends=\d+ w=\d/.test(line), gates = /connector\.gate /.test(line), towers = (line.match(/; tower /g) ?? []).length;
  if (walls && gates) ok('wall map', `${shot || 'no shot'}; the wall's layout: wall with its thickness, a gate, ${towers} corner tower(s)`);
  else if (!/connector\.wall/.test(line)) console.log(`note wall map: no wall shapes in the layout (Architect before layoutWalls?): ${line.slice(0, 200) || 'no layout line'}; ${shot}`);
  else fail('wall map', `wall ${walls}, gate ${gates}: ${line.slice(0, 300)}`);
}

/**
 * (Architect GJ, Steward's RC: docs/HANDOFF-GJ.md in architect-mc) A district beside the walled town joins it through the wall's gate. `checkBeside` shows
 * `via`; the district first: planned and realised under Steward's keys and removed, the town and the wall as before it. Then the gate walled up after the
 * plan: ARTIFACT_STALE naming it, nothing written; opened, planned again and realised under `.vrealise2`; found by `realiseByKey` after a restart. Returns
 * the wall-first order: the district stands dangling with its gate gone, then goes, and the world is as before both.
 */
async function gateJoinFlow(id, town, wallRegion, before) {
  const label = 'gate join';
  const owner = `steward_mc:settlement/${id}`;
  const v = await besideAsk(id, town);
  const via = (v?.land?.parts ?? []).find((q) => q.kind === 'join')?.via ?? null;
  if (v?.fits && String(via).startsWith(`${wallRegion}:`)) ok('beside a walled town', `fits through the gate: via ${via}, join ${v.join?.kind} (${v.join?.step})`);
  else { fail('beside a walled town', JSON.stringify(v).slice(0, 1500)); return null; }
  const ext = (b) => ({ 'steward_mc:district': 'dst_gj', 'steward_mc:build': b });
  const c = settlements().find((x) => x.id === id).claim;
  const { box } = before;
  const snap = path.join(ROOT, 'artifacts', 'e2e', `gate-${id}.snap.gz`);
  const away = () => cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 60}`);
  const stateOf = async (r) => { const s = await dev.request('dev.region.state', { region: r }).catch(() => null); return s?.view ?? s; };
  const unchanged = async (file = snap) => {
    await clearAnimals();
    const d = await dev.call('dev.region.hash', { box, mode: 'diff', file }, { timeoutMs: 1_800_000 });
    return (d.list ?? []).filter((m) => !/^(growth|grazed)$/.test(String(m.class)));
  };
  const remove = async (r) => {
    const rm = await dev.request('dev.region.remove', { region: r, force: true }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
    const gone = await regionUntil(r, ['REMOVED'], 120_000);
    return rm?.removed === true || (gone?.view?.state ?? gone?.state) === 'REMOVED';
  };
  await away();
  await clearAnimals();
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  // the district first
  const b1 = `e2egj${Date.now() % 100000}`;
  const p1 = await besideAsk(id, town, { check: false, opKey: `steward.${b1}.vplan`, ext: ext(b1) });
  if (!p1?.planId) { fail(label, `not planned: ${JSON.stringify(p1).slice(0, 260)}`); return null; }
  await away();
  await clearAnimals();
  const r1 = await dev.request('dev.region.realise', { planId: p1.planId, opKey: `steward.${b1}.vrealise`, ext: ext(b1) }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const placed = r1?.region ? await regionUntil(r1.region, ['PLACED', 'PARTIAL', 'FAILED']) : null;
  if ((placed?.view?.state ?? placed?.state) !== 'PLACED') { fail(label, `${JSON.stringify(r1).slice(0, 240)}; ${placed?.view?.state ?? placed?.state}`); return null; }
  const joined = planJoin(p1.planId);
  if (!(await remove(r1.region))) { fail(label, `${r1.region} not removed`); return null; }
  const off = await unchanged();
  if (off.length === 0) ok('gate join, district removed first', `${r1.region} through ${joined?.via ?? via} (junction ${joined?.junction?.kind}), removed: the town and the wall as before`);
  else fail('gate join, district removed first', `${off.length} cell(s) differ, e.g. ${off.slice(0, 4).map((m) => `${m.pos} ${m.was} -> ${m.now} (${m.class})`).join('; ').slice(0, 300)}`);
  // the gate walled up after the plan (none of Steward's tags in this one's ext: it must outlive a restart, and Steward takes up a village or district region
  // no build of its holds)
  const b2 = `${b1}b`;
  const kept = { 'e2e:gate': b2 };
  const p2 = await besideAsk(id, town, { check: false, opKey: `steward.${b2}.vplan`, ext: kept });
  if (!p2?.planId) { fail('gate walled up', `not planned: ${JSON.stringify(p2).slice(0, 260)}`); return null; }
  const gt = planIr(p2.planId).reach.gate;
  const xs = gt.cells.flatMap((q) => [q[0], q[2]]), zs = gt.cells.flatMap((q) => [q[1], q[3]]);
  const [bx0, bz0, bx1, bz1] = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
  const across = (block) => cmd(`/fill ${bx0} ${gt.y + 1} ${bz0} ${bx1} ${gt.y + 2} ${bz1} ${block}`);
  await across('minecraft:cobblestone');
  await away();
  const stale = await dev.request('dev.region.realise', { planId: p2.planId, opKey: `steward.${b2}.vrealise`, ext: kept }, { timeoutMs: 300_000 }).catch((e) => ({ refused: String(e) }));
  const staleText = typeof stale?.refused === 'string' ? stale.refused : JSON.stringify(stale?.refused ?? '');
  if (!stale?.region && /ARTIFACT_STALE/.test(staleText) && staleText.includes(`gate ${gt.id}`)) ok('gate walled up', staleText.slice(0, 160));
  else { fail('gate walled up', JSON.stringify(stale).slice(0, 260)); return null; }
  await across('minecraft:air');
  // a solid block over a dirt path turns it to dirt on its next tick (then grass spreads): lay the gate's path again, as the wall wrote it
  for (const was of ['minecraft:dirt', 'minecraft:grass_block']) await cmd(`/fill ${bx0} ${gt.y} ${bz0} ${bx1} ${gt.y} ${bz1} minecraft:dirt_path replace ${was}`);
  const p3 = await besideAsk(id, town, { check: false, opKey: `steward.${b2}.vplan2`, ext: kept });
  if (!p3?.planId) { fail('gate open again', `not planned: ${JSON.stringify(p3).slice(0, 260)}`); return null; }
  await away();
  await clearAnimals();
  const r3 = await dev.request('dev.region.realise', { planId: p3.planId, opKey: `steward.${b2}.vrealise2`, ext: kept }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const district = r3?.region;
  const st3 = district ? await regionUntil(district, ['PLACED', 'PARTIAL', 'FAILED']) : null;
  if ((st3?.view?.state ?? st3?.state) !== 'PLACED') { fail('gate open again', `${JSON.stringify(r3).slice(0, 240)}; ${st3?.view?.state ?? st3?.state}`); return null; }
  await quit();
  launch();
  await connect();
  const rk = await dev.request('dev.region.realiseByKey', { owner, opKey: `steward.${b2}.vrealise2` }, { timeoutMs: 10_000 }).catch((e) => ({ error: String(e) }));
  if (rk?.region?.id === district) ok('gate open again', `${district} under steward.${b2}.vrealise2, found by its key after a restart`);
  else { fail('gate open again', `realiseByKey ${JSON.stringify(rk).slice(0, 200)}`); return null; }
  await away();
  return {
    // the wall undone first (`undoWall`, the caller's): the ring and its gate go, the district stays dangling; then the district
    async afterWallUndo(undoWall) {
      await away();
      await undoWall();
      const after = await stateOf(district);
      const e = after?.ext ?? {};
      const beside = e['architect_mc:beside'] ?? {};
      if (after?.state === 'PLACED' && beside.dangling === true && beside.gateRemoved === wallRegion && e['architect_mc:land']?.standingRemoved != null) ok('gate join, wall undone first', `${district} stands, dangling, gateRemoved ${beside.gateRemoved}`);
      else fail('gate join, wall undone first', `${after?.state}; ${JSON.stringify(beside).slice(0, 200)}; land.standingRemoved ${e['architect_mc:land']?.standingRemoved}`);
      await away();
      const gone = await remove(district);
      const diff = gone ? await unchanged(before.file) : [];
      if (gone && diff.length === 0) ok('gate join, then the district', `${district} and ${wallRegion} gone: the world before both`);
      else fail('gate join, then the district', `removed ${gone}; ${diff.length} cell(s) differ, e.g. ${diff.slice(0, 4).map((m) => `${m.pos} ${m.was} -> ${m.now} (${m.class})`).join('; ').slice(0, 300)}`);
    },
  };
}

/**
 * Drives one build through its decisions until it is built: approves the style bible, the massings and the placement as each comes (Proposals level), with
 * a restart at the massings when asked. Returns the steps seen, or null when it stalls.
 */
async function buildThrough(id, from, label, restartAtMassings = false, onStep = null, ms = 720_000) {
  const steps = [];
  let lastApprove = '';
  // past Architect's 600 s wait for a blocked item (so a blocked item fails and is reported, rather than the check giving up first)
  const end = Date.now() + ms;
  // nothing in the lots' way: an animal in a box holds its item up for Architect's whole wait (C30)
  await clearAnimals();
  let at = from;
  while (Date.now() < end) {
    // (an animal or the player in a lot: the run's herder moves them out)
    const since = logSince(at);
    const built = since.match(/is built(?: in part)?: (\d+) buildings? placed/);
    if (built) return { steps, placed: Number(built[1]) };
    // every lot left a pad (a material rule's pre-check): the village's street and square stand, no building
    if (/No building of [^\n]* was placed/.test(since)) return { steps, placed: 0 };
    const stopped = since.match(/The build stopped[^\n]*|[^\n]*is still being built from the stockpile \(\d+%\): it can grow once[^\n]*|No dry, flat room[^\n]*|No room left[^\n]*|Survey failed[^\n]*|Cancelled [^\n]*|The design group failed[^\n]*/);
    if (stopped) {
      fail(label, stopped[0]);
      return null;
    }
    // (a held stage: the land changed under the plan since its check; the player's word builds it as planned)
    const m = since.match(/Style bible ready|massings? (?:are|is) ready|Approve to place|Architect holds the \S+ stage/);
    if (!m) {
      await sleep(1000);
      continue;
    }
    const stepName = stepOf(m[0]);
    steps.push(stepName);
    if (stepName === 'massings are ready' && restartAtMassings) {
      if (onStep) await onStep('restart-before');
      await quit();
      launch();
      await connect();
      if (onStep) await onStep('restart-after');
      if (await waitLog(0, new RegExp(`resume ${id}: [^\\n]*-> REREAD_GROUP`), 30_000)) ok('restart mid-build', label);
      else fail('restart mid-build', `${label}: no re-read`);
      restartAtMassings = false;
    }
    if (onStep) await onStep(stepName);
    at = logSize();
    lastApprove = await cmd(`/steward approve ${id}`);
  }
  // what the build was really doing: its saved phase (the last notice is not the phase) and what the last approve answered
  let phase = 'no saved build';
  try {
    const b = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id);
    if (b) phase = b.state?.phase ?? 'unknown';
  } catch { /* no builds file */ }
  fail(label, `stalled after ${steps.join(', ') || 'nothing'}; saved phase ${phase}; last approve: ${lastApprove || 'none'}`);
  return null;
}

/**
 * Phase 4, Supplied (Architect 0.20's stockpile): in a world with Architect's survival toggle on, a new settlement is Supplied; its build makes the
 * settlement's stockpile, the steward names what a waiting build needs, the builds finish from what goes into the stockpile, and an undo returns to it what
 * they consumed. The toggle is turned off again whatever happens.
 */
async function survivalFlow() {
  await cmd('/architect survival on');
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 9000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = 'Supply Hamlet';
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little hamlet`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('supplied', 'no card');
    await closeScreens();
    await clearAnimals();
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail('supplied', `difficulty ${diff} in a survival world`);
    ok('supplied', `${id} is Supplied in a survival world`);
    // off the lots and the street: a player in a box holds its item up (C30); near enough that the chunks stay loaded
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    const built = await buildThrough(id, from, 'supplied build');
    if (!built) return;
    if (built.placed < 2) return fail('supplied build', `${built.placed} of 2 buildings placed`);
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    const units = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    let sp = await ledger();
    if (!sp || sp.crates < 1) return fail('stockpile', 'no stockpile after the build was placed');
    ok('stockpile', `${sp.crates} crate; the build needs ${units(sp.need)} units of ${Object.keys(sp.need).length} kinds`);
    // the bill said before placing (Architect's full bill per lot, and the street's) matches what the stockpile then owes
    const bill = logSince(from).match(/From materials it needs (about )?(\d+) items[^\n]*/);
    const owed = units(sp.outstanding);
    if (bill && Math.abs(Number(bill[2]) - owed) <= Math.max(5, owed * 0.05)) ok('bill', `${bill[0].slice(0, 160)} (owed ${owed})`);
    else fail('bill', bill ? `said ${bill[2]}, owed ${owed}` : 'no bill said before placing');
    // the steward names what a waiting build needs (Architect's waiting status, after 100 starved ticks)
    const asked = await waitLog(from, /waits for materials: [^\n]*/, 90_000);
    if (asked) ok('material request', asked[0]);
    else fail('material request', 'the steward did not say what a waiting build needs');
    // fill the stockpile with what is still needed (as much as fits; the builds draw it down), until every site stands
    const owner = `steward_mc:settlement/${id}`;
    const deadline = Date.now() + 600_000;
    let done = false;
    while (Date.now() < deadline) {
      sp = await ledger();
      const sites = sp?.sites ?? [];
      done = sites.length > 0 && sites.every((x) => x.state === 'BUILT');
      if (done) break;
      if (Object.keys(sp?.need ?? {}).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      await sleep(3000);
    }
    if (!done) return fail('supplied build', `not all built: ${JSON.stringify(sp?.sites?.map((x) => x.state))}, still needed ${units(sp?.need)}`);
    ok('supplied build', `${sp.sites.length} sites built from the stockpile: ${units(sp.delivered)} delivered, ${units(sp.consumed)} consumed`);
    // undo: what the builds consumed comes back into the stockpile (since Architect 0.77.0's OVF a keyed refund enters it whole, past capacity if need be;
    // refundOverflow, still summed in, never grows since Architect 0.79.0, where every give-back enters the stock: a growth fails the refund); off the street and lots first
    // (Architect holds a removal while a player stands in what it removes), near enough that their chunks stay loaded
    const here = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${here.centerX} ~ ${here.centerZ + 60}`);
    const before = sp;
    // (OVF-S2) the stockpile full before the undo (Architect's TEST capacity, every pile's, reset in finally): its keyed refund takes it past capacity
    const ovf = await dev.request('dev.stockpile.ps', { capacity: before.usedStacks ?? 0 }, { timeoutMs: 30_000 }).catch((e) => ({ error: String(e) }));
    if (ovf?.capacity !== (before.usedStacks ?? 0)) return fail('over capacity', `the TEST capacity was not set: ${JSON.stringify(ovf).slice(0, 200)}`);
    from = logSize();
    await cmd(`/steward undo ${id}`);
    // the undo's own lines go to the command's sender after the command returned (the dev bridge has stopped listening by then): read the history
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(2000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    const undone = last?.kind === 'PROJECT_REMOVED' ? [`Undone: ${last.text}`] : null;
    sp = await ledger();
    const off = [];
    for (const [item, used] of Object.entries(before.consumed)) {
      const back = (sp?.returned?.[item] ?? 0) + (sp?.refundOverflow?.[item] ?? 0) - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (back !== used) off.push(`${item} ${back}/${used}`);
    }
    // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows
    if (overflowGrew(before, sp)) off.push(overflowGrew(before, sp));
    if (undone && /Undone/.test(undone[0]) && off.length === 0) ok('refund', `${undone[0]}; every consumed unit came back (${units(before.consumed)})`);
    else fail('refund', `${undone ? undone[0] : 'no undo'}; refunds off: ${off.slice(0, 8).join(', ')}`);
    // (OVF-S2) past capacity: all of the refund in the stock (returned grew by exactly what was consumed, refundOverflow unchanged, so nothing lies by the
    // crate), the line said with its excess, and an item no build needs refused at the crate with Architect's over-capacity message
    const overflowed = Object.entries(sp?.refundOverflow ?? {}).filter(([k, n]) => n !== (before.refundOverflow?.[k] ?? 0));
    const inStock = Object.entries(before.consumed).filter(([k, n]) => (sp?.returned?.[k] ?? 0) - (before.returned?.[k] ?? 0) !== n);
    const pastCap = (sp?.usedStacks ?? 0) - (sp?.capacityStacks ?? 0);
    const said = await waitLog(from, /holds more than it fits: (\d+) stacks? over[^\n]*/, 30_000);
    if (pastCap > 0 && overflowed.length === 0 && inStock.length === 0 && said && Number(said[1]) === pastCap) {
      ok('over capacity', `${sp.usedStacks} of ${sp.capacityStacks} stacks, all of the refund in the stock: ${said[0].slice(0, 200)}`);
    } else {
      fail('over capacity', `${sp?.usedStacks} of ${sp?.capacityStacks} stacks; overflow ${JSON.stringify(overflowed)}; not in stock ${inStock.slice(0, 6).join(' ')};`
        + ` said ${said ? said[0].slice(0, 160) : 'nothing'}`);
    }
    // the crates lie within 8 of the stone (Insert reaches 16), on the ground; nothing is being built, so no build needs cobblestone
    await cmd(`/spreadplayers ${here.centerX} ${here.centerZ} 0 1 false @p`);
    // none carried before (so the count after is the 16 given, none other)
    await dev.request('dev.command', { cmd: '/clear @p minecraft:cobblestone' }).catch(() => null);
    await cmd('/give @p minecraft:cobblestone 16');
    // dev.request answers the bridge's raw response, a refusal included ({ok: false, error}), never a rejection: Architect 0.78.0's Insert from inventory
    // moves nothing into a stockpile over capacity and throws Stockpiles.OVER_CAPACITY (a DevException), so the answer is not ok and moves nothing
    const refused = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, inventory: true }, { timeoutMs: 30_000 })
      .then((r) => ({ ok: r?.ok === true, moved: r?.moved, error: r?.error }), (e) => ({ ok: false, lost: String(e?.message ?? e) }));
    const spR = await ledger();
    // the player's 16 still with them, nothing left the inventory: /clear's command result is the count it removed (dev.command's typed result)
    const cleared = await dev.request('dev.command', { cmd: '/clear @p minecraft:cobblestone' }).catch(() => null);
    const kept = Number(cleared?.result ?? 0);
    const stillOver = (spR?.usedStacks ?? 0) > (spR?.capacityStacks ?? 0);
    // Architect's refusal carries no code (DevBridge sends a DevException as its message only): its exact words, Stockpiles.OVER_CAPACITY
    const OVER_CAPACITY = 'This stockpile is over capacity: use or take stock first';
    if (!refused.ok && !refused.lost && refused.moved == null && refused.error === OVER_CAPACITY && !spR?.stock?.['minecraft:cobblestone'] && kept === 16 && stillOver) {
      ok('over capacity refusal', `${refused.error.slice(0, 160)}; 16 cobblestone kept, none in stock`);
    } else {
      fail('over capacity refusal', `${JSON.stringify(refused).slice(0, 200)}; cobblestone in stock ${spR?.stock?.['minecraft:cobblestone'] ?? 0}; kept ${kept}/16;`
        + ` ${spR?.usedStacks} of ${spR?.capacityStacks} stacks`);
    }
  } finally {
    await dev.request('dev.stockpile.ps', { capacity: -1 }, { timeoutMs: 30_000 }).catch(() => null);
    await cmd('/architect survival off');
  }
}

/**
 * Plan v1 for a Supplied settlement (Architect RS; docs/COMPOSITION.md section 12): in a survival world a walled town's composed plan is checked in survival
 * (its bill said), its stockpile made first, and realised from the artifact in construction mode. Half of what it needs is fed, the steward names what waits
 * (a lot or a plan part, the wall), then the rest until Architect says it is done (the steward says so); undone, every consumed unit comes back.
 */
async function suppliedPlanFlow() {
  // Architect builds a region from materials only in a survival world: its toggle on and the world's default mode not creative (the player stays creative)
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 39000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = 'Supply Walls';
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'walled_town.json'), 'utf8')).answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little walled market town`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('supplied plan', 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('supplied plan', 'no plan composed');
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail('supplied plan', `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    const units = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    const half = (o) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, Math.max(1, Math.floor(v / 2))]).filter(([, v]) => v > 0));
    from = logSize();
    await cmd(`/steward start ${id} 3 30`);
    // the feeder: half of what is needed once the region's targets ask, then (the steward having named a wait) all of it, until the build is done
    // the feeder: half of what is needed once the region's targets ask (accepted into the stockpile); the build then pauses on the rest (the ledger still
    // owes, 20 s on); then all of it, until the build is done. The steward names a wait once per wait ([name] in the chat), before or after the half
    let stop = false, fedAt = 0, halfAccepted = 0, paused = null, inFlight = null;
    const feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        const sp = await ledger().catch(() => null);
        if (!sp || !Object.keys(sp.need ?? {}).length) continue;
        if (!halfAccepted) {
          const r = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half(sp.need) }).catch(() => null);
          halfAccepted = units(r?.accepted ?? {});
          if (halfAccepted) fedAt = Date.now();
          continue;
        }
        if (paused == null) {
          if (Date.now() - fedAt < 20_000) continue;
          paused = units(sp.need);
          // (Architect D3) a district beside a town still being built: in flight, refused OVERLAP_BUSY
          const rl = await dev.request('dev.region.list').catch(() => null);
          const building = (rl?.regions ?? []).find((v) => v.owner === owner && v.state === 'PLACING');
          if (building) {
            // asked without holding the feeder up: a dry beside check under load can take minutes, and the build starves while nothing is fed
            inFlight = besideAsk(id, building.id);
            // back off the lots: a player in a box holds its target up
            await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
          }
        }
        await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      }
    })();
    // (Architect close-out A) a restart at the massings: the build's plan is used again (its keyed pin re-pinned); then, before placing, a pillar on the
    // plan's land makes its artifact stale: re-checked, and realised under the same key
    let sha0 = null, pinBefore = null, pinAfter = null, staled = false;
    // the game's log starts afresh at the restart: what it said before is kept, and the new log read from its start
    let pre = '';
    const said = () => pre + logSince(from);
    const pinsOf = async (sha) => JSON.stringify((await dev.call('dev.coa.artifact', { sha }).catch(() => ({})))?.pins ?? null);
    const onStep = async (step) => {
      if (step === 'restart-before') {
        pre = logSince(from);
        sha0 = pre.match(new RegExp(`plan of ${id}: artifact ([0-9a-f]{64})`))?.[1] ?? null;
        if (sha0) pinBefore = await pinsOf(sha0);
      } else if (step === 'restart-after') {
        from = 0;
        await waitLog(0, new RegExp(`resume ${id}: plan [^\n]* used again`), 60_000);
        if (sha0) pinAfter = await pinsOf(sha0);
      } else if (step === 'Approve to place' && !staled) {
        staled = true;
        // the plan lays out round the stockpile, differently each run: pillars on each side, so one stands on its land
        for (const [dx, dz] of [[12, 0], [-12, 0], [0, 12], [0, -12], [20, 0], [-20, 0], [0, 20], [0, -20]]) {
          await cmd(`/fill ${claim.centerX + dx} 65 ${claim.centerZ + dz} ${claim.centerX + dx} 67 ${claim.centerZ + dz} minecraft:cobblestone`);
        }
      }
    };
    // built from materials as the feeder delivers them: it has taken over 12 minutes on a loaded machine
    const built = await buildThrough(id, from, 'supplied plan', true, onStep, 1_200_000);
    if (!built) { stop = true; await feeder; return; }
    const log = said();
    const bill = log.match(/From materials, the plan's ground, streets and parts need [^\n]*/);
    const placed = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const area = (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
    if (!area) { stop = true; await feeder; return fail('supplied plan', 'no protected area over the stockpile before the check'); }
    if (bill && /^region:/.test(placed?.siteGroup ?? '') && /Laying out the village from its plan/.test(log)) ok('supplied plan', `${bill[0].slice(0, 150)}; placed from the plan (${placed.siteGroup}), round the stockpile's area ${area.x0},${area.z0}..${area.x1},${area.z1}`);
    else { stop = true; await feeder; return fail('supplied plan', `bill ${bill ? 'said' : 'not said'}; history ${placed?.siteGroup}; ${(log.match(/Laying out[^\n]*/) ?? ['no plan layout'])[0]}`); }
    // fully built from the stockpile: Architect's build is done, and the steward says so
    // close-out A: the keyed pin used again at the restart (its time moved), the stale artifact re-checked and realised under the same key, and every
    // keyed pin of that key ended by the realise
    const realises = [...said().matchAll(new RegExp(`realise ${id}: artifact ([0-9a-f]{64}) under key (\\S+) \\((first|after a re-check)\\)`, 'g'))];
    const retried = realises.find((r) => r[3] === 'after a re-check');
    const keys = new Set(realises.map((r) => r[2]));
    const left = await Promise.all([...new Set(realises.map((r) => r[1]))].map(async (sha) => [sha.slice(0, 8), await pinsOf(sha)]));
    // (dev.coa.artifact lists the pins' owners, not their keys or times: the use at the restart is Steward's log line, the pin there before and after)
    const usedAgain = new RegExp(`resume ${id}: plan [^\\n]* used again`).test(said());
    const pinnedLeft = left.filter(([, p]) => p && p.includes(owner));
    if (sha0 && pinBefore?.includes(owner) && pinAfter?.includes(owner) && usedAgain) ok('plan pinned across the restart', `${sha0.slice(0, 8)} pinned before and after, and used again at the resume`);
    else fail('plan pinned across the restart', `artifact ${sha0}; before ${pinBefore}; after ${pinAfter}; used again ${usedAgain}`);
    if (retried && keys.size === 1 && /\.vrealise$/.test([...keys][0]) && /land under the plan changed/.test(said())) ok('stale retry, one key', `${realises.length} realises under ${[...keys][0]}, the second after a re-check`);
    else fail('stale retry, one key', `${realises.map((r) => `${r[1].slice(0, 8)} ${r[2]} ${r[3]}`).join('; ') || 'no realise logged'}`);
    if (pinnedLeft.length === 0 && left.length) ok('pins let go', `${left.map(([s8]) => s8).join(', ')}: no pin of this settlement left once realised`);
    else fail('pins let go', `still pinned: ${pinnedLeft.map(([s8, p]) => `${s8} ${p}`).join('; ')}`);
    const stageSaid = said().match(/\] The [^\n]*? waits for [^\n]*? to be built\.[^\n]*/);
    if (stageSaid) ok('stage wait said', stageSaid[0].slice(0, 160));
    const doneSaid = await waitLog(from, new RegExp(`${'Supply Walls'} is built: everything its plan laid out stands`), 600_000);
    stop = true;
    await feeder;
    const sp = await ledger();
    const asked = said().match(/\[Supply Walls\] The [^\n]*? waits for materials: [^\n]*/);
    if (asked && halfAccepted > 0 && paused > 0) ok('supplied plan wait', `${halfAccepted} units fed, then paused owing ${paused}; ${asked[0].slice(0, 160)}`);
    else fail('supplied plan wait', `named ${asked ? 'yes' : 'no'}; half accepted ${halfAccepted}; owing 20 s after it ${paused}`);
    if (doneSaid) ok('supplied plan built', `${units(sp?.delivered)} delivered, ${units(sp?.consumed)} consumed`);
    else return fail('supplied plan built', `not done in 10 min; still needed ${units(sp?.need)}`);
    // (Architect D3) the district beside it: refused while the town was in flight; once the town is built from materials, the check fits
    const flight = inFlight ? await inFlight : null;
    if (flight && !flight.fits && /OVERLAP_BUSY/.test(`${flight.reason} ${flight.code} ${flight.message} ${flight.refused}`)) ok('beside a town in flight', String(flight.message ?? flight.refused).slice(0, 140));
    else fail('beside a town in flight', flight ? JSON.stringify(flight).slice(0, 240) : 'the town was never seen placing');
    // (the town's growth from materials is supplied-growth's, through Steward alone; the old dev-call check here is retired)
    // undone: every unit still consumed back in the stockpile (since OVF, 0.77.0, all of it, past capacity if need be; refundOverflow, still summed in,
    // never grows since Architect 0.79.0: a growth fails the refund)
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
    const before = await ledger();
    await cmd(`/steward undo ${id}`);
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(2000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    const after = await ledger();
    const off = [];
    for (const [item, all] of Object.entries(before?.consumed ?? {})) {
      // what is still consumed (a growth undone earlier gave its share back already)
      const used = all - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (used <= 0) continue;
      const back = (after?.returned?.[item] ?? 0) + (after?.refundOverflow?.[item] ?? 0) - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (back !== used) off.push(`${item} ${back}/${used}`);
    }
    // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows
    if (overflowGrew(before, after)) off.push(overflowGrew(before, after));
    if (last?.kind === 'PROJECT_REMOVED' && off.length === 0) ok('supplied plan refund', `${last.text}; every consumed unit came back (${units(before?.consumed)})`);
    else fail('supplied plan refund', `${last?.kind}; refunds off: ${off.slice(0, 8).join(', ')}`);
  } finally {
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (Architect close-out A) A material rule over the buildings alone: "copper buildings" (`over: "lots"`), the town's streets free. Checked, the rule fits
 * (measured over everything it would be refused: the streets aren't copper); the stub's timber designs break it, so the pre-check leaves them pads.
 */
async function copperLotsFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 42000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Copper Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'copper_lots.json'), 'utf8')).answer)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a hamlet of copper buildings`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('copper lots', 'no card');
  const composed = await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after[^\n]*`), 240_000);
  if (composed && / 0 pending, 0 unfit/.test(composed[0])) ok('copper lots', `${composed[0].slice(0, 120)}: the rule over the buildings fits, the streets free`);
  else return fail('copper lots', composed ? composed[0] : 'no plan composed');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  await waitLog(from, /Laying out the village from its plan[^\n]*/, 60_000);
  await cmd('/tp @p ~ ~ ~90');
  const built = await buildThrough(id, from, 'copper lots');
  if (!built) return;
  const padded = logSince(from).match(/(\S+) is left a pad: its design breaks the plan's rule on copper[^\n]*/);
  if (padded) ok('copper lots pre-check', padded[0].slice(0, 140));
  else fail('copper lots pre-check', 'no lot left a pad for the copper rule');
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 60 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  if (last?.kind !== 'PROJECT_REMOVED') fail('copper lots undo', `last op ${last?.kind}`);
}

/**
 * (Architect close-out A) A flat village's plan, never realised, is discarded when its build is cancelled (not left for the sweep).
 */
async function discardFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 45000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Discard Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('discard', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  // the bible approved; at the massings, the build is cancelled before anything is placed
  const end = Date.now() + 300_000;
  let at = from;
  while (Date.now() < end) {
    const since = logSince(at);
    if (/massings? (?:are|is) ready/.test(since)) break;
    if (/Style bible ready/.test(since)) { at = logSize(); await cmd(`/steward approve ${id}`); }
    await sleep(1000);
  }
  await cmd(`/steward cancel ${id}`);
  const discarded = await waitLog(from, new RegExp(`discarded the village plan (\\S+) of ${id}'s ended build (\\S+)`), 60_000);
  if (!discarded) return fail('discard', `no plan discarded after the cancel; ${logSince(from).split('\n').filter((l) => /discard|cancel/i.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
  const files = await dev.call('dev.coa.planFiles', { planId: discarded[1] }).catch((e) => ({ error: String(e) }));
  if (files.discarded && !files.plan) ok('discard', `the cancelled build's village plan ${discarded[1]} discarded (its tombstone kept)`);
  else fail('discard', `plan ${discarded[1]}: ${JSON.stringify(files).slice(0, 200)}`);
  // nothing answers for its key any more: no plan by key, no check record by key (the verifier's fix, 5cd766d4)
  const owner = `steward_mc:settlement/${id}`, key = `steward.${discarded[2]}.vplan`;
  const byKey = await dev.call('dev.coa.planByKey', { owner, opKey: key }).catch((e) => ({ error: String(e) }));
  const checkByKey = await dev.request('dev.region.checkByKey', { owner, opKey: key }).catch((e) => ({ error: String(e) }));
  const noCheck = !checkByKey?.check && !checkByKey?.checkId && !checkByKey?.artifactSha;
  if (!byKey?.planId && noCheck) ok('discard by key', `${key}: no plan, no check`);
  else fail('discard by key', `${key}: planByKey ${JSON.stringify(byKey).slice(0, 120)}; checkByKey ${JSON.stringify(checkByKey).slice(0, 120)}`);
}

/**
 * (Architect D3) A district beside a settlement's town region, as Steward's district move will ask for it: the `districts` program with one plain district
 * of two house lots, Steward's lot tags, owner and keys, its request claim on the town's east side overlapping it by 8 columns. `check` asks the dry
 * `checkBeside` (nothing kept); else a real plan under `<key>.dplan`. Returns DevBridge's answer.
 */
async function besideAsk(id, townRegion, { check = true, key = null, lots = 2, opKey = null, ext = null } = {}) {
  const st = settlements().find((x) => x.id === id);
  const c = st.claim, r = c.radius;
  // the town's chunks loaded first (D3 surveys loaded chunks only)
  await cmd(`/tp @p ${c.centerX + r - 4} ~ ${c.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const x0 = c.centerX + r - 7;
  const spec = { districts: [{ id: 'quay', size: [48, 48], lots: Array.from({ length: lots }, (_, k) => ({ id: `quay_${k + 1}`, type: 'house', role: 'house', size: [9, 9],
    landmark: false, ext: { 'steward_mc:settlement': id, 'steward_mc:lot': `quay_${k + 1}`, 'steward_mc:role': 'house' } })) }] };
  const body = { program: 'districts', params: { spec }, claim: [x0, c.centerZ - 48, x0 + 96, c.centerZ + 48], owner: `steward_mc:settlement/${id}`, beside: townRegion };
  if (check) return dev.request('dev.region.checkBeside', body, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  return dev.request('dev.region.plan', { ...body, ...(key ? { opKey: `${key}.dplan` } : {}), ...(opKey ? { opKey } : {}), ...(ext ? { ext } : {}) }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
}

/** A plan's files in the sidecar's data (Architect's own store: GJ's reach.gate and join are read from here, as its gate driver does). */
/**
 * (P065, Architect SR) Architect's region ghost for the newest plan with lot `lotId`, seen from in front of that lot's entrance: the shot and what the
 * ghost reports (dev.region.ghost {}: tiles and cells shown). A hidden room's host is drawn as before the room, so the shot shows no room.
 */
async function hiddenRoomGhost(lotId) {
  const root = path.join(GAME, 'architect', 'sidecar-data', 'regions', 'plans');
  let best = null;
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    try {
      const f = path.join(root, d, 'meta.json');
      const meta = JSON.parse(fs.readFileSync(f, 'utf8'));
      const t = fs.statSync(f).mtimeMs;
      if (meta.lots?.[lotId] && (!best || t > best.t)) best = { planId: d, meta, t };
    } catch { /* not a plan dir */ }
  }
  if (!best) return { refused: `no plan with lot ${lotId}` };
  const secret = Object.entries(best.meta.parts ?? {}).filter(([, v]) => v?.secret).map(([k]) => k);
  const shown = await dev.request('dev.region.ghost', { planId: best.planId }, { timeoutMs: 120_000 }).catch((e) => ({ refused: String(e) }));
  if (shown?.refused) return { planId: best.planId, refused: shown.refused, secret };
  // the camera on the hidden room's entrance (its door part's top cell in the IR, the trapdoor), else on the lot's entrance
  let at = best.meta.lots[lotId].entrance, on = 'the lot entrance';
  try {
    const door = planIr(best.planId).parts?.find((p) => secret.includes(p.id) && /_door$/.test(p.id))?.ops?.[0]?.bounds;
    if (door) { at = [door.maxX, door.maxY, door.maxZ]; on = `${secret.find((x) => /_door$/.test(x))} at ${at.join(' ')}`; }
  } catch { /* no IR: the lot entrance */ }
  const [x, y, z] = at;
  const back = await cmd('/data get entity @p Pos');
  await cmd(`/tp @p ${x + 4.5} ${y + 5} ${z + 5.5} facing ${x + 0.5} ${y} ${z + 0.5}`);
  let state = null;
  for (let i = 0; i < 30 && !(state?.cellsShown > 0); i++) { await sleep(1000); state = await dev.request('dev.region.ghost', {}).catch(() => null); }
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-hidden-room-ghost', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.region.ghost', { off: true }).catch(() => null);
  const pos = back.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
  if (pos) await cmd(`/tp @p ${pos[1]} ${pos[2]} ${pos[3]}`);
  return { planId: best.planId, on, shot, cells: state?.cellsShown ?? 0, tiles: state?.tilesShown ?? 0, shownKeys: Object.keys(state?.shown ?? {}).length, secret };
}

const planDir = (planId) => path.join(GAME, 'architect', 'sidecar-data', 'regions', 'plans', planId);
const planIr = (planId) => JSON.parse(fs.readFileSync(path.join(planDir(planId), 'ir.json'), 'utf8'));
const planJoin = (planId) => { try { return JSON.parse(fs.readFileSync(path.join(planDir(planId), 'meta.json'), 'utf8')).districts?.join ?? null; } catch { return null; } };

/** Whether this Architect revises regions (6d RV): its dev bridge has the revision hooks. */
async function revisesRegions() {
  const probe = await dev.request('dev.rv.state', { region: 'none' }).catch((e) => ({ refused: String(e) }));
  // an Architect without revisions answers an unknown type (as an error, or a refusal)
  return !/unknown type|unknown method|no such/i.test(`${probe?.error ?? ''} ${probe?.refused ?? ''}`);
}

/** Whether this Architect grows regions (6d GR): its revision plan takes a growth ({@code params: {grow}}). */
async function growsRegions() {
  const h = await dev.request('dev.help').catch(() => null);
  return JSON.stringify(h ?? {}).includes('params: {grow');
}

const plusItems = (a, b) => { const o = { ...a }; for (const [k, v] of Object.entries(b ?? {})) o[k] = (o[k] ?? 0) + v; return o; };
const minusItems = (a, b) => { const o = {}; for (const [k, v] of Object.entries(a ?? {})) { const n = v - (b?.[k] ?? 0); if (n) o[k] = n; } return o; };
const sameItems = (a, b) => JSON.stringify(Object.entries(a ?? {}).filter(([, v]) => v).sort()) === JSON.stringify(Object.entries(b ?? {}).filter(([, v]) => v).sort());

/**
 * (GE, A2) A growth of a town built from materials that ends before its realise, nothing written: 'mode', the world's mode turned to building at once
 * at the massings (the realise re-checks it and refuses in plain words); 'cancel', cancelled at the massings. The toggle is turned on again whatever
 * happens.
 */
async function suppliedEndsEarly(id, region, box, how) {
  const label = how === 'mode' ? 'supplied growth mode change' : 'supplied growth cancel';
  const p = await askBuilding(id, how === 'mode' ? 'reading room' : 'archive', 'S');
  if (!p) return fail(label, 'no proposal');
  await clearAnimals();
  const snap = path.join(ROOT, 'artifacts', 'e2e', `supplied-ends-${how}-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  const revs0 = ((await regionView(region)).revisions ?? []).length;
  const from = logSize();
  try {
    await cmd(`/steward proposals ${id} accept ${p.key}`);
    const atMassings = async (step) => {
      if (step !== 'massings are ready') return;
      if (how === 'mode') { await cmd('/architect survival off'); return; }
      await cmd(`/steward cancel ${id}`);
      return 'hold';
    };
    const until = how === 'mode' ? /Not placed: the world's mode changed[^\n]*|built from materials and this world builds at once now[^\n]*|grows a town only the way it was built[^\n]*/
      : /Cancelled [^\n]*/;
    const said = await driveUntil(id, from, until, 900_000, atMassings);
    await sleep(5000);
    const revs1 = ((await regionView(region)).revisions ?? []).length;
    const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
    const off = (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
    let left = -1;
    try { left = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.filter((b) => b.settlementId === id).length; } catch { /* none */ }
    const plain = said && !/NOT_ALLOWED|survival_unfinished|plan it again/.test(said[0]);
    if (plain && revs1 === revs0 && off.length === 0 && left === 0) ok(label, `${said[0].slice(0, 160)}; no revision, 0 cells changed, the build ended`);
    else fail(label, `said ${said ? said[0].slice(0, 120) : 'nothing'}; revisions ${revs0} -> ${revs1}; ${off.length} cell(s) differ; builds left ${left}; ${chatTail(from)}`);
  } finally {
    if (how === 'mode') await cmd('/architect survival on');
  }
}

/**
 * (docs/GROWTH.md, slice A2) A town built from materials grows from materials, through Steward alone (no dev revision call): a Supplied town from an
 * unwalled composed plan is fed until built; a library asked in talk and accepted is planned and realised as a revision of the town under the build's
 * keys; while its targets wait for items, undo is refused in plain words with nothing written; fed again, the steward says the town is built, and the
 * revision's bills are what the stockpile paid; undone, what it consumed comes back exactly once, and the next undo takes the town with its refund.
 */
async function suppliedGrowthFlow(mode = null) {
  // (slice PV1) 'plan': a plan-v1 town from materials whose plan names a library its first build left out: the addition takes that lot from the plan
  // (its id, size and zone), is billed from the stockpile, undone while waiting with paid == returned once, then the town undone
  const fromPlan = mode === 'plan';
  const label = fromPlan ? 'plan growth' : 'supplied growth';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  // the feeder: 'all' feeds what the stockpile's targets need; 'nudge' feeds half of it every 30 s while the growth's revision is still being placed (Architect
  // can hold a revision's later items until its earlier targets are built), so it ends with targets still waiting
  let feeding = false, stop = false, nudge = null, nudgedAt = 0;
  let feeder = null;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 66000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = fromPlan ? 'Plan Growth' : 'Supply Growth';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    // an unwalled town: the walled one's street can't extend through its wall (NO_ROOM [street])
    // no_wood's two cottages on a flat village street, without its palette rule (the sim's designs would break it, leaving every lot a pad)
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town that will grow`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail(label, `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
    await away();
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    // the feeder: what the stockpile's targets need, while feeding is on
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (nudge && Date.now() - nudgedAt > 30_000) {
          const v = await dev.request('dev.region.state', { region: nudge }).catch(() => null);
          const revs = (v?.view ?? v ?? {}).revisions ?? [];
          const head = revs.sort((x, y) => y.rid - x.rid)[0];
          if (head && /^(ACCEPTED|PLACING)$/.test(head.state)) {
            const sp = await ledger().catch(() => null);
            const half = Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, n]) => [k, Math.max(1, Math.floor(n / 2))]));
            if (Object.keys(half).length) { await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half }).catch(() => null); nudgedAt = Date.now(); }
          }
        }
        if (!feeding) continue;
        const sp = await ledger().catch(() => null);
        if (sp && Object.keys(sp.need ?? {}).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      }
    })();
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    const town = await buildThrough(id, from, `${label} town`, false, null, 1_200_000);
    if (!town) return;
    const builtRe = new RegExp(`${name} is built: everything its plan laid out stands`);
    if (!(await waitLog(from, builtRe, 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const st0 = settlements().find((x) => x.id === id);
    const founding = (st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const region = /^region:(.+)$/.exec(founding?.siteGroup ?? '')?.[1];
    if (!region) return fail(label, `the town is not a region: ${founding?.siteGroup}`);
    if (town.placed < 1) return fail(`${label} town`, `${region}: no building placed`);
    ok(`${label} town`, `${region} built from the stockpile (${town.placed} buildings)`);
    const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
    // (GE, A2) two growths that end before their realise: the world's mode changed while one was designed; another cancelled while designed
    if (!fromPlan) {
      await suppliedEndsEarly(id, region, box, 'mode');
      await suppliedEndsEarly(id, region, box, 'cancel');
    }
    // (PV1) the kept plan names a library the first build left out (as a lot that didn't fit): added to its zone, the plan's time kept
    const planLot = { id: 'library_1', type: 'library', role: 'library', label: 'the town library', size: [11, 13], brief: 'A tall hall of shelves with reading alcoves.' };
    if (fromPlan) {
      const said = await cmd(`/steward dev plan_lot ${id} town ${JSON.stringify(planLot)}`);
      if (!/plan lot library_1 added to town/.test(said)) return fail(label, `the plan lot was not added: ${said}`);
    }
    // the ground before the growth: the growth's undo must leave it so (the stockpile's crates, whose contents the refund changes, aside)
    const snapPre = path.join(ROOT, 'artifacts', 'e2e', `supplied-growth-pre-${id}.snap.gz`);
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snapPre }, { timeoutMs: 1_800_000 });
    const rs0 = await dev.request('dev.rs.state', { region }, { timeoutMs: 120_000 }).catch(() => null);
    const targets0 = new Set((rs0?.targets ?? []).map((t) => t.id));
    const sp0 = await ledger();
    // asked for a library in talk, accepted: an addition with no district, which grows the town from materials
    await cmd(`/steward dev sim_answer talk ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer)}`);
    await cmd(`/steward talk ${id} we need a library for the scholars`);
    let lib = null;
    for (let i = 0; i < 60 && !lib; i++) {
      await sleep(1000);
      lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_')) ?? null;
    }
    if (!lib) return fail(label, 'no library proposal');
    await clearAnimals();
    from = logSize();
    nudge = region;
    await cmd(`/steward proposals ${id} accept ${lib.key}`);
    const planned = await waitLog(from, /The town grows(?: from its plan)?: [^\n]*/, 120_000);
    const grew = await buildThrough(id, from, label, false, null, 1_200_000);
    nudge = null;
    if (!grew) return;
    const st1 = settlements().find((x) => x.id === id);
    const op = (st1?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const m = /^revision:(.+):(\d+)$/.exec(op?.siteGroup ?? '');
    const view = async () => { const v = await dev.request('dev.region.state', { region }).catch(() => null); return v?.view ?? v ?? {}; };
    let rv = await view();
    const rev = (rv.revisions ?? []).find((r) => String(r.rid) === m?.[2]);
    const keyed = new RegExp(`steward\\.[^.]+\\.vgrowrealise`).test(String(rev?.opKey ?? '')) || rev?.opKey == null;
    const bill = logSince(from).match(/The addition's construction sites stand and are built from the stockpile[^\n]*/);
    if (planned && m && m[1] === region && rev && grew.placed >= 1 && bill) ok(label, `planned and realised from materials as revision ${m[2]} of ${region} (${rev.state}); ${bill[0].slice(0, 140)}`);
    else return fail(label, `planned ${!!planned}; entry ${op?.siteGroup}; revision ${JSON.stringify(rev)?.slice(0, 160)}; placed ${grew.placed}; bill ${bill ? 'said' : 'not said'}; keyed ${keyed}`);
    // (PV1) the lot is the plan's: its own id in the region under this revision, its size and zone as the plan's, said as the plan's
    if (fromPlan) {
      const said = logSince(from).match(/The town grows from its plan: [^\n]*/);
      const lot = (rv.lots ?? []).find((l) => l.id === planLot.id);
      const line = logSince(from).match(/from its plan, lot library_1 \(library (\d+)x(\d+)\) in zone (\S+)/);
      const sized = line && Number(line[1]) === planLot.size[0] && Number(line[2]) === planLot.size[1] && line[3] === 'town';
      if (said && lot && String(lot.revision) === m[2] && sized) ok(`${label} from the plan`, `${said[0].slice(0, 140)}; region lot ${lot.id} (revision ${lot.revision}, ${lot.state}); ${line[0]}`);
      else return fail(`${label} from the plan`, `said ${said ? said[0] : 'nothing'}; lot ${JSON.stringify(lot)}; line ${line ? line[0] : 'none'}; lots ${(rv.lots ?? []).map((l) => l.id).join(', ')}`);
    }
    // (A2L) every take-up judged the same way (the GPT design review 3): what came back = what the growth drew, and it is in the crates (the stock gained
    // exactly the refund, nothing overflowed), once (nothing more 20 s on); one entry and one completion under its revision's tag; none of its sites left
    // in the ledger, nothing outstanding; its revision UNDONE; the ground as before the growths, the crates aside. "Nothing overflowed" (over empty) holds
    // by Architect 0.77.0's OVF: a take-up's refund is keyed (a region or group removal), so it enters the stock whole, past capacity if need be, and
    // refundOverflow grew only by unkeyed give-backs (a swap's old block, the feed's bucket), which no take-up makes; since Architect 0.79.0 (T0)
    // every give-back enters the stock and it never grows
    const delta = (a, b) => { const o = {}; for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) { const n = (a?.[k] ?? 0) - (b?.[k] ?? 0); if (n) o[k] = n; } return o; };
    const backOf = (x) => plusItems(x?.returned, x?.refundOverflow);
    const crates = () => (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
    const judge = async (lbl, tag, spStart, spBefore, siteIds, sinceLog = null, wantPaid = true) => {
      const spAfter = await ledger();
      await sleep(20_000);
      const spLater = await ledger();
      // over [spBefore, spLater]: the crates gained what came back less what was still drawn meanwhile (a cancel stops the draws only once it runs)
      const paid = delta(spLater?.consumed, spStart?.consumed);
      const back = delta(backOf(spLater), backOf(spBefore));
      const gain = delta(spLater?.stock, spBefore?.stock);
      const expected = delta(delta(back, delta(spLater?.refundOverflow, spBefore?.refundOverflow)), delta(spLater?.consumed, spBefore?.consumed));
      const over = delta(spLater?.refundOverflow, spBefore?.refundOverflow);
      // nothing more 20 s on: no refund, no draw, and the crates as they were
      const again = plusItems(plusItems(delta(backOf(spLater), backOf(spAfter)), delta(spLater?.consumed, spAfter?.consumed)), delta(spLater?.stock, spAfter?.stock));
      const log = settlements().find((x) => x.id === id)?.log ?? [];
      const placedN = log.filter((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === tag).length;
      const removedN = log.filter((e) => e.kind === 'PROJECT_REMOVED' && e.siteGroup === tag).length;
      const noteN = log.filter((e) => e.kind === 'NOTE' && e.siteGroup === tag && /^The addition was not placed/.test(e.text ?? '')).length;
      const once = placedN === 1 ? removedN === 1 && noteN === 0 : placedN === 0 && removedN === 0 && noteN === 1;
      const rid = /:(\d+)$/.exec(tag)?.[1];
      const r = ((await view()).revisions ?? []).find((x) => String(x.rid) === rid);
      const mine = new Set([...(siteIds ?? []), ...(r?.sites ?? [])]);
      const left = (spAfter?.sites ?? []).filter((x) => mine.has(x.id)).map((x) => `${x.id} ${x.state}`);
      const area = crates();
      // the crates left out by Architect's diff (their contents change with the bills and the refund), growing plants aside, and the whole
      // count judged from d.classes: d.list is capped (2,000), so a leftover block past the cap would be missed (E2E-CX; batch-2 GPT review)
      const exclude = area ? [[area.x0, box[1], area.z0, area.x1, box[4], area.z1]] : [];
      const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snapPre, exclude }, { timeoutMs: 1_800_000 });
      const offCount = d.classes ? Object.entries(d.classes).filter(([k]) => !/^(growth|grazed)$/.test(k)).reduce((a, [, v]) => a + v, 0) : -1;
      const off = (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
      const owing = Object.keys(spAfter?.outstanding ?? {}).length;
      const good = r?.state === 'UNDONE' && (!wantPaid || Object.keys(paid).length > 0) && sameItems(back, paid) && sameItems(gain, expected) && !Object.keys(over).length
        && !Object.keys(again).length && once && !left.length && !owing && offCount === 0 && !(sinceLog != null && builtRe.test(logSince(sinceLog)));
      const said = `${tag} ${r?.state}; paid ${JSON.stringify(paid).slice(0, 120)}; back ${JSON.stringify(back).slice(0, 120)}; stock +${JSON.stringify(gain).slice(0, 100)} (expected ${JSON.stringify(expected).slice(0, 100)})`;
      if (good) ok(lbl, `${said}; once (${placedN} entry, ${removedN + noteN} completion, nothing more 20 s on); no feed left; the ground as before`);
      else fail(lbl, `${said}; overflow ${JSON.stringify(over)}; more ${JSON.stringify(again)}; entries ${placedN}/${removedN}/${noteN}; built said ${sinceLog != null && builtRe.test(logSince(sinceLog))}; left ${left.slice(0, 4).join(', ')}; owing ${owing}; ${offCount} cell(s) differ ${JSON.stringify(off.slice(0, 3))}`);
      return good;
    };
    /** Feeds part of what the stockpile owes until something is drawn (half of each kind, then all but the kind owed least), leaving something owed. */
    const feedPart = async (spStart) => {
      const drew = async () => { for (let i = 0; i < 30; i++) { await sleep(2000); if (Object.keys(delta((await ledger())?.consumed, spStart?.consumed)).length) return true; } return false; };
      if (Object.keys(delta((await ledger())?.consumed, spStart?.consumed)).length) return true;
      const need = (await ledger())?.need ?? {};
      if (!Object.keys(need).length) return false;
      await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(Object.entries(need).map(([k, n]) => [k, Math.max(1, Math.floor(n / 2))])) }).catch(() => null);
      if (await drew()) return true;
      const rest = Object.entries((await ledger())?.need ?? {}).sort((a, b) => a[1] - b[1]);
      if (rest.length < 2) return false;
      await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(rest.slice(1)) }).catch(() => null);
      return drew();
    };
    /** A growth accepted from talk; 'end': until its build ends with targets waiting (fed in part when {@code part}); 'held': realised, its answer held, fed in part. */
    const grow = async (lbl, mode, part = false) => {
      const q = await askBuilding(id, 'library');
      if (!q) { fail(lbl, 'no library proposal'); return null; }
      await clearAnimals();
      await away();
      const spStart = await ledger();
      const f = logSize();
      nudge = mode === 'end' ? region : null;
      await cmd(`/steward proposals ${id} accept ${q.key}`);
      if (mode === 'end') {
        const g = await buildThrough(id, f, lbl, false, null, 1_200_000);
        nudge = null;
        if (!g) return null;
        const e = (settlements().find((x) => x.id === id)?.log ?? []).filter((x) => x.kind === 'PROJECT_PLACED').at(-1);
        if (!/^revision:/.test(e?.siteGroup ?? '')) { fail(lbl, `entry ${e?.siteGroup}`); return null; }
        if (part && !(await feedPart(spStart))) { fail(lbl, 'nothing drawn from the stockpile once fed in part'); return null; }
        return { spStart, tag: e.siteGroup, siteIds: e.siteIds, from: f };
      }
      // 'held' (run 2: Architect writes a growth's revision in a second or two, so a cancel never met it still placing): Architect's answer to the
      // realise is held (dev.region.holdRealise), so Steward's build still waits on a realised growth whose targets wait for items; fed in part
      let h = null, at = f;
      // (E2E-STUB-ORDER) released in a finally: a throw here would leave every later keyed realise on this client held; (batch-076 review P2-6)
      // the hold asked for inside it, so a lost reply is released too
      try {
        await dev.request('dev.region.holdRealise', { on: true });
        const rid0 = Math.max(0, ...((await view()).revisions ?? []).map((x) => x.rid));
        for (let i = 0; i < 450 && !h; i++) {
          await sleep(2000);
          // the build's decisions approved as they come (the bible, the massings, the placement), as buildThrough does
          if (/Style bible ready|massings? (?:are|is) ready|Approve to place/.test(logSince(at))) { at = logSize(); await cmd(`/steward approve ${id}`); }
          if (/The build stopped[^\n]*|Cancelled [^\n]*|still being built from the stockpile[^\n]*|is built(?: in part)?: \d+ building/.test(logSince(f))) break;
          h = ((await view()).revisions ?? []).filter((x) => x.rid > rid0 && /^(PLACING|PLACED)$/.test(x.state)).sort((a, b) => b.rid - a.rid)[0] ?? null;
          if (h && !Object.keys((await ledger())?.need ?? {}).length) h = null;
        }
      } finally {
        await dev.request('dev.region.holdRealise', { on: false }).catch(() => null);
      }
      if (!h || /is built(?: in part)?: \d+ building/.test(logSince(f))) { fail(lbl, `no realised growth left waiting on its answer (${h ? `revision ${h.rid} ${h.state}, but the build ended` : 'no revision'}); ${chatTail(f)}`); return null; }
      if (!(await feedPart(spStart))) { fail(lbl, 'nothing drawn from the stockpile once fed in part'); return { spStart, tag: `revision:${region}:${h.rid}`, siteIds: [], from: f, bad: true }; }
      return { spStart, tag: `revision:${region}:${h.rid}`, siteIds: [], from: f };
    };
    /** A step that failed with its growth still standing: taken up, so the next growth is not refused while the town waits for it (run 2). */
    const clearUp = async (tag) => {
      if (!tag || completion(tag)) return;
      await cmd(`/steward cancel ${id}`).catch(() => null);
      await sleep(5000);
      if (!completion(tag)) { await away(); await cmd(`/steward undo ${id}`).catch(() => null); }
      await until(() => completion(tag), 300);
      await sleep(5000);
    };
    /** (T4R-PIN fix round, P2) Where the game log stood at the last relaunch after a kill point: the window a restarted operation is judged in. */
    let relaunchAt = { ino: null, at: 0 };
    // (second round, P2) read from the relaunch's own cursor: a new latest.log read whole however long it grew
    const sinceRelaunch = () => readFrom(LOG, relaunchAt);
    /** Arms Architect's kill point, runs {@code act}, waits for the JVM to halt and starts the client again (the world as the halt left it). */
    const killed = async (point, act) => {
      feeding = false;
      nudge = null;
      const clientLog = path.join(OUT, 'client.log');
      const clientAt = fs.existsSync(clientLog) ? fs.statSync(clientLog).size : 0;
      await dev.request('dev.journal.killAt', { point });
      // the halt may cut the command's own answer short
      await act().catch(() => null);
      for (let i = 0; i < 300 && client.exitCode === null; i++) await sleep(1000);
      if (client.exitCode === null) {
        await dev.request('dev.journal.killAt', { point: null }).catch(() => null);
        return false;
      }
      // (GPT diff review) the halt was this kill point's, not any exit: its own log line, read before the next client writes its log
      const re = new RegExp(`kill point ${point.replace('+', '\\+')} reached`);
      const marker = re.test(logSince(0)) || (fs.existsSync(clientLog) && re.test(fs.readFileSync(clientLog, 'utf8').slice(clientAt)));
      dev = null;
      await sleep(4000);
      // (T4R-PIN fix round, P2) the relaunch's own log (latest.log starts again: readSince then reads it whole)
      relaunchAt = logCursor(LOG);
      launch();
      await connect();
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      return marker;
    };
    const completion = (tag) => (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.siteGroup === tag && (e.kind === 'PROJECT_REMOVED'
      || (e.kind === 'NOTE' && /^The addition was not placed/.test(e.text ?? ''))));
    const until = async (pred, secs) => { for (let i = 0; i < secs; i++) { const v = pred(); if (v) return v; await sleep(1000); } return null; };
    /**
     * (T4S-PRE) T4 change 1: on Architect's removal transactions (feature removal_finished) RVU1/RVU2 are past the decision. Waits as `until` for the
     * growth's completion, reading its revision's state each second; then the revision never read PLACED again (a point before the decision aborts),
     * and nothing after the restart said a stop or Architect's text. Without the feature: a note, not red.
     */
    // (T4R-PIN fix round, P2) `expect`: the Steward lines this operation must say after its relaunch (heldWords FAILs without them)
    const t4AfterDecision = async (lbl, tag, expect) => {
      const gate = t4Gate(await devModule({ op: 'env' }).catch(() => null));
      if (!gate.run) { ok(`${lbl} T4 alias`, `skipped: ${gate.why}`); return until(() => completion(tag), 600); }
      const rid = Number(/:(\d+)$/.exec(tag)?.[1]);
      const states = [];
      const read = async () => { const r = ((await view()).revisions ?? []).find((x) => x.rid === rid); if (r?.state && states.at(-1) !== r.state) states.push(r.state); };
      let done = null;
      for (let i = 0; i < 600 && !(done = completion(tag)); i++) { await read(); await sleep(1000); }
      await read();
      const dec = afterDecision(states);
      if (dec.ok) ok(`${lbl} T4 alias after the decision`, dec.why); else fail(`${lbl} T4 alias after the decision`, dec.why);
      const words = heldWords(sinceRelaunch(), expect, id);
      if (words.ok) ok(`${lbl} T4 words`, words.why); else fail(`${lbl} T4 words`, words.why);
      return done;
    };

    // (A2L 1) undo while waiting: the library growth's targets wait for items; /steward undo takes it up now (Architect's RU), what it drew back once
    {
      const lbl = `${label} undo while waiting`;
      const tag = op.siteGroup;
      // fed in part first, so it has drawn something and still waits (run 1: nothing had been drawn, so nothing to judge)
      const fed = await feedPart(sp0);
      const spW0 = await ledger();
      from = logSize();
      await away();
      const said = fed ? await cmd(`/steward undo ${id}`) : '';
      const done = fed ? await until(() => completion(tag), 300) : null;
      // (T4R-PIN fix round, batch-100's one FAIL) the completion is read from the settlements file, saved before the game log flushes the line said
      // in the same tick (the command's own answer to its source, logged as "<id>: Refunded: ..."): waited for (bounded, 30 s; none is a FAIL),
      // never read at once
      const words = done ? await waitLog(from, /(Refunded: [^\n]*|Nothing had been drawn[^\n]*)/, 30_000) : null;
      if (!fed) fail(lbl, 'nothing drawn from the stockpile once fed in part');
      else if (!Object.keys(spW0?.need ?? {}).length) fail(lbl, 'nothing was owed when it was undone (not waiting)');
      else if (!done) fail(lbl, `no completion in 5 min: ${String(said).slice(0, 120)}; ${chatTail(from)}`);
      else {
        await judge(lbl, tag, sp0, spW0, op.siteIds, from);
        if (words && !/survival_building|can be undone once/.test(logSince(from))) ok(`${lbl} said`, words[0].slice(0, 160));
        else fail(`${lbl} said`, `${words ? words[0] : 'no refund line'}; ${chatTail(from)}`);
      }
    }
    // (PV1) the plan growth judged undone while waiting above; A2L's other take-ups are supplied-growth's
    if (!fromPlan) {
    // (A2L 2) cancel once realised: a growth cancelled while its revision is still placing, fed in part
    {
      const lbl = `${label} cancel once realised`;
      const g = await grow(`${lbl} growth`, 'held');
      if (g?.bad) await clearUp(g.tag);
      else if (g) {
        const spB = await ledger();
        from = logSize();
        const said = await cmd(`/steward cancel ${id}`);
        const done = await until(() => completion(g.tag), 600);
        if (!done) fail(lbl, `no completion in 10 min: ${String(said).slice(0, 120)}; ${chatTail(from)}`);
        else if (/can't be stopped part way/.test(`${said}\n${logSince(from)}`)) fail(lbl, `refused: ${String(said).slice(0, 160)}`);
        else await judge(lbl, g.tag, g.spStart, spB, (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === g.tag)?.siteIds, from);
        await clearUp(g.tag);
        await sleep(10_000);
      }
    }
    // (A2L 3) a restart between the cancel and the refund: killed at RU's RVU1 (the undo's manifest saved, nothing drained or refunded), chunks saved
    // first; the restored cancel and Architect's resumed undo: one entry, one refund
    {
      const lbl = `${label} restart mid-cancel`;
      const g = await grow(`${lbl} growth`, 'held');
      if (g?.bad) await clearUp(g.tag);
      else if (g) {
        const spB = await ledger();
        const halted = await killed('RVU1+save', () => cmd(`/steward cancel ${id}`));
        // the restored cancel ends once its take-up is done: said as cancelled
        const done = halted && await t4AfterDecision(lbl, g.tag, [/Cancelled /]);
        if (!halted) fail(lbl, 'the kill point RVU1 was never reached');
        else if (!done) fail(lbl, `no completion 10 min after the restart; ${chatTail(0)}`);
        else await judge(lbl, g.tag, g.spStart, spB, (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === g.tag)?.siteIds, 0);
        await clearUp(g.tag);
      }
    }
    // (A2L 3) a restart mid-undo with no build: /steward undo of a waiting growth killed at RVU2 (its suffix drained), chunks saved first; Architect
    // resumes it at the world start and the growth sweep logs its removal once
    {
      const lbl = `${label} restart mid-undo`;
      const g = await grow(`${lbl} growth`, 'end', true);
      if (g) {
        const spB = await ledger();
        const halted = await killed('RVU2+save', () => cmd(`/steward undo ${id}`));
        // Architect resumes it; the growth sweep logs it and says it once (VillageSweep.finishedLine)
        const done = halted && await t4AfterDecision(lbl, g.tag, [/Undone: "[^"]*" finished by itself/]);
        if (!halted) fail(lbl, 'the kill point RVU2 was never reached');
        else if (!done) fail(lbl, `no completion 10 min after the restart; ${chatTail(0)}`);
        else {
          await judge(lbl, g.tag, g.spStart, spB, g.siteIds, 0);
          const reconciled = /was taken up by Architect after a restart: its removal logged/.test(logSince(0));
          if (reconciled) ok(`${lbl} reconcile`, 'the growth sweep logged the removal Architect finished after the restart');
          else fail(`${lbl} reconcile`, 'no reconcile line (logged by another path?)');
        }
        await clearUp(g.tag);
      }
    }
    // (T4R-PIN fix round, batch-100 P1) a revision undo Architect doesn't answer: a stage's removal paused (dev.removal.pause, kept across a
    // restart) leaves undoRevision's future pending, as 0.91.0 leaves it while a stage's undo is decided and held. Steward's answer bound (20 s here,
    // 10 min by default) takes it as under way: said once, its held note saved, the settlement no longer busy (a state probe). Then the crash point:
    // an unclean halt after the bound and before the late completion, the restart, the pause lifted: Architect finishes it, the growth sweep logs
    // one removal and says it once, and what came back = what it drew, once (judge)
    if (!fromPlan) {
      const lbl = `${label} undo held past the bound`;
      const g = await grow(`${lbl} growth`, 'end', true);
      const site = g?.siteIds?.[0];
      if (g && !site) { fail(lbl, 'the growth names no site to pause'); await clearUp(g.tag); }
      else if (g) {
        const spB = await ledger();
        const rid = Number(/:(\d+)$/.exec(g.tag)?.[1]);
        const heldNote = () => (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'NOTE' && e.siteGroup === `undo:${g.tag}` && /^Undo under way/.test(e.text ?? ''));
        const paused = await dev.request('dev.removal.pause', { site, after: 0 }).then(() => true).catch(() => false);
        const bound = await devModule({ op: 'undoBound', ms: 20_000 });
        from = logSize();
        await away();
        await cmd(`/steward undo ${id}`);
        // bounded: the bound is 20 s; 120 s without the line is a FAIL
        const said = await waitLog(from, /The town's change is being taken up: [^\n]*/, 120_000);
        const busy = await devModule({ op: 'undoBusy', id });
        const st = ((await view()).revisions ?? []).find((x) => x.rid === rid)?.state;
        // (T4R-PIN fix round) what Steward said (its [said <id>] lines and chat), never a diagnostic line
        const saidN = saidLines(logSince(from), id).filter((l) => /The town's change is being taken up/.test(l)).length;
        const atBound = paused && bound?.ms === 20_000 && said && busy && busy.undoing === false && busy.busy === false && st === 'UNDOING' && heldNote() && !completion(g.tag) && saidN === 1;
        if (atBound) ok(`${lbl} at the bound`, `${said[0].slice(0, 120)}; said once; held note saved; not busy; revision ${st}; nothing logged yet`);
        else fail(`${lbl} at the bound`, `paused ${paused}; bound ${JSON.stringify(bound)}; said ${said ? `${saidN}x` : 'nothing'}; busy ${JSON.stringify(busy)}; revision ${st}; note ${!!heldNote()}; logged ${!!completion(g.tag)}; ${chatTail(from)}`);
        // the crash point: an unclean halt after the bound, before Architect's late completion
        feeding = false;
        nudge = null;
        await dev.request('dev.stockpile.halt', { mode: 'now' }, { timeoutMs: 10_000 }).catch(() => null);
        for (let i = 0; i < 120 && client.exitCode === null; i++) await sleep(1000);
        if (client.exitCode === null) { fail(lbl, 'dev.stockpile.halt did not halt the client in 120 s'); await dev.request('dev.removal.pause', { site, off: true }).catch(() => null); }
        else {
          dev = null;
          await sleep(4000);
          relaunchAt = logCursor(LOG);
          launch();
          await connect();
          await cmd('/architect survival on');
          await cmd('/gamemode creative @p');
          const kept = !!heldNote() && !completion(g.tag);
          await dev.request('dev.removal.pause', { site, off: true }).catch(() => null);
          // bounded: 10 min for Architect to finish and the sweep (every 10 s) to log it
          const done = await until(() => completion(g.tag), 600);
          if (!kept) fail(`${lbl} restart`, `after the restart: held note ${!!heldNote()}, logged ${!!completion(g.tag)} (before the pause was lifted)`);
          if (!done) fail(lbl, `no completion 10 min after the pause was lifted; ${sinceRelaunch().split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
          else {
            await judge(lbl, g.tag, g.spStart, spB, g.siteIds, 0);
            const words = heldWords(sinceRelaunch(), [/Undone: "[^"]*" finished by itself/], id);
            const finishedN = saidLines(sinceRelaunch(), id).filter((l) => /finished by itself/.test(l)).length;
            if (words.ok && finishedN === 1) ok(`${lbl} words`, `${words.why}; said once`);
            else fail(`${lbl} words`, `${words.why}; "finished by itself" said ${finishedN}x`);
          }
        }
        await clearUp(g.tag);
      }
    }
    // a growth fed to the end: a restart while its targets wait (watched again, said built once), its bills = what the stockpile paid, then undone
    const g5 = await grow(`${label} built`, 'end');
    if (!g5) return;
    const spW = await ledger();
    const m5 = /^revision:(.+):(\d+)$/.exec(g5.tag);
    // (GE, A2) a restart while the growth's targets wait for items: the town is watched again from its revision: entry (seedBuilds), so the steward
    // still says once when it is built
    await restartClient();
    await cmd('/architect survival on');
    await cmd('/gamemode creative @p');
    // fed until the town is built again: the steward says so; the revision's targets' bills = what the stockpile paid
    from = 0;
    feeding = true;
    const built = await waitLog(from, builtRe, 900_000);
    feeding = false;
    const builtSaid = built ? (logSince(0).match(new RegExp(builtRe.source, 'g')) ?? []).length : 0;
    if (built && builtSaid === 1) ok(`${label} restart while building`, 'the client restarted while the growth waited for items; watched again, the steward said the town is built, once');
    else fail(`${label} restart while building`, `said ${builtSaid} time(s) in 15 min after the restart; ${chatTail(0)}`);
    const sp1 = await ledger();
    const paid = minusItems(sp1?.consumed, g5.spStart?.consumed);
    // the growth's bills: what its targets had drawn when it was put down plus what they still owed then (the town was fully built before it, so the
    // stockpile's outstanding bill was the growth's alone); its lots' own bills (dev.site.state) are reported beside
    const bills = plusItems(minusItems(spW?.consumed, g5.spStart?.consumed), spW?.outstanding);
    let lotBills = {};
    for (const sid of g5.siteIds ?? []) {
      const st = await dev.request('dev.site.state', { site: sid }).catch(() => null);
      if (st?.bom) lotBills = plusItems(lotBills, st.bom);
    }
    if (built && Object.keys(paid).length && sameItems(paid, bills)) ok(`${label} bills`, `built and said; its bills ${JSON.stringify(bills).slice(0, 140)} = what the stockpile paid (its lots' own ${JSON.stringify(lotBills).slice(0, 100)})`);
    else return fail(`${label} bills`, `built ${!!built}; paid ${JSON.stringify(paid).slice(0, 160)}; bills ${JSON.stringify(bills).slice(0, 160)}; lots ${JSON.stringify(lotBills).slice(0, 100)}`);
    // undone through Steward once built: the revision taken up, what it consumed back once
    {
      await away();
      const spB = await ledger();
      await cmd(`/steward undo ${id}`);
      const done = await until(() => completion(g5.tag), 600);
      if (!done) fail(`${label} refund once`, `not undone in 10 min; ${chatTail(0)}`);
      else await judge(`${label} refund once`, g5.tag, g5.spStart, spB, g5.siteIds);
      void m5;
    }
    }
    // the next undo is the town's, with the rest of its refund
    await away();
    const before = await ledger();
    await cmd(`/steward undo ${id}`);
    let gone = null;
    for (let i = 0; i < 300 && !gone; i++) {
      await sleep(2000);
      const e = settlements().find((x) => x.id === id)?.log.at(-1);
      if (e?.kind === 'PROJECT_REMOVED' && (e.siteIds ?? []).length === founding.siteIds.length && founding.siteIds.every((x) => e.siteIds.includes(x))) gone = e;
    }
    const after = await ledger();
    const offT = [];
    for (const [item, all] of Object.entries(before?.consumed ?? {})) {
      const used = all - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (used <= 0) continue;
      const got = (after?.returned?.[item] ?? 0) + (after?.refundOverflow?.[item] ?? 0) - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (got !== used) offT.push(`${item} ${got}/${used}`);
    }
    // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows
    if (overflowGrew(before, after)) offT.push(overflowGrew(before, after));
    if (gone && offT.length === 0) ok(`${label} town undo`, `${gone.text}; every unit still consumed came back`);
    else fail(`${label} town undo`, `${gone ? gone.text : 'not undone'}; refunds off: ${offT.slice(0, 8).join(', ')}`);
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (Architect 6d GR, the gr_beside flow on Steward's own district) A standing district region grows by a lot under Steward's keys and ext: realised as
 * a revision of the district (no new region), found again by its realise key; its land becomes v 2 with a grown part that takes no town land, and
 * {@code land.outside} grows, then shrinks back when the growth is undone.
 */
async function districtGrowth(id, d, region) {
  const label = 'district growth';
  const owner = `steward_mc:settlement/${id}`;
  const landOf = async () => {
    const v = await dev.request('dev.region.state', { region }).catch(() => null);
    return (v?.view ?? v ?? {}).ext?.['architect_mc:land'] ?? null;
  };
  const before = await landOf();
  const b = `e2egd${Date.now() % 100000}`;
  const ext = { 'steward_mc:district': d.id, 'steward_mc:build': b };
  const p = await dev.request('dev.rv.plan', { region, program: 'districts', params: { grow: { district: d.id, lots: [{ id: `${d.id}_${b}`, type: 'house', size: [9, 9] }] } },
    opKey: `steward.${b}.vplan`, ext }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  if (!p?.planId) return fail(label, `not planned: ${JSON.stringify(p).slice(0, 220)}`);
  const rid = p.revisionOf?.rid, position = p.revisionOf?.position ?? 1;
  const r = await dev.request('dev.region.realise', { planId: p.planId, opKey: `steward.${b}.vrealise`, ext }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const rev = rid ? await revisionUntil(region, rid, ['PLACED', 'PARTIAL', 'FAILED']) : null;
  const grown = await landOf();
  const byKey = await dev.request('dev.region.realiseByKey', { owner, opKey: `steward.${b}.vrealise` }).catch((e) => ({ refused: String(e) }));
  const part = (grown?.parts ?? []).find((x) => x.kind === 'grown' && x.revision === rid);
  const oc = (l) => l?.outside?.cells ?? -1;
  if (rev?.state === 'PLACED' && (r?.region ?? region) === region && byKey?.region?.id === region && grown?.v === 2 && part && part.insideCells === 0 && oc(grown) > oc(before)) {
    ok(label, `${region} rev ${rid} under steward.${b}.vplan/.vrealise (found again by its key); land v 2, part ${part.id} (insideCells 0), outside ${oc(before)} -> ${oc(grown)}`);
  } else return fail(label, `rev ${rev?.state}; realise ${JSON.stringify(r).slice(0, 80)}; by key ${JSON.stringify(byKey).slice(0, 80)}; land v ${grown?.v}, part ${JSON.stringify(part)?.slice(0, 80)}; outside ${oc(before)} -> ${oc(grown)}`);
  await dev.request('dev.rv.undo', { region, toPosition: position - 1, actor: 'steward' }, { timeoutMs: 900_000 }).catch(() => null);
  const undone = await revisionUntil(region, rid, ['UNDONE']);
  const shrunk = await landOf();
  if (undone?.state === 'UNDONE' && oc(shrunk) === oc(before) && !(shrunk?.parts ?? []).some((x) => x.kind === 'grown')) ok('district growth undone', `outside back to ${oc(shrunk)}, no grown part (v ${shrunk?.v})`);
  else fail('district growth undone', `rev ${undone?.state}; outside ${oc(shrunk)} (was ${oc(before)}); parts ${JSON.stringify(shrunk?.parts?.map((x) => x.kind))}`);
}

/** A revision of {@code region} (6d RV) waited on until its record reads one of {@code states} ({@code rid}: its number). */
async function revisionUntil(region, rid, states, ms = 300_000) {
  let rev = null;
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await dev.request('dev.region.state', { region }).catch(() => null);
    rev = ((v?.view ?? v ?? {}).revisions ?? []).find((x) => x.rid === rid) ?? null;
    if (rev && states.includes(rev.state)) return rev;
    await sleep(2000);
  }
  return rev;
}

/** A region's state, polled until it is one of {@code states}; past the bound it says timedOut (tools/lib/region-wait.mjs). */
async function regionUntil(region, states, ms = 300_000) {
  return regionUntilBy(() => dev.request('dev.region.state', { region }), states, ms);
}

/**
 * Architect D3 (Steward's RC; DISTRICTS.md): a district beside a flat-village town. The dry check fits with its join; the district realised beside it
 * (its lots pads), then removed alone, leaves the town's ground as it was (hash); realised again and the town undone first, the district stands with
 * its join dangling, then goes.
 */
async function besideFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 48000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Beside Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('beside', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  const built = await buildThrough(id, from, 'beside town');
  if (!built) return;
  const townOp = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const town = (townOp?.siteGroup ?? '').replace(/^region:/, '');
  if (!/^rg/.test(town)) return fail('beside', `the town is not a region: ${townOp?.siteGroup}`);
  const v = await besideAsk(id, town);
  if (v?.fits) ok('beside check', `fits beside ${town}: join ${v.join?.kind} (${v.join?.step}), ${v.join?.cells} cells (${v.join?.insideCells} in the town); ${v.ms} ms`);
  else return fail('beside check', JSON.stringify(v).slice(0, 300));
  const c = settlements().find((x) => x.id === id).claim;
  const townBox = [c.centerX - c.radius, 40, c.centerZ - c.radius, c.centerX + c.radius, 140, c.centerZ + c.radius];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `beside-${id}.snap.gz`);
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  await dev.call('dev.region.hash', { box: townBox, mode: 'snap', file: snap }, { timeoutMs: 600_000 });
  // district first: planned under Steward's keys, realised (lots left pads), removed alone: the town's ground as it was
  const key = `steward.e2e.${id}`;
  const plan = await besideAsk(id, town, { check: false, key });
  if (!plan?.planId) return fail('beside plan', JSON.stringify(plan).slice(0, 300));
  const r1 = await dev.request('dev.region.realise', { planId: plan.planId, opKey: `${key}.drealise` }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const district = r1?.region;
  const placed = district && await regionUntil(district, ['PLACED', 'PARTIAL', 'FAILED']);
  const pst = placed?.view?.state ?? placed?.state;
  if (pst === 'PLACED') ok('beside district', `${district} realised beside ${town} (plan ${plan.planId}, key ${key}.drealise)`);
  else return fail('beside district', `${JSON.stringify(r1).slice(0, 200)}; state ${pst}`);
  // off the town and the district: a player in a box holds a removal up
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  // (Architect D3's fix) a removal refused before it starts (not the owner) changes nothing: the district stays PLACED
  const refused = await dev.request('dev.region.remove', { region: district }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const still = await dev.request('dev.region.state', { region: district }).catch(() => null);
  const stillState = still?.view?.state ?? still?.state;
  if (refused?.removed === false && stillState === 'PLACED') ok('a refused removal changes nothing', `${(refused.blockers ?? [])[0] ?? ''}`.slice(0, 120) + ` (still ${stillState})`);
  else fail('a refused removal changes nothing', `${JSON.stringify(refused).slice(0, 160)}; state ${stillState}`);
  const rm1 = await dev.request('dev.region.remove', { region: district, force: true }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const gone1 = await regionUntil(district, ['REMOVED'], 120_000);
  if (!(rm1?.removed === true || (gone1?.view?.state ?? gone1?.state) === 'REMOVED')) return fail('beside, district removed first', `the district's removal: ${JSON.stringify(rm1).slice(0, 300)}; state ${gone1?.view?.state ?? gone1?.state}`);
  await clearAnimals();
  const diff1 = await dev.call('dev.region.hash', { box: townBox, mode: 'diff', file: snap }, { timeoutMs: 600_000 });
  const off1 = (diff1.list ?? []).filter((m) => !/^(growth|grazed)$/.test(String(m.class)));
  if (off1.length === 0) ok('beside, district removed first', `the town's ground as it was (${diff1.mismatches} mismatch(es), all grass grazed or spread)`);
  else fail('beside, district removed first', `${diff1.mismatches} cell(s) differ, e.g. ${off1.slice(0, 4).map((m) => `${m.pos} ${m.was} -> ${m.now} (${m.class})`).join('; ').slice(0, 300)}`);
  // town first: the district stands with its join dangling, then goes
  const plan2 = await besideAsk(id, town, { check: false, key: `${key}.2` });
  const r2 = plan2?.planId ? await dev.request('dev.region.realise', { planId: plan2.planId, opKey: `${key}.2.drealise` }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) })) : null;
  const d2 = r2?.region;
  if (!d2 || (await regionUntil(d2, ['PLACED', 'PARTIAL', 'FAILED']))?.view?.state !== 'PLACED') return fail('beside, town removed first', `no district: ${JSON.stringify(r2 ?? plan2).slice(0, 200)}`);
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ + c.radius + 40}`);
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 150 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(2000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const after = await dev.request('dev.region.state', { region: d2 }).catch(() => null);
  const ext = after?.view?.ext ?? after?.ext ?? {};
  const dangling = ext['architect_mc:beside']?.dangling === true || ext['architect_mc:land']?.standingRemoved != null;
  const dstate = after?.view?.state ?? after?.state;
  if (last?.kind === 'PROJECT_REMOVED' && dstate === 'PLACED' && dangling) ok('beside, town removed first', `the town undone; ${d2} stands, its join dangling`);
  else fail('beside, town removed first', `town ${last?.kind}; district ${dstate}; ext ${JSON.stringify(ext).slice(0, 200)}`);
  const rm2 = await dev.request('dev.region.remove', { region: d2, force: true }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const gone = await regionUntil(d2, ['REMOVED'], 120_000);
  if (rm2?.removed === true || (gone?.view?.state ?? gone?.state) === 'REMOVED') ok('beside, then the district', `${d2} removed after the town`);
  else fail('beside, then the district', `${d2}: ${JSON.stringify(rm2).slice(0, 300)}; state ${gone?.view?.state ?? gone?.state}`);
}

/**
 * Steward's districts on region districts (docs/DISTRICTS.md section 9): beside a flat-village town, an east district is reserved ($0, Architect's dry
 * check), undone and reserved again; its first building (a talk proposal accepted) builds its region beside the town (its street, its join and the
 * building), saved as a standing district with its region and land; undone, the region goes and the district is given up.
 */
async function districtRegionFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 52000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Quay Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('district reserved', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  if (!(await buildThrough(id, from, 'quay town'))) return;
  const town = ((settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '').replace(/^region:/, '');
  if (!/^rg/.test(town)) return fail('district reserved', `the town is not a region: ${town}`);
  const c = settlements().find((x) => x.id === id).claim;
  const reserve = async () => {
    await cmd(`/tp @p ${c.centerX + c.radius + 20} 100 ${c.centerZ}`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    const f = logSize();
    await cmd(`/steward district ${id} found E e2e quay`);
    const said = await waitLog(f, /(Reserved e2e quay\.[^\n]*|Could not reserve[^\n]*)/, 300_000);
    const d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'e2e quay') ?? null;
    return { said: said ? said[1] : 'no answer', d };
  };
  let r = await reserve();
  if (r.d?.kind === 'beside' && r.d?.state === 'reserved' && r.d?.parent === town && !(r.d?.roads ?? []).length) {
    ok('district reserved', `${r.d.id} beside ${town}, ${r.d.land?.runs?.length ?? 0} rows of land, no road: ${r.said.slice(0, 100)}`);
  } else return fail('district reserved', `${r.said}; ${JSON.stringify(r.d)?.slice(0, 200)}`);
  // the reservation is the newest operation: undone, it is given up ($0, nothing in the world)
  await cmd(`/steward undo ${id}`);
  let gone = null;
  for (let i = 0; i < 20 && !gone; i++) {
    await sleep(500);
    const st = settlements().find((x) => x.id === id);
    if (!st?.lands?.districts?.some((x) => x.id === r.d.id) && st?.log.at(-1)?.kind === 'DISTRICT_REMOVED') gone = st.log.at(-1);
  }
  if (gone) ok('reservation undone', `${gone.text} (${gone.district})`);
  else return fail('reservation undone', JSON.stringify(settlements().find((x) => x.id === id)?.lands?.districts)?.slice(0, 200));
  r = await reserve();
  if (r.d?.state !== 'reserved') return fail('district reserved again', `${r.said}; ${JSON.stringify(r.d)?.slice(0, 200)}`);
  const d = r.d;
  // its first building: asked for in talk, accepted from the inbox
  const ask = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer;
  ask.building = { ...ask.building, role: "harbourmaster's office", type: 'harbour_office', footprint: 'S', placement: undefined };
  ask.district = d.name;
  ask.reply = 'A harbourmaster\'s office on the quay: it is in the inbox.';
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
  await cmd(`/steward talk ${id} put a harbourmaster's office in ${d.name}`);
  let office = null;
  for (let i = 0; i < 60 && !office; i++) {
    await sleep(1000);
    office = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_') && p.district === d.id) ?? null;
  }
  if (!office) return fail('district region', 'no proposal in the district');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${office.key}`);
  const built = await buildThrough(id, from, 'district region');
  if (!built) return;
  const st = settlements().find((x) => x.id === id);
  const after = st?.lands?.districts?.find((x) => x.id === d.id);
  const op = st?.log?.filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = after?.region;
  const view = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
  const rv = view?.view ?? view ?? {};
  const outside = rv.ext?.['architect_mc:land']?.outside?.cells ?? 0;
  // Architect's land outside the town is merged into the reservation: the saved land holds more than the reserved square whenever the join (or the
  // district) left it, and at least the square
  const cells = (l) => (l?.runs ?? []).reduce((a, r) => a + (r.x1 - r.x0 + 1), 0);
  const square = (2 * d.claim.radius + 1) ** 2;
  // every column of Architect's outside land lies in a run of the saved land
  const holds = (land, z, a, b) => (land?.runs ?? []).some((r) => r.z === z && r.x0 <= a && r.x1 >= b);
  const merged = cells(after?.land) >= square && (rv.ext?.['architect_mc:land']?.outside?.runs ?? []).every(([x0, z, x1]) => holds(after?.land, z, Math.min(x0, x1), Math.max(x0, x1)));
  if (after?.state === 'standing' && region && op?.siteGroup === `region:${region}` && rv.beside === town && merged) {
    ok('district region', `${region} beside ${town}, standing; ${built.placed} placed; its land ${cells(after.land)} columns (the square ${square}, ${outside} outside the town from Architect)`);
  } else return fail('district region', `district ${JSON.stringify(after)?.slice(0, 200)}; op ${op?.siteGroup}; region beside ${rv.beside}, state ${rv.state}`);
  // (Architect 6d RV-c/RV-d, Steward's RC) a revision of the district region: its land.outside grows with what the revision writes outside the town,
  // and shrinks back when it is undone (the readers on the head's effective IR)
  if (await revisesRegions()) {
    const landOf = async () => {
      const v = await dev.request('dev.region.state', { region }).catch(() => null);
      return (v?.view ?? v ?? {}).ext?.['architect_mc:land'] ?? null;
    };
    const before = await landOf();
    const cx = d.claim.centerX + d.claim.radius - 4, cz = d.claim.centerZ + d.claim.radius - 4;
    const knoll = { id: 'knoll', call: { fn: 'columns', cols: [cx, cz, 0, 1, 0, cx - 1, cz, 0, 1, 0, cx, cz - 1, 0, 0, 0], from: { surface: 1 }, to: { surface: 1 }, materials: ['rock'], cond: 0 } };
    const kp = await dev.request('dev.rv.plan', { region, spec: { parts: [knoll] }, opKey: `steward.e2e.${id}.dknoll` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
    const krid = kp?.revisionOf?.rid;
    if (kp?.planId) await dev.request('dev.region.realise', { planId: kp.planId }, { timeoutMs: 600_000 }).catch(() => null);
    const krev = krid ? await revisionUntil(region, krid, ['PLACED', 'PARTIAL', 'FAILED']) : null;
    const grown = await landOf();
    await dev.request('dev.rv.undo', { region, toPosition: 0, actor: 'steward' }, { timeoutMs: 900_000 }).catch(() => null);
    const kundo = krid ? await revisionUntil(region, krid, ['UNDONE']) : null;
    const shrunk = await landOf();
    const oc = (l) => l?.outside?.cells ?? -1;
    if (krev?.state === 'PLACED' && kundo?.state === 'UNDONE' && oc(grown) > oc(before) && oc(shrunk) === oc(before)) {
      ok('district land follows a revision', `${region} rev ${krid}: land.outside ${oc(before)} -> ${oc(grown)} -> ${oc(shrunk)} (v ${grown?.v})`);
    } else fail('district land follows a revision', `plan ${JSON.stringify(kp).slice(0, 120)}; rev ${krev?.state}, undo ${kundo?.state}; outside ${oc(before)} -> ${oc(grown)} -> ${oc(shrunk)}`);
  }
  if (await growsRegions()) await districtGrowth(id, d, region);
  // undone: the region goes, and the district with it
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  await cmd(`/steward undo ${id}`);
  let given = null;
  for (let i = 0; i < 150 && !given; i++) {
    await sleep(2000);
    const s2 = settlements().find((x) => x.id === id);
    if (!s2?.lands?.districts?.some((x) => x.id === d.id)) given = s2;
  }
  // a removed region leaves the state reader: no state, or REMOVED (Steward gives the district up only once Architect says it is gone)
  const rgone = await regionUntil(region, ['REMOVED'], 60_000);
  const rstate = rgone?.view?.state ?? rgone?.state;
  if (given && (rstate === 'REMOVED' || rstate === undefined)) ok('district region undone', `${region} ${rstate === undefined ? 'gone from the state reader' : 'removed'}, ${d.name} given up`);
  else fail('district region undone', `district ${given ? 'gone' : 'kept'}; region ${rgone?.view?.state ?? rgone?.state}; last ${JSON.stringify(settlements().find((x) => x.id === id)?.log.at(-1))?.slice(0, 160)}`);
}

/**
 * A quarter (Noah's Q2; docs/DISTRICTS.md section 9): beside a flat-village town, an outpost offered in the inbox and accepted, founded and built at once
 * (its own region, apart from the town, its road the join, Architect's corridor), saved as a standing outpost owning what its region took; undone, it is
 * given up. (The e2e world is flat and dry: a shore quarter isn't checked here.)
 */
async function quarterFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 56000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Camp Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('quarter', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  if (!(await buildThrough(id, from, 'camp town'))) return;
  const c = settlements().find((x) => x.id === id).claim;
  await cmd(`/tp @p ${c.centerX + c.radius + 30} 100 ${c.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const offered = await cmd(`/steward district ${id} quarter E outpost`);
  let prop = null;
  for (let i = 0; i < 20 && !prop; i++) {
    await sleep(500);
    prop = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key === 'quarter_outpost_E') ?? null;
  }
  if (!prop || prop.quarter?.kind !== 'outpost') return fail('quarter offered', `${offered}; ${JSON.stringify(settlements().find((x) => x.id === id)?.proposals?.open)?.slice(0, 200)}`);
  ok('quarter offered', `${prop.title}: ${prop.building?.count} ${prop.building?.role}s`);
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${prop.key}`);
  const built = await buildThrough(id, from, 'outpost');
  if (!built) return;
  const st = settlements().find((x) => x.id === id);
  const d = st?.lands?.districts?.find((x) => x.kind === 'outpost');
  const view = d?.region ? await dev.request('dev.region.state', { region: d.region }).catch(() => null) : null;
  const rv = view?.view ?? view ?? {};
  // the corridor is keyed by its district ({district: {runs, cells, rect}})
  const corridor = Object.values(rv.ext?.['architect_mc:corridor'] ?? {}).reduce((a, x) => a + (x?.cells ?? 0), 0);
  const cells = (l) => (l?.runs ?? []).reduce((a, r) => a + (r.x1 - r.x0 + 1), 0);
  const outside = rv.ext?.['architect_mc:land']?.outside?.cells ?? -1;
  // the same columns, not only as many: every run of Architect's outside land is a saved run
  const outRuns = rv.ext?.['architect_mc:land']?.outside?.runs ?? [];
  const same = cells(d?.land) === outside && outRuns.every(([x0, z, x1]) => (d?.land?.runs ?? []).some((r) => r.z === z && r.x0 <= Math.min(x0, x1) && r.x1 >= Math.max(x0, x1)));
  if (d?.state === 'standing' && corridor > 0 && same && built.placed >= prop.building.count) {
    ok('outpost', `${d.region}: ${built.placed} placed apart from the town, its corridor ${corridor} cells; it owns exactly what its region took (${outside} columns)`);
  } else return fail('outpost', `district ${JSON.stringify(d)?.slice(0, 200)}; corridor ${corridor}; outside ${outside}, saved ${cells(d?.land)}`);
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  await cmd(`/steward undo ${id}`);
  let gone = false;
  for (let i = 0; i < 150 && !gone; i++) {
    await sleep(2000);
    gone = !settlements().find((x) => x.id === id)?.lands?.districts?.some((x) => x.id === d.id);
  }
  if (gone) ok('outpost undone', `${d.name} given up with its region`);
  else fail('outpost undone', JSON.stringify(settlements().find((x) => x.id === id)?.log.at(-1))?.slice(0, 160));
}

/**
 * (Architect 6d RV, Steward's RC) a revision of a town Steward built: refused with a raw block (nothing written), then a mound in a free corner planned
 * and realised as revision 1. The town reads placed again with the revision standing and its sites tagged; Steward still takes the region as its town
 * and isn't held busy; undoing the town with the revision standing takes the region away. Skipped on an Architect without revisions.
 */
async function revisionFlow() {
  if (!(await revisesRegions())) return;
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 60000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Revised Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('revision', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  if (!(await buildThrough(id, from, 'revised town'))) return;
  const town = ((settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '').replace(/^region:/, '');
  if (!/^rg/.test(town)) return fail('revision', `the town is not a region: ${town}`);
  const c = settlements().find((x) => x.id === id).claim;
  const ops = (settlements().find((x) => x.id === id)?.log ?? []).length;
  // a corner of the claim the village leaves free
  const x = c.centerX + c.radius - 8, z = c.centerZ + c.radius - 8;
  const mound = { id: 'mound', call: { fn: 'columns', cols: [x, z, 0, 1, 0, x + 1, z, 0, 2, 0, x + 2, z + 1, 0, 0, 0], from: { surface: 1 }, to: { surface: 1 }, materials: ['rock'], cond: 0 } };
  const raw = await dev.request('dev.rv.plan', { region: town, spec: { parts: [{ ...mound, call: { ...mound.call, materials: ['minecraft:oak_planks'] } }] } }, { timeoutMs: 900_000 })
    .catch((e) => ({ refused: String(e) }));
  if (/NOT_ALLOWED/.test(JSON.stringify(raw))) ok('revision refused', `a raw block: ${JSON.stringify(raw).slice(0, 120)}`);
  else fail('revision refused', JSON.stringify(raw).slice(0, 200));
  const plan = await dev.request('dev.rv.plan', { region: town, spec: { parts: [mound] }, opKey: `steward.e2e.${id}.rv1` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  // the revision's number is Architect's to give (a refused plan may have taken one): read from its answer
  const rid = plan?.revisionOf?.rid;
  if (!plan?.planId || !(rid > 0)) return fail('revision planned', JSON.stringify(plan).slice(0, 400));
  const r = await dev.request('dev.region.realise', { planId: plan.planId }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  let st = null;
  for (let i = 0; i < 90; i++) {
    await sleep(2000);
    st = await dev.request('dev.rv.state', { region: town }).catch(() => null);
    const rev = (st?.revisions ?? st?.list ?? []).find?.((v) => v.rid === rid);
    if (rev && /PLACED|PARTIAL|FAILED/.test(rev.state)) break;
  }
  const view = await dev.request('dev.region.state', { region: town }).catch(() => null);
  const rv = view?.view ?? view ?? {};
  const rev1 = (rv.revisions ?? []).find((v) => v.rid === rid);
  const tagged = (rev1?.sites ?? []).length;
  const after = settlements().find((x2) => x2.id === id);
  if (r?.region === town || r === town || rev1) {
    if (rev1?.state === 'PLACED' && rv.state === 'PLACED' && tagged > 0 && (after?.log ?? []).length === ops) {
      ok('revision realised', `${town} rev ${rid} ${rev1.state}, ${tagged} sites tagged; the town reads ${rv.state}; Steward's history unchanged (${ops} ops)`);
    } else fail('revision realised', `rev ${JSON.stringify(rev1)?.slice(0, 160)}; town ${rv.state}; ops ${(after?.log ?? []).length} vs ${ops}`);
  } else return fail('revision realised', JSON.stringify(r).slice(0, 200));
  // (RV-c) the revision undone alone: the town as it was before it, the region placed and not busy, its rid kept
  const und = await dev.request('dev.rv.undo', { region: town, toPosition: 0, actor: 'steward' }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  const back = await revisionUntil(town, rid, ['UNDONE'], 300_000);
  const tv = await dev.request('dev.region.state', { region: town }).catch(() => null);
  const t = tv?.view ?? tv ?? {};
  if (back?.state === 'UNDONE' && t.state === 'PLACED' && !t.busy && t.position === 0) ok('revision undone', `rev ${rid} ${back.state}; ${town} ${t.state} at position ${t.position}, not busy (${JSON.stringify(und).slice(0, 80)})`);
  else fail('revision undone', `rev ${JSON.stringify(back)?.slice(0, 120)}; town ${t.state} position ${t.position} busy ${t.busy}; ${JSON.stringify(und).slice(0, 120)}`);
  // a second revision, then the town undone with it standing: Steward's Regions.remove takes it all
  const plan2 = await dev.request('dev.rv.plan', { region: town, spec: { parts: [{ ...mound, id: 'mound2' }] }, opKey: `steward.e2e.${id}.rv2` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
  if (plan2?.planId) {
    await dev.request('dev.region.realise', { planId: plan2.planId }, { timeoutMs: 600_000 }).catch(() => null);
    await revisionUntil(town, plan2.revisionOf?.rid, ['PLACED', 'PARTIAL', 'FAILED']);
  }
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  await cmd(`/steward undo ${id}`);
  const gone = await regionUntil(town, ['REMOVED'], 300_000);
  const gs = gone?.view?.state ?? gone?.state;
  const last = settlements().find((x2) => x2.id === id)?.log.at(-1);
  if ((gs === 'REMOVED' || gs === undefined) && last?.kind === 'PROJECT_REMOVED') ok('town undone with a revision', `${town} ${gs ?? 'gone'}: ${last.text}`);
  else fail('town undone with a revision', `state ${gs}; last ${JSON.stringify(last)?.slice(0, 160)}`);
}

/**
 * Drives a build as {@link buildThrough} does (approving the bible, the massings and the placement; moving animals and the player off the lots), until
 * the log from {@code from} matches {@code until}: the match, or null when the build stopped or the time ran out.
 */
async function driveUntil(id, from, until, ms, onStep = null) {
  let at = from;
  for (const end = Date.now() + ms; Date.now() < end;) {
    // (an animal or the player in a lot: the run's herder moves them out)
    const all = logSince(from);
    const m = all.match(until);
    if (m) return m;
    if (/The build stopped[^\n]*|The build of [^\n]* stopped[^\n]*|Cancelled [^\n]*/.test(logSince(at)) && !/Cancelled/.test(String(until))) return null;
    const step = logSince(at).match(/Style bible ready|massings? (?:are|is) ready|Approve to place/);
    if (!step) { await sleep(1000); continue; }
    at = logSize();
    // (GE) onStep runs before the approve; 'hold' leaves the step unapproved (a cancel asked there)
    if (onStep && (await onStep(stepOf(step[0]))) === 'hold') continue;
    await cmd(`/steward approve ${id}`);
  }
  return null;
}

// ------------------------------------------------------------------ (GE) growth helpers

/** The client stopped and started again on the same world (the save as the game wrote it). */
async function restartClient({ cut = false } = {}) {
  await quit({ cut });
  launch();
  await connect();
}

/** A region's view (dev.region.state). */
async function regionView(region) {
  const v = await dev.request('dev.region.state', { region }).catch(() => null);
  return v?.view ?? v ?? {};
}

/** The last history entry of settlement {@code id} that matches, waited for up to {@code secs} seconds (null when none came). */
async function entryUntil(id, pred, secs = 300) {
  for (let i = 0; i < secs; i++) {
    const e = [...(settlements().find((x) => x.id === id)?.log ?? [])].reverse().find(pred);
    if (e) return e;
    await sleep(1000);
  }
  return null;
}

const removedCount = (id) => (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_REMOVED').length;
const chatTail = (from, n = 3) => logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-n).join(' | ');

/** A building asked in talk (the sim's scripted answer) and proposed: its new open proposal, or null. */
async function askBuilding(id, role, footprint = 'M') {
  const seen = new Set((settlements().find((x) => x.id === id)?.proposals?.open ?? []).map((q) => q.key));
  const answer = { reply: `A ${role}: I have drawn it up and put it in the inbox for you to approve.`, intent: 'building',
    building: { role, type: 'library', footprint, landmark: false, notes: 'A plain hall with tall windows and a reading table.', placement: 'central' } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(answer)}`);
  await cmd(`/steward talk ${id} we need a ${role}`);
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const q = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).find((x) => x.key.startsWith('asked_') && !seen.has(x.key));
    if (q) return q;
  }
  return null;
}

/** Undoes the newest standing entry (head first) and waits for its PROJECT_REMOVED: that entry, or null. */
async function undoOnce(id, claim) {
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  const n0 = removedCount(id);
  const said = await cmd(`/steward undo ${id}`);
  for (let i = 0; i < 300; i++) {
    if (removedCount(id) > n0) return settlements().find((x) => x.id === id).log.filter((e) => e.kind === 'PROJECT_REMOVED').at(-1);
    await sleep(1000);
  }
  console.log(`(undo of ${id} not logged in 300 s: ${said})`);
  return null;
}

/**
 * (GE, Growth A) Another change of the town accepted while a growth's lots were designed: a dev revision of the town realised at the massings moves its
 * head, so the growth's realise is refused parent_moved and Steward plans it once more with the same lots (vgrow3) and realises it above the dev one.
 * Then undone head first (the growth through Steward), and the dev revision with a dev call.
 */
async function growthReplan(id, region, claim) {
  const label = 'growth replan';
  const p = await askBuilding(id, 'reading room');
  if (!p) return fail(label, 'no proposal');
  await clearAnimals();
  let dev0 = null, devErr = null;
  const from = logSize();
  await cmd(`/steward proposals ${id} accept ${p.key}`);
  const inject = async (step) => {
    if (step !== 'massings are ready' || dev0 || devErr) return;
    const v = await regionView(region);
    const b = `e2epm${Date.now() % 100000}`;
    const pl = await dev.request('dev.rv.plan', { region, program: v.program ?? 'plan_v0', params: { grow: { lots: [{ id: `${b}_h1`, type: 'house', size: [9, 11] }], prefer: 'frontage' } },
      opKey: `e2e.${b}.plan` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
    if (!pl?.planId) { devErr = `the dev revision not planned: ${JSON.stringify(pl).slice(0, 200)}`; return; }
    const r = await dev.request('dev.region.realise', { planId: pl.planId, opKey: `e2e.${b}.realise` }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
    if (r?.refused) { devErr = `the dev revision not realised: ${r.refused}`; return; }
    dev0 = ((await regionView(region)).revisions ?? []).filter((x) => x.state !== 'UNDONE').sort((a, c) => c.rid - a.rid)[0] ?? null;
  };
  const placed = await driveUntil(id, from, /is built(?: in part)?: (\d+) buildings? placed/, 900_000, inject);
  const all = logSince(from);
  const said = /The town changed while the designs were made/.test(all);
  const vgrow3 = /growth \S+ of \S+: plan \S+ under vgrow3/.test(all);
  const op = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const m = /^revision:(.+):(\d+)$/.exec(op?.siteGroup ?? '');
  const rev = ((await regionView(region)).revisions ?? []).find((r) => String(r.rid) === m?.[2]);
  const mine = !!placed && m?.[1] === region && dev0 != null && Number(m[2]) > Number(dev0.rid);
  if (said && vgrow3 && mine && rev && /^(PLACED|PARTIAL)$/.test(rev.state)) ok(label, `parent_moved by dev revision ${dev0.rid}: re-planned under vgrow3 and logged as revision ${m[2]} (${rev.state})`);
  else fail(label, `${devErr ?? ''} said ${said}; vgrow3 ${vgrow3}; placed ${!!placed}; entry ${op?.siteGroup}; dev rid ${dev0?.rid}; revision ${JSON.stringify(rev)?.slice(0, 160)}; ${chatTail(from)}`);
  // undone head first: the growth (Steward, when it was logged), then the dev revision under it
  const gone = mine ? await undoOnce(id, claim) : null;
  if (!dev0) return;
  const u = await dev.request('dev.rv.undo', { region, toPosition: dev0.position - 1, actor: 'steward' }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
  const after = await regionView(region);
  const r1 = (after.revisions ?? []).find((r) => String(r.rid) === m?.[2]), r0 = (after.revisions ?? []).find((r) => r.rid === dev0.rid);
  if (mine && gone && r1?.state === 'UNDONE' && r0?.state === 'UNDONE' && !u?.refused) ok(`${label} undo`, `${gone.text}; revisions ${m[2]} and ${dev0.rid} UNDONE, the town at ${after.position}`);
  else fail(`${label} undo`, `undo ${gone ? gone.text : 'not logged'}; revision ${m?.[2]} ${r1?.state}, dev ${dev0.rid} ${r0?.state}; dev undo ${JSON.stringify(u).slice(0, 120)}`);
}

/** The settlement file rewritten with {@code edit(settlement)} while the client is stopped. */
function editSettlement(id, edit) {
  const f = path.join(WORLD, 'steward-settlements.json');
  const all = JSON.parse(fs.readFileSync(f, 'utf8'));
  edit(all.settlements.find((x) => x.id === id));
  fs.writeFileSync(f, JSON.stringify(all));
}

/**
 * A growth asked and approved through to its realise and logged; {@code atPlace} runs when it waits for the last approve (before its realise). Returns
 * { tag, rid, entry } or null (failed under {@code label}).
 */
async function growThrough(id, region, role, label, atPlace = null) {
  const p = await askBuilding(id, role);
  if (!p) { fail(label, 'no proposal'); return null; }
  await clearAnimals();
  const from = logSize();
  await cmd(`/steward proposals ${id} accept ${p.key}`);
  const placed = await driveUntil(id, from, /is built(?: in part)?: (\d+) buildings? placed/, 900_000, async (step) => { if (step === 'Approve to place' && atPlace) await atPlace(); });
  const entry = placed ? await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? ''), 30) : null;
  if (!entry) { fail(label, `the growth not placed and logged: ${chatTail(from)}`); return null; }
  return { tag: entry.siteGroup, rid: Number(entry.siteGroup.split(':').at(-1)), entry };
}

/**
 * (GE, Growth A) A restart mid-realise, made deterministic from the save: the build as it was saved while it waited for its last approve (before its
 * realise) is put back after the growth was realised and logged, and the entry taken out, as a crash between the realise and the saved answer leaves
 * it. After the restart the build approves again, finds its realise by its keys (no second revision) and logs it once; undo takes it up.
 */
async function growthRestartRealise(id, region, claim) {
  const label = 'growth restart mid-realise';
  const bf = path.join(WORLD, 'steward-builds.json');
  let saved = null;
  const g = await growThrough(id, region, 'chapel', label, async () => {
    await sleep(2000);
    const b = JSON.parse(fs.readFileSync(bf, 'utf8'));
    if (b.builds.some((x) => x.settlementId === id)) saved = b;
  });
  if (!g) return;
  if (!saved) return fail(label, 'the build was not saved while it waited for its last approve');
  const revs0 = ((await regionView(region)).revisions ?? []).length;
  await quit();
  fs.writeFileSync(bf, JSON.stringify(saved));
  editSettlement(id, (st) => { st.log = st.log.filter((e) => e.siteGroup !== g.tag); });
  launch();
  await connect();
  const resumed = await waitLog(0, new RegExp(`resume ${id}: [^\\n]*`), 60_000);
  // it resumes waiting for the approve it had not had ("awaiting placement approval"): approved again, which asks for the realise under its keys
  if (resumed) await cmd(`/steward approve ${id}`);
  const placed = resumed ? await driveUntil(id, 0, /is built(?: in part)?: (\d+) buildings? placed/, 600_000) : null;
  const logged = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === g.tag, 30);
  const once = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.siteGroup === g.tag && e.kind === 'PROJECT_PLACED').length === 1;
  const revs1 = ((await regionView(region)).revisions ?? []).length;
  if (resumed && placed && logged && once && revs1 === revs0) ok(label, `${resumed[0].slice(0, 120)}; its realise found by its keys, ${g.tag} logged once, no second revision`);
  else fail(label, `resumed ${resumed ? resumed[0].slice(0, 100) : 'no'}; placed ${!!placed}; logged ${!!logged} (once ${once}); revisions ${revs0} -> ${revs1}; ${chatTail(0)}`);
  const gone = await undoOnce(id, claim);
  const r1 = ((await regionView(region)).revisions ?? []).find((r) => r.rid === g.rid);
  if (gone && r1?.state === 'UNDONE') ok(`${label} undo`, gone.text);
  else fail(`${label} undo`, `undo ${gone ? gone.text : 'not logged'}; revision ${r1?.state}`);
}

/**
 * (GE, A2's growth sweep, in a creative town) A growth realised for a build the world no longer holds, made from the save: once the growth is logged,
 * the client is stopped and its entry taken out (the build has ended). After the restart the sweep finds the revision by its sites' tags (a build id
 * no live build holds), logs it under revision:<region>:<rid> and takes it up (the revision UNDONE).
 */
async function growthOrphan(id, region, claim) {
  const label = 'growth orphan';
  const g = await growThrough(id, region, 'archive', label);
  if (!g) return;
  await quit();
  editSettlement(id, (st) => { st.log = st.log.filter((e) => e.siteGroup !== g.tag); });
  const bf = path.join(WORLD, 'steward-builds.json');
  const held = JSON.parse(fs.readFileSync(bf, 'utf8')).builds.filter((b) => b.settlementId === id).length;
  launch();
  await connect();
  const swept = await waitLog(0, new RegExp(`growth ${g.tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} of ${id} is held by no build and no history entry`), 120_000);
  const entry = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === g.tag, 120);
  let rv = null;
  for (let i = 0; i < 300; i++) {
    rv = ((await regionView(region)).revisions ?? []).find((r) => r.rid === g.rid);
    if (rv?.state === 'UNDONE') break;
    await sleep(1000);
  }
  const removed = await entryUntil(id, (e) => e.kind === 'PROJECT_REMOVED' && (entry?.siteIds ?? []).length > 0 && entry.siteIds.every((x) => (e.siteIds ?? []).includes(x)), 60);
  if (held === 0 && swept && entry && rv?.state === 'UNDONE' && removed) ok(label, `${g.tag}'s entry gone across a restart, no build holding it: the sweep logged it (${entry.siteIds.length} sites) and took it up (UNDONE): ${removed.text}`);
  else fail(label, `builds holding it ${held}; swept ${!!swept}; entry ${!!entry}; revision ${rv?.state}; removed ${!!removed}; ${chatTail(0)}`);
}

/**
 * (Architect K3, Steward's RC) castle_city's curtain wall, its corner towers and gatehouse on its line, designed to their boxes and bound. The wall lots'
 * briefs carry the sim's `sim:outerdoor`, so a wall lot's first design has a door in an outer face: the bind refuses it ("lot <id> on wall <wall>: ..."), the
 * steward redesigns it as its next version and binds again, until the town stands. A restart while the first repair is designed: picked up by its key. A
 * revision of the walled town (Architect's re-check loop over wall lots), undone; the town undone. A second town cancelled while its repair is designed:
 * cancelled once the repair stopped. Skipped on an Architect without wall lots.
 */
/**
 * (Architect GM-a) A walled town whose gatehouse has a portcullis (Steward's own lenient params.mechanism): the gate's five brief lines reach the
 * gatehouse's design word for word (the sim roofs at row 10 only when the roof-cap line is in its notes), so the bind finds the sensor's rung rather
 * than the levers-only deviation; undone, the gatehouse, the mechanism and the town leave the ground as it was.
 */
/**
 * (Architect GM-b) The K1 swing gate as Architect's gmb_k1_swing has it: a hamlet in a wall 3 thick, a player-only road through its gate with
 * mech swing (the iron door pair, a button outside, a plate and lever inside). Two of castle_city's towers stand in for its huts (the sim designs
 * towers, not houses, and none on a lot 7 deep: 13x13).
 */
function swingAnswer() {
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'castle_city.json'), 'utf8')).answer;
  const towers = answer.plan.zones[0].program.lots.filter((l) => /^tower_[12]$/.test(l.id)).map((l) => ({ ...l, size: [13, 13] }));
  answer.plan.zones = [{ id: 'hamlet', kind: 'standard', required: true, program: { lots: towers }, where: { near: { anchor: 'claim_center', within: 16 } } }];
  answer.plan.connectors = [
    { id: 'curtain', kind: 'wall', required: true, where: { around: { feature: { part: 'hamlet' } } }, height: 6, thickness: 3 },
    { id: 'in', kind: 'road', required: true, from: { anchor: 'claim_e' }, to: { part: 'hamlet' }, width: 3, movers: ['player'] },
    { id: 'east_gate', kind: 'gate', crossing: 'in', mech: 'swing' },
  ];
  answer.summary = 'A hamlet behind a wall with an iron gate';
  return answer;
}

/**
 * (Architect WS) The same hamlet with no gate part: its wall opts every gate in (`gateMech: "swing"`), so the road's crossing and the gates.min
 * the wall cuts on its own are all swings, each its own gateMechanisms entry (`curtain_g<n>`), bill and refund (CONTRACT §19).
 */
function wallSwingAnswer() {
  const answer = swingAnswer();
  answer.plan.connectors = answer.plan.connectors.filter((c) => c.kind !== 'gate');
  Object.assign(answer.plan.connectors.find((c) => c.id === 'curtain'), { gates: { min: 2 }, gateMech: 'swing' });
  answer.summary = 'A hamlet behind a wall whose every gate is iron';
  return answer;
}

/**
 * (Architect GM-c) A drawbridge as Steward's plan writer writes it (`kind: "drawbridge"`, params {mechanism: redstone, movable: true}): the hamlet's
 * two towers ringed by a moat 5 wide and 3 deep, and the drawbridge from the claim's east edge over it to the hamlet, a level deck of iron trapdoors
 * 2 wide, lowered at rest, a lever on each bank. No wall: a route on through a wall's auto gate leaks M2:wall and M6 on main (Architect's GM-c
 * fixture records it, with a plain beam bridge too), not the drawbridge's.
 */
function drawbridgeAnswer() {
  const answer = swingAnswer();
  answer.plan.connectors = [
    { id: 'moat', kind: 'channel', required: true, label: 'moat', where: { around: { feature: { part: 'hamlet' }, ring: [6, 16] } }, width: 5, depth: 3 },
    { id: 'drawbridge', kind: 'drawbridge', required: true, label: 'drawbridge', from: { anchor: 'claim_e' }, to: { part: 'hamlet' }, approach: 32,
      params: { mechanism: 'redstone', movable: true } },
  ];
  answer.summary = 'A hamlet behind a moat with a drawbridge';
  return answer;
}

async function gateMechFlow(form = 'lenient') {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 33000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  const c = settlements().find((x) => x.id === id).claim;
  const box = [c.centerX - c.radius - 40, 40, c.centerZ - c.radius - 40, c.centerX + c.radius + 40, 140, c.centerZ + c.radius + 40];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `gm-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = { lots: 'Portcullis Wall', swing: 'Swing Gate', drawbridge: 'Drawbridge Hamlet' }[form] ?? 'Portcullis Keep';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  // castle_city's towers and gatehouse only (the sim designs no lot 7 deep), the curtain wall's gate with a portcullis
  const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'castle_city.json'), 'utf8')).answer;
  for (const z of answer.plan.zones) if (z.program?.lots) z.program.lots = z.program.lots.filter((l) => l.type === 'tower' || l.type === 'gatehouse');
  // (no mechanism in the fixture: Steward adds the portcullis to every gatehouse a wall names, PlanWriterJob.withGateMechanisms)
  // the wall as the plan writer now writes it (K3 lots: the gatehouse at its gate, the towers at its corners), so Steward's mech is explicit
  if (form === 'lots') {
    const wall = answer.plan.connectors.find((k) => k.id === 'curtain_wall');
    const { gate_lot, corner_lots, ...rest } = wall.params;
    wall.params = rest;
    wall.lots = [{ lot: gate_lot, at: 'gate' }, ...corner_lots.map((lot) => ({ lot, at: 'corner' }))];
  }
  await cmd(`/steward dev sim_answer plan ${JSON.stringify(form === 'swing' ? swingAnswer() : form === 'drawbridge' ? drawbridgeAnswer() : answer)}`);
  let from = logSize();
  const words = { swing: 'a hamlet behind a thick wall with an iron gate', drawbridge: 'a hamlet behind a moat with a drawbridge' }[form];
  await cmd(`/steward describe ${id} ${words ?? 'a castle with a portcullis in its gatehouse'}`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('gate mechanism', `${id}: no card`);
  if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('gate mechanism', `${id}: no plan composed`);
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 6 80`);
  const built = await driveUntil(id, from, /is built(?: in part)?: (\d+) buildings? placed/, 1_200_000);
  const st = settlements().find((x) => x.id === id);
  const region = (st?.log?.filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '').replace(/^region:/, '');
  const view = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
  const gm = (view?.view?.ext ?? view?.record?.ext ?? {})['architect_mc:gateMechanism'] ?? null;
  if (!built || !region) return fail('gate mechanism', `built ${!!built}; region ${region || 'none'}; last ${JSON.stringify(st?.log?.at(-1))?.slice(0, 160)}`);
  // (Steward needs Architect >= 0.51.0, which has GM: no report means no mechanism was asked for)
  if (!gm) fail(`gate mechanism (${form})`, `${region}: no gateMechanism on the region (Steward asked for no mechanism?)${form === 'drawbridge' ? `; said: ${(logSince(from).match(/[^\n]*drawbridge[^\n]*/gi) ?? []).slice(-3).join(' | ').slice(0, 300)}` : ''}`);
  else if (form === 'drawbridge') {
    // (GM-c) the circuit is the IR's gateMechanisms entry {kind: drawbridge} under the connector's id, written as mech:drawbridge; the trapdoors on the region
    const g = gm.drawbridge;
    if (g?.kind === 'drawbridge' && g.cells) ok('gate mechanism (drawbridge)', `${region} drawbridge: the trapdoor deck's circuit (${Array.isArray(g.cells) ? g.cells.length : g.cells} cells)`);
    else fail('gate mechanism (drawbridge)', `drawbridge ${JSON.stringify(g ?? gm).slice(0, 200)}`);
    await drawbridgeLevers(c);
  } else if (form === 'swing') {
    // the swing has no rung: its report is {kind, wall, cells, bom}, and a fallback to the wooden door would leave no report at all
    const g = gm.east_gate;
    if (g?.kind === 'swing' && g.wall === 'curtain' && g.cells) ok('gate mechanism (swing)', `${region} east_gate: the iron swing gate in curtain (${Array.isArray(g.cells) ? g.cells.length : g.cells} cells)`);
    else fail('gate mechanism (swing)', `east_gate ${JSON.stringify(g ?? gm).slice(0, 200)}`);
  } else {
    const g = gm.gatehouse_1;
    if (g && g.roof != null && g.sensor && !g.deviation) ok(`gate mechanism (${form})`, `${region} gatehouse_1 ${g.kind ?? 'portcullis'}: the sensor at roof row ${g.roof} (the brief lines reached its design)`);
    else fail(`gate mechanism (${form})`, `gatehouse_1 ${JSON.stringify(g ?? gm).slice(0, 200)}`);
  }
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  await cmd(`/steward undo ${id}`);
  const gone = await regionUntil(region, ['REMOVED'], 600_000);
  const gs = gone?.view?.state ?? gone?.state;
  await clearAnimals();
  const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const left = (d.list ?? []).filter((m) => !/^(growth|grazed)$/.test(String(m.class)));
  if ((gs === 'REMOVED' || gs === undefined) && left.length === 0) ok(`gate mechanism undone (${form})`, `${region} ${gs ?? 'gone'}; the ground as it was`);
  else fail(`gate mechanism undone (${form})`, `state ${gs}; ${left.length} cell(s) differ: ${JSON.stringify(left.slice(0, 4)).slice(0, 200)}`);
}

/** The block states of a box, {"x,y,z": state} without air (one ARWD dump). */
async function blocksIn(b) {
  const f = path.join(ROOT, 'artifacts', 'e2e', 'blocks.arwd.gz');
  await dev.call('dev.region.dump', { box: b, file: f }, { timeoutMs: 300_000 });
  const d = await decodeArwd(fs.readFileSync(f));
  const o = {};
  for (let y = b[1]; y <= b[4]; y++) for (let z = b[2]; z <= b[5]; z++) for (let x = b[0]; x <= b[3]; x++) {
    const st = d.palette[d.cells[d.at(x, y, z)]];
    if (st !== 'minecraft:air') o[`${x},${y},${z}`] = st;
  }
  return o;
}

/**
 * (Architect LV, v0.56.0) The drawbridge's two-way levers by real use: each lever flips the deck whatever the other is set to (near XOR far). At rest both
 * levers are off and the deck is lowered (no trapdoor open). 16 uses mixing both levers in every order, then each alone; after each, the deck is raised
 * (every trapdoor open, all together) exactly when one lever is on, else lowered. Ends with both off.
 */
async function drawbridgeLevers(c) {
  const all = await blocksIn([c.centerX - c.radius - 8, 58, c.centerZ - c.radius - 8, c.centerX + c.radius + 8, 72, c.centerZ + c.radius + 8]);
  const at = (k) => k.split(',').map(Number);
  const deck = Object.keys(all).filter((k) => /^minecraft:iron_trapdoor\b/.test(all[k])).map(at);
  const levers = Object.keys(all).filter((k) => /^minecraft:lever\b/.test(all[k])).map(at);
  if (levers.length !== 2 || !deck.length) return fail('drawbridge levers', `${levers.length} lever(s), ${deck.length} trapdoor(s) on the claim`);
  const xs = [...deck, ...levers];
  const tight = [Math.min(...xs.map((q) => q[0])), Math.min(...xs.map((q) => q[1])), Math.min(...xs.map((q) => q[2])), Math.max(...xs.map((q) => q[0])), Math.max(...xs.map((q) => q[1])), Math.max(...xs.map((q) => q[2]))];
  const read = async () => {
    const o = await blocksIn(tight);
    const open = deck.filter((q) => /open=true/.test(o[q.join(',')] ?? '')).length;
    return { open, on: levers.map((q) => /powered=true/.test(o[q.join(',')] ?? '')) };
  };
  const rest = await read();
  if (rest.open !== 0 || rest.on.some(Boolean)) fail('drawbridge levers at rest', `${rest.open} of ${deck.length} trapdoors open; levers ${rest.on}`);
  else ok('drawbridge levers at rest', `both levers off (${levers.map((q) => q.join(' ')).join('; ')}), the deck lowered (0 of ${deck.length} open)`);
  // A and B: the two levers; both in every order (A B A B, B A B A), then A alone 4 times and B alone 4 times
  const seq = [0, 1, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  const on = [false, false];
  const cyc = [];
  let bad = 0;
  for (const i of seq) {
    await dev.call('dev.pt.uses', { ops: [{ item: 'minecraft:stick', at: levers[i], on: levers[i], face: 'up' }] }, { timeoutMs: 30_000 });
    on[i] = !on[i];
    await sleep(2000);
    const r = await read();
    const want = on[0] !== on[1] ? deck.length : 0;
    cyc.push(`${'AB'[i]}:${r.on.map(Number).join('')}/${r.open}`);
    if (r.open !== want || r.on[0] !== on[0] || r.on[1] !== on[1]) bad++;
  }
  if (bad === 0) ok('drawbridge levers', `${seq.length} uses, both levers in every order and each alone: raised (${deck.length} open) exactly when one lever is on, else lowered (${cyc.join(' ')})`);
  else fail('drawbridge levers', `${bad} of ${seq.length} uses wrong (lever:states/open): ${cyc.join(' ')}`);
}

/**
 * (Architect GM-a2) A gate mechanism in survival: castle_city's towers and gatehouse built from the stockpile, its curtain wall's portcullis added by
 * Steward itself (PlanWriterJob.withGateMechanisms, not the fixture). The mechanism's bill is part of the stockpile's need; its redstone parts (comparator,
 * observers, daylight detector) are held back until the steward names them, then fed; the town is said built only with the gate in, the exact bill on the region; undone,
 * every consumed unit comes back.
 */
async function survivalMechFlow(form = 'lots') {
  const wall = form === 'wall';
  const swing = form === 'swing' || wall;
  // (Architect GM-c) the drawbridge: its circuit billed and held as one bill (the trapdoors are the path part's)
  const draw = form === 'drawbridge';
  const name = wall ? 'Wall Swing Supply' : swing ? 'Swing Supply' : draw ? 'Drawbridge Supply' : 'Gate Supply';
  const gate = swing ? 'east_gate' : draw ? 'drawbridge' : 'gatehouse_1';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 45000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = wall ? wallSwingAnswer() : swing ? swingAnswer() : draw ? drawbridgeAnswer() : JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'castle_city.json'), 'utf8')).answer;
    if (!swing && !draw) for (const z of answer.plan.zones) if (z.program?.lots) z.program.lots = z.program.lots.filter((l) => l.type === 'tower' || l.type === 'gatehouse');
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} ${swing ? 'a hamlet behind an iron gate, built from what we gather' : draw ? 'a hamlet behind a moat with a drawbridge, built from what we gather' : 'a castle built from what we gather'}`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('survival mechanism', 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail('survival mechanism', 'no plan composed');
    const diff = settlements().find((x) => x.id === id)?.difficulty;
    if (diff !== 'SUPPLIED') return fail('survival mechanism', `difficulty ${diff} in a survival world`);
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + claim.radius + 12}`);
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    const units = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    // what only the gate takes, held back until the steward names it: the portcullis's redstone parts (billed crafted: GM-a2's bill), the swing's iron doors
    const RARE = swing ? /iron_door/ : draw ? /:repeater$|:redstone$|:comparator$/ : /comparator|observer|daylight_detector|sticky_piston/;
    // (Architect WE) the mechanism's bill wait said as its stage sentence in chat ("Curtain g1's swing gate waits for 2 × iron door in the stockpile")
    const named = () => logSince(from).match(new RegExp(`\\[CHAT\\] [^\\n]*?waits for [^\\n]*(?:${swing ? 'iron door' : draw ? 'redstone' : 'comparator|observer|daylight detector|sticky piston'})[^\\n]*`, 'i'));
    from = logSize();
    await cmd(`/steward start ${id} 6 80`);
    // the feeder: all the need but the rare items, until the steward names them (or 3 min of nothing else owed), then everything
    // (E2E-NAMED) the fallback's clock is the build's progress (tools/lib/rare-feed.mjs): the mechanism asks only once its host stands
    let stop = false, rareSeen = null, rareFed = false;
    const rareClock = {}, t0 = Date.now();
    // what the feeder saw and did, for a failure's message
    const fed = { polls: 0, noLedger: 0, owed: 0, accepted: 0, refused: 0, lastNeed: null, crates: 0 };
    // the town's ground and wall alone owe ~10,000 items, more than the 2 crates hold while the gate's sites wait: a full stockpile gets
    // another crate beside its first (the player stands there for /steward stockpile add, then goes back to watch)
    const addCrate = async () => {
      const at = logSince(from).match(/stockpile is the \d+ crates? at (-?\d+), (-?\d+), (-?\d+)/);
      if (!at || fed.crates >= 6) return;
      const [x, y, z] = at.slice(1).map(Number);
      fed.crates++;
      await cmd(`/tp @p ${x + 2 * fed.crates + 0.5} ${y} ${z + 0.5}`);
      fed.lastCrate = (await cmd(`/steward stockpile ${id} add`)).slice(0, 120);
      await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + claim.radius + 12}`);
    };
    const feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        const sp = await ledger().catch(() => null);
        fed.polls++;
        if (!sp) fed.noLedger++;
        const need = sp?.need ?? {};
        if (!Object.keys(need).length) continue;
        fed.owed++;
        fed.lastNeed = units(need);
        const rare = Object.fromEntries(Object.entries(need).filter(([k]) => RARE.test(k)));
        if (Object.keys(rare).length && !rareSeen) rareSeen = rare;
        const rest = rareFed ? need : Object.fromEntries(Object.entries(need).filter(([k]) => !RARE.test(k)));
        if (!rareFed && Object.keys(rare).length) {
          const why = rareFeedDue(rareClock, { now: Date.now(), onlyRare: !Object.keys(rest).length, consumed: units(sp.consumed), named: !!named() });
          if (why) (rareFed = true, (fed.rareFed = `${why} at ${Math.round((Date.now() - t0) / 1000)} s`));
        }
        if (!Object.keys(rest).length) continue;
        const r = await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: rest }).catch((e) => ({ error: String(e) }));
        if (units(r?.accepted ?? {})) fed.accepted += units(r.accepted);
        else (fed.refused++, (fed.lastRefusal = JSON.stringify(r).slice(0, 160)), await addCrate());
      }
    })();
    const built = await buildThrough(id, from, 'survival mechanism', false, null, 1_800_000);
    const doneSaid = built ? await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000) : null;
    stop = true;
    await feeder;
    const st = settlements().find((x) => x.id === id);
    const region = (st?.log?.filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '').replace(/^region:/, '');
    const view = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
    const gms = (view?.view?.ext ?? view?.record?.ext ?? {})['architect_mc:gateMechanism'] ?? {};
    const gm = gms[gate] ?? null;
    const said = named();
    // (Architect WL, v0.53.0) the stockpile's crates at the claim centre push the castle zone aside; its wall keeps its lots (CONTRACT §18)
    if (wall) {
      // (Architect WS) every gate the wall cut is a swing of its own, billed apart: two or more curtain_g<n> entries, each with its bill
      const swings = Object.entries(gms).filter(([g, m]) => /^curtain_g\d+$/.test(g) && m?.kind === 'swing' && m?.bom);
      if (rareSeen) ok('survival wall swings need', `the stockpile owed ${JSON.stringify(rareSeen)} for the gates`);
      else fail('survival wall swings need', 'no iron doors ever owed: no swing billed');
      if (said) ok('survival wall swings named', said[0].slice(0, 180));
      else fail('survival wall swings named', `the steward never named the gates' items (rare items fed: ${fed.rareFed ?? 'never'}; only rare owed from ${rareClock.onlyRareSince ? Math.round((rareClock.onlyRareSince - t0) / 1000) + ' s' : 'never'}, last consumed ${rareClock.quietSince ? Math.round((rareClock.quietSince - t0) / 1000) + ' s' : '-'})`);
      if (built && doneSaid && swings.length >= 2) ok('survival wall swings built', `${region}: ${swings.length} auto gates are swings (${swings.map(([g, m]) => `${g} ${JSON.stringify(m.bom).slice(0, 60)}`).join('; ')})`);
      else return fail('survival wall swings built', `built ${!!built}; done said ${!!doneSaid}; gateMechanism ${JSON.stringify(gms).slice(0, 240)}; feeder ${JSON.stringify(fed)}`);
    } else if (draw) {
      const label = 'survival drawbridge';
      if (rareSeen) ok(`${label} need`, `the stockpile owed ${JSON.stringify(rareSeen)} for the drawbridge's circuit`);
      else fail(`${label} need`, 'no repeaters or redstone ever owed: no circuit billed');
      // (GMc-2) "Redstone drawbridge waits for ...", the noun not said twice
      if (said && !/drawbridge's drawbridge/i.test(said[0])) ok(`${label} named`, said[0].slice(0, 180));
      else fail(`${label} named`, said ? `the noun said twice: ${said[0].slice(0, 180)}` : `the steward never named the circuit's items (rare items fed: ${fed.rareFed ?? 'never'}; only rare owed from ${rareClock.onlyRareSince ? Math.round((rareClock.onlyRareSince - t0) / 1000) + ' s' : 'never'}, last consumed ${rareClock.quietSince ? Math.round((rareClock.quietSince - t0) / 1000) + ' s' : '-'})`);
      // (LV) the two-way circuit has two comparators
      if (built && doneSaid && gm?.kind === 'drawbridge' && gm.bom?.['minecraft:comparator'] === 2) ok(`${label} built`, `${region} drawbridge; bill ${JSON.stringify(gm.bom).slice(0, 140)}`);
      else return fail(`${label} built`, `built ${!!built}; done said ${!!doneSaid}; gateMechanism ${JSON.stringify(gms).slice(0, 200)}; feeder ${JSON.stringify(fed)}`);
    } else {
      const label = `survival mechanism${swing ? ' (swing)' : ''}`;
      if (rareSeen) ok(`${label} need`, `the stockpile owed ${JSON.stringify(rareSeen)} for the gate`);
      else fail(`${label} need`, `no ${swing ? 'iron doors' : 'comparators, observers or daylight detectors'} ever owed: no mechanism billed`);
      // (Architect WE) the move to the mechanism's bill wait fires one ITEM_WAITING whose waitsFor.say names the missing items
      if (said) ok(`${label} named`, said[0].slice(0, 180));
      else fail(`${label} named`, `the steward never named the gate's items (rare items fed: ${fed.rareFed ?? 'never'}; only rare owed from ${rareClock.onlyRareSince ? Math.round((rareClock.onlyRareSince - t0) / 1000) + ' s' : 'never'}, last consumed ${rareClock.quietSince ? Math.round((rareClock.quietSince - t0) / 1000) + ' s' : '-'})`);
      if (built && doneSaid && gm?.bom) ok(`${label} built`, `${region} ${gate}: ${swing ? `the iron swing gate in ${gm.wall}` : gm.roof != null ? `sensor at ${gm.roof}` : gm.deviation}; bill ${JSON.stringify(gm.bom).slice(0, 120)}`);
      else return fail(`${label} built`, `built ${!!built}; done said ${!!doneSaid}; gateMechanism ${JSON.stringify(gm).slice(0, 160)}; feeder ${JSON.stringify(fed)}`);
    }
    const before = await ledger();
    await cmd(`/steward undo ${id}`);
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(2000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    const after = await ledger();
    const off = [];
    for (const [item, all] of Object.entries(before?.consumed ?? {})) {
      const used = all - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (used <= 0) continue;
      const back = (after?.returned?.[item] ?? 0) + (after?.refundOverflow?.[item] ?? 0) - (before.returned?.[item] ?? 0) - (before.refundOverflow?.[item] ?? 0);
      if (back !== used) off.push(`${item} ${back}/${used}`);
    }
    // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows
    if (overflowGrew(before, after)) off.push(overflowGrew(before, after));
    const rareBack = Object.keys(before?.consumed ?? {}).filter((k) => RARE.test(k));
    const refund = wall ? 'survival wall swings refund' : draw ? 'survival drawbridge refund' : `survival mechanism${swing ? ' (swing)' : ''} refund`;
    // (Architect XL, v0.56.0) the crossing's deck and abutments give back the cells the route had paid for: every item exact, dirt included
    if (last?.kind === 'PROJECT_REMOVED' && off.length === 0 && rareBack.length) ok(refund, `every consumed unit came back (${units(before?.consumed)}), ${rareBack.join(', ')} among them`);
    else fail(refund, `${last?.kind}; rare consumed ${rareBack.join(', ') || 'none'}; refunds off: ${off.slice(0, 8).join(', ')}`);
  } finally {
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

async function wallLotsFlow() {
  const make = async (name) => {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 33000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    // the sim designs no lot 7 deep (castle_city's houses, shops, tavern): the keep and the wall lots only; sim:outerdoor in the wall lots' briefs
    // alone (a keep is a tower too: the sim builds its wall-lot stand-in for any tower whose notes carry the token)
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'strange-asks', 'plans', 'castle_city.json'), 'utf8')).answer;
    for (const z of answer.plan.zones) {
      if (!z.program?.lots) continue;
      z.program.lots = z.program.lots.filter((l) => l.type === 'tower' || l.type === 'gatehouse')
        .map((l) => (l.id === 'keep_1' ? l : { ...l, brief: `${l.brief ?? ''} sim:outerdoor`.trim() }));
    }
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a castle city behind its curtain wall`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return { id, error: 'no card' };
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return { id, error: 'no plan composed' };
    await closeScreens();
    await clearAnimals();
    from = logSize();
    await cmd(`/steward start ${id} 6 80`);
    const walls = await waitLog(from, new RegExp(`wall lots of ${id}: ([^\n]*)`), 120_000);
    return { id, from, walls: walls?.[1] ?? null };
  };
  const a = await make('Castle Walls');
  if (a.error) return fail('wall lots', `${a.id}: ${a.error}`);
  if (!a.walls) { console.log('skip wall lots (no wall lots: an Architect before K3)'); return; }
  // the first repair under way: a restart, then picked up by its key
  const repairing = await driveUntil(a.id, a.from, /redesigning it \(repair 1 of 2\)/, 900_000);
  if (!repairing) return fail('wall lots', `no repair asked for (${a.walls}); last ${JSON.stringify(settlements().find((x) => x.id === a.id)?.log.at(-1))?.slice(0, 160)}`);
  await quit();
  launch();
  await connect();
  const resumed = await waitLog(0, new RegExp(`resume ${a.id}: wall repair (\\S+)`), 90_000);
  const built = await driveUntil(a.id, 0, /is built(?: in part)?: (\d+) buildings? placed/, 1_200_000);
  const st = settlements().find((x) => x.id === a.id);
  const placed = st?.log?.filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = (placed?.siteGroup ?? '').replace(/^region:/, '');
  const view = region ? await dev.request('dev.region.state', { region }).catch(() => null) : null;
  const lots = (view?.view ?? view ?? {}).lots ?? [];
  const wallIds = a.walls.split(', ').map((w) => w.split(' ')[0]);
  const wallPlaced = wallIds.filter((w) => lots.some((l) => l.id === w && /placed/i.test(String(l.state))));
  const said = logSince(0);
  const repaired = (said.match(/is redesigned: placing again/g) ?? []).length;
  // (the sim designs in seconds: the restart may come after the repair ended, and then the resume binds the repaired head by itself)
  if (built && wallPlaced.length === wallIds.length && repaired >= 1) {
    ok('wall lots', `${a.walls}; refused and redesigned ${repaired} time(s); ${resumed ? `a repair in flight picked up after a restart (${resumed[1]})` : 'the restart came after the repair ended'}; all ${wallIds.length} bound in ${region}`);
  } else return fail('wall lots', `built ${!!built}; resumed ${!!resumed}; wall lots placed ${wallPlaced.length}/${wallIds.length}; repaired ${repaired}; last ${JSON.stringify(st?.log?.at(-1))?.slice(0, 160)}`);
  // a revision of the walled town (its re-check loop now reads the wall lots), undone
  if (await revisesRegions()) {
    const c = st.claim;
    const cx = c.centerX + c.radius - 6, cz = c.centerZ + c.radius - 6;
    const knoll = { id: 'knoll', call: { fn: 'columns', cols: [cx, cz, 0, 1, 0], from: { surface: 1 }, to: { surface: 1 }, materials: ['rock'], cond: 0 } };
    const kp = await dev.request('dev.rv.plan', { region, spec: { parts: [knoll] }, opKey: `steward.e2e.${a.id}.wknoll` }, { timeoutMs: 900_000 }).catch((e) => ({ refused: String(e) }));
    const rid = kp?.revisionOf?.rid;
    if (kp?.planId) await dev.request('dev.region.realise', { planId: kp.planId }, { timeoutMs: 600_000 }).catch(() => null);
    const rev = rid ? await revisionUntil(region, rid, ['PLACED', 'PARTIAL', 'FAILED']) : null;
    await dev.request('dev.rv.undo', { region, toPosition: (kp?.revisionOf?.position ?? 1) - 1, actor: 'steward' }, { timeoutMs: 900_000 }).catch(() => null);
    const undone = rid ? await revisionUntil(region, rid, ['UNDONE']) : null;
    if (rev?.state === 'PLACED' && undone?.state === 'UNDONE') ok('walled town revised', `${region} rev ${rid} placed with its wall lots standing, then undone`);
    else fail('walled town revised', `plan ${JSON.stringify(kp).slice(0, 160)}; rev ${rev?.state}; undo ${undone?.state}`);
  }
  // undone: the region and its wall lots go
  await cmd(`/tp @p ${st.claim.centerX} ~ ${st.claim.centerZ - st.claim.radius - 40}`);
  await cmd(`/steward undo ${a.id}`);
  const gone = await regionUntil(region, ['REMOVED'], 600_000);
  const gs = gone?.view?.state ?? gone?.state;
  if (gs === 'REMOVED' || gs === undefined) ok('walled town undone', `${region} ${gs ?? 'gone'}`);
  else fail('walled town undone', `state ${gs}`);
  // a second town cancelled while its repair is designed: cancelled once the repair stopped, nothing of it left
  const b = await make('Castle Cancel');
  if (b.error || !b.walls) return fail('wall repair cancelled', `${b.id}: ${b.error ?? 'no wall lots'}`);
  if (!(await driveUntil(b.id, b.from, /redesigning it \(repair 1 of 2\)/, 900_000))) return fail('wall repair cancelled', 'no repair asked for');
  const cf = logSize();
  await cmd(`/steward cancel ${b.id}`);
  const cancelled = await waitLog(cf, /Cancelled [^\n]*/, 300_000);
  let left = null;
  try { left = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === b.id) ?? null; } catch { /* none */ }
  if (cancelled && !left) ok('wall repair cancelled', cancelled[0].slice(0, 140));
  else fail('wall repair cancelled', `${cancelled ? cancelled[0].slice(0, 100) : 'not cancelled'}; build left ${left ? left.state?.phase : 'none'}`);
}

/**
 * Architect's plan check (P0; docs/COMPOSITION.md): recorded plans checked round the player on fresh flat land, answered part by part. A plain village
 * is ready, with an artifact; the walled town's hidden cellar fits under its market hall (Architect HR), its entrance in the artifact's secrets only (its wall
 * fits: K1). The ready one is realised from its artifact and taken up again.
 */
async function planCheckFlow() {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 12000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  const plan = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', f), 'utf8')).answer.plan;
  const checked = async (label, p) => {
    const from = logSize();
    await cmd(`/steward dev check_plan ${label} ${JSON.stringify(p)}`);
    const m = await waitLog(from, new RegExp(`plan check ${label} (\\{[^\\n]*)`), 180_000);
    return m ? JSON.parse(m[1]) : null;
  };
  const market = await checked('market_town', plan('strange-asks/plans/market_town.json'));
  if (market?.overall === 'READY' && market.artifact) ok('plan check', `market town READY ${JSON.stringify(market.classes)}, artifact ${market.artifact.slice(0, 12)}`);
  else return fail('plan check', JSON.stringify(market)?.slice(0, 300));
  const walled = await checked('walled_town', plan('plans/walled_town.json'));
  const cellar = walled?.parts?.find((x) => x.part === 'secret_cellar');
  const wall = walled?.parts?.find((x) => x.part === 'town_wall');
  // (Architect 0.64.0, HR) the cellar under the market hall fits (or is shrunk to fit); where it is goes to the artifact's secrets only
  if (/fits|adjusted/.test(cellar?.class ?? '') && /fits|adjusted/.test(wall?.class ?? '') && walled.secrets >= 1 && !JSON.stringify(cellar).match(/"(cell|room|box)"/)) {
    ok('plan check hidden room', `the cellar: ${cellar.class}; the wall ${wall.class}; overall ${walled.overall}; ${walled.secrets} secret in the artifact, none in the answer`);
  }
  else fail('plan check hidden room', JSON.stringify(walled)?.slice(0, 300));
  let from = logSize();
  await cmd('/steward dev realise_plan market_town');
  const realised = await waitLog(from, /plan realised market_town (\S+)/, 120_000);
  if (!realised || /error/.test(realised[1])) return fail('plan realise', realised ? realised[0] : 'no answer');
  await sleep(15_000);
  // off the plan (it is centred on the player, and Architect waits for a player standing in what it removes), its chunks still loaded
  await cmd('/tp @p ~ ~ ~90');
  // nothing on the sites (a horse a new chunk spawned stops the removal before it writes anything): cleared, and asked once more if one walked in
  let gone = null;
  for (let i = 0; i < 2 && gone?.[1] !== 'true'; i++) {
    await clearAnimals();
    from = logSize();
    await cmd('/steward dev unrealise_plan market_town');
    gone = await waitLog(from, /plan unrealised market_town (\S+)/, 660_000);
  }
  if (gone && gone[1] === 'true') ok('plan realise', `${realised[1]} realised from its approved artifact, then taken up`);
  else fail('plan realise', `realised ${realised[1]}; taken up: ${gone ? gone[1] : 'no answer'}`);
}

/** Farm animals out of the way: a pig standing on a lot holds its placement up for Architect's 10-minute wait (it happened, on the V RC). */
async function clearAnimals() {
  await cmd('/gamerule spawn_mobs false');
  for (const t of ['pig', 'cow', 'sheep', 'chicken', 'rabbit', 'horse', 'donkey', 'mule', 'llama', 'goat', 'trader_llama', 'wandering_trader', 'fox']) await cmd(`/kill @e[type=minecraft:${t}]`);
  // and what they drop: an item on a lot refuses its placement too (raw beef and feathers held up the library)
  await cmd('/kill @e[type=minecraft:item]');
}

async function stubFlow(id) {
  // the whole paid flow against Architect's sim helper (v0.12.2, notional measured costs, never Claude); every wait is bounded
  // (E2E-STUB-ORDER) back on the first settlement's claim, its chunks loaded, whatever flow ran before (with --clients, survival-mech left the
  // player at its own lane, set_1 unloaded: its survey found every column unusable, "No dry, flat room here", and no bible was asked)
  const home = settlements().find((x) => x.id === id)?.claim;
  if (!home) return fail('stub site', `no claim for ${id}`);
  await cmd(`/spreadplayers ${home.centerX} ${home.centerZ} 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const fixture = (f) => JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', f), 'utf8')).card ?? JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', f), 'utf8')).answer);
  // this settlement stays on Steward's own layout (additions, districts and the rest below rest on it); villageFlow builds one on Architect's flat village
  await cmd(`/steward dev layout ${id} legacy`);
  await cmd(`/steward dev sim_answer card ${fixture('stilt_village.json')}`);
  // the plan Claude composes from the card (plan v0): a walled town (its wall fits, K1) with a hidden cellar under its market hall (form.hidden_room, HR)
  await cmd(`/steward dev sim_answer plan ${fixture('plans/walled_town.json')}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a fishing village on stilts over a swamp`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('describe', `no card: ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
  const card = settlements().find((x) => x.id === id);
  ok('describe', `${card?.name}: ${(card?.card?.program ?? []).length} program entries (the scripted card through the card job)`);
  // the composed plan is checked and kept, with the cellar pending on its building block
  // the kept plan's line (a repair round logs "round n" first)
  const composed = await waitLog(from, new RegExp(`plan for ${id}: ([A-Z_]+ after [^\n]*)`), 240_000);
  const plans = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans ?? {}; } catch { return {}; } })();
  const cellarWaits = plans[id]?.pending?.find((x) => x.part === 'secret_cellar');
  const schemaBy = (logSince(from).match(/plan writer: the schema ([^\n(]*)/) ?? [0, '?'])[1].trim();
  // (S-7c-4) the cellar fits and nothing says so: the summary's sentence naming it is gone, and the steward only hints
  const planLines = logSince(from).split('\n').filter((l) => /\[CHAT\] \[[^\]]*\] (The plan: |Not yet: |There's more to it)/.test(l));
  const hinted = planLines.some((l) => /There's more to it than it looks/.test(l));
  const named = secretLeaks(id, from);
  if (composed && !cellarWaits && hinted && named.length === 0 && /^A small walled market town/.test(plans[id]?.summary ?? '')) {
    ok('composition', `${plans[id].overall} after ${plans[id].rounds} repair(s); the cellar unsaid (a hint only); the schema ${schemaBy}`);
  } else fail('composition', `${composed ? composed[1] : 'no plan'}; hinted ${hinted}; leaks ${named.slice(0, 3).join(' | ')}; ${JSON.stringify(plans[id] ?? null)?.slice(0, 200)}`);
  // what waits for Architect, on the card before anything is spent: a stilt village over a swamp stands beside the water for now
  const limit = logSince(0).match(/Not yet: (Buildings over water[^\n]*)/);
  await closeScreens();
  await cmd(`/steward ui card ${id}`);
  await sleep(1500);
  const cardShot = (await dev.request('dev.screenshot', { name: 'e2e-card-limits', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  // Enter once: the card says what starting spends, and waits for a second press (nothing starts)
  await dev.request('dev.key', { key: 'enter' });
  await sleep(500);
  const confirmShot = (await dev.request('dev.screenshot', { name: 'e2e-card-confirm', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  const started = /Approving|Designing the style bible|Starting/.test(logSince(logSize() - 4000));
  if (!started) ok('start needs two presses', `one Enter only armed it; ${confirmShot}`);
  else fail('start needs two presses', 'one Enter started the build');
  await closeScreens();
  if (limit) ok('card limits', `${limit[1].slice(0, 70)}; ${cardShot}`);
  else fail('card limits', 'no "Not yet" line for the stilt village');
  // an operation key (C9, Architect 0.13): the bible request's acknowledgement is dropped, the game stops before the id is saved, and after the restart the
  // steward finds the request by its key and picks it up (never asks, or pays, twice)
  // (E2E-STUB-ORDER) the hook lives in the client JVM until the next bible request uses it, and no request disarms it: if this step stops before the
  // restart (no bible asked, or a throw), the client is restarted, and the rest of the flow skipped with one failure (it builds on this start)
  await clearAnimals();
  from = logSize();
  let armed = false, asked = false, why = '';
  try {
    // (batch-076 review P2-6) owed before the request is sent: a lost reply may still have armed the hook
    armed = true;
    await dev.request('dev.api.dropAck', { msgType: 'bible.request' });
    // seven buildings: with Architect 0b's copies, two of the fisher's huts copy a hut design ($0)
    await cmd(`/steward start ${id} 7 40`);
    asked = !!(await waitLog(from, /Designing the style bible/, 60_000));
    // what the steward said instead, read before a restart starts a new log
    if (!asked) why = chatTail(from);
    if (asked) {
      await sleep(3000);
      await quit();
      armed = false;
      launch();
      await connect();
    }
  } finally {
    if (armed) await restartClient();
  }
  if (!asked) return fail('recovered by key', `the bible was never requested (the client restarted to drop the armed dropAck; the rest of stub skipped): ${why}`);
  const adopted = await waitLog(0, /Architect had the style bible request: picking it up|never reached Architect: asking again|The build lost track of[^\n]*/, 90_000);
  if (adopted && /picking it up/.test(adopted[0])) ok('recovered by key', 'the bible request whose ack was lost, found by its operation key after a restart');
  else fail('recovered by key', adopted ? adopted[0] : 'no word after the restart');
  from = 0;
  const first = await buildThrough(id, from, 'first build', true);
  if (!first) return;
  ok('first build', `${first.steps.join(' > ')} > ${first.placed} placed`);
  // the copies (Architect 0b): the helper's log names them for this group
  const helperLog = path.join(GAME, 'architect', 'sidecar-data', 'logs', 'sidecar.log');
  const copyLines = fs.existsSync(helperLog) ? fs.readFileSync(helperLog, 'utf8').split('\n').filter((l) => / copies \S+ \(gen_/.test(l)).slice(-2) : [];
  if (copyLines.length) ok('copies', copyLines.map((l) => l.replace(/^.*group \S+: /, '')).join('; ').slice(0, 160));
  else fail('copies', 'no copy in the helper log');
  const spent = settlements().find((x) => x.id === id);
  if (spent?.bible?.id) ok('bible kept', `${spent.bible.id} v${spent.bible.version}`);
  else fail('bible kept', JSON.stringify(spent?.bible));
  // a proposal worded in the settlement's own terms (3e): seeds make the rules propose a farm, the wording job (scripted) names it
  await cmd(`/steward dev sim_answer proposal ${fixture('proposal-words/granary.json')}`);
  await cmd(`/tp @p ${spent.claim.centerX + 6} 100 ${spent.claim.centerZ + 6}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  let farm = null;
  for (let i = 0; i < 100 && !farm; i++) {
    await sleep(1000);
    farm = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key === 'farm' && /granary/i.test(p.title)) ?? null;
  }
  if (farm) ok('worded proposal', `${farm.title}: ${farm.why} (${farm.building.role})`);
  else fail('worded proposal', JSON.stringify(settlements().find((x) => x.id === id)?.proposals?.open));
  await cmd(`/clear @p`);
  if (farm) await cmd(`/steward proposals ${id} decline farm`);
  // talk through the real talk job (its answer scripted): a library proposed, accepted, built in the settlement's own style
  await cmd(`/steward dev sim_answer talk ${fixture('talk/library.json')}`);
  from = logSize();
  await cmd(`/steward talk ${id} we need a library for the scholars`);
  let lib = null;
  for (let i = 0; i < 60 && !lib; i++) {
    await sleep(1000);
    lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_')) ?? null;
  }
  if (!lib) return fail('talk job', `no proposal: ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
  ok('talk job', `${lib.title} proposed (${lib.key})`);
  await clearAnimals();
  // still Steward's own street town (the dev layout is kept over the restart above, steward-dev-layouts.json): its addition lays a street piece, and its
  // districts below are a street town's (slice B's adoption has its own flow, adoptFlow)
  const layouts = (() => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-dev-layouts.json'), 'utf8')); } catch { return {}; } })();
  if ((layouts.legacy ?? []).includes(id) && new RegExp(`dev layouts kept over the restart: [^\n]*${id}`).test(logSince(0))) ok('legacy kept', `${id} still held to Steward's own layout after the restart`);
  else fail('legacy kept', `${id} not held to Steward's own layout after the restart: ${JSON.stringify(layouts)}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${lib.key}`);
  const reused = await waitLog(from, /style bible is reused/, 60_000);
  const addition = await buildThrough(id, from, 'addition');
  if (addition && reused) ok('addition', `${addition.steps.join(' > ')} > ${addition.placed} placed, the bible reused`);
  else if (addition) fail('addition', 'built, but the bible was not reused');
  // a change request (3c, with Architect 0b's versionOf: the RC jar via ARCHITECT_JAR): asked in talk, accepted, designed as the next version, applied, reverted
  {
    const libSite = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteIds?.[0];
    const change = { reply: 'A reading tower for the library: it is in the inbox.', intent: 'change', change: { target: "scholars' library", request: 'Add a slim reading tower on its east side, with tall windows.' } };
    await cmd(`/steward dev sim_answer talk ${JSON.stringify(change)}`);
    await cmd(`/steward talk ${id} give the library a reading tower`);
    let cp = null;
    for (let i = 0; i < 60 && !cp; i++) {
      await sleep(1000);
      cp = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('change_')) ?? null;
    }
    const noted = (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'NOTE' && /Asked to change/.test(e.text));
    // an Architect without 0b's versionOf (e.g. 0a's release candidate): the change is noted in the history, as it should be
    if (!cp && noted) ok('change request', `noted (this Architect has no versionOf): ${noted.text.slice(0, 60)}`);
    else if (!cp) fail('change request', 'no change proposal and no note');
    else {
      from = logSize();
      await cmd(`/steward proposals ${id} accept ${cp.key}`);
      const designed = await waitLog(from, /The change to [^\n]* is designed/, 300_000);
      await cmd(`/steward updates`);
      await sleep(3000);
      from = logSize();
      await cmd(`/steward update ${id} ${cp.changeSite}`);
      const updated = await waitLog(from, /Updated [^\n]* to version (\d+)/, 120_000);
      from = logSize();
      await cmd(`/steward revert ${id} ${cp.changeSite} 1`);
      const reverted = await waitLog(from, /Reverted [^\n]* to version 1/, 120_000);
      if (designed && updated && reverted) ok('change request', `${cp.title} (${cp.changeSite}${cp.changeSite === libSite ? ', the library' : ''}): designed, updated to v${updated[1]}, reverted to v1`);
      else fail('change request', `designed ${!!designed}, updated ${!!updated}, reverted ${!!reverted}: ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
    }
  }
  // "add a floor to my house" (Architect PT2): a claimed hut taken on, a change asked in talk and designed as its next version (the sim); the offer says
  // how many of the blocks as the player made them it changes, and asks even though it is free; then the hut is let go and released
  {
    const hut = await buildHut(id, 'adopted change', [12, 12]);
    if (hut) {
      await cmd(`/tp @p ${hut.x0 + 3} ${hut.y} ${hut.z0 + 14}`);
      from = logSize();
      await cmd(`/steward builds ${id} adopt ${hut.bid}`);
      const took = await waitLog(from, new RegExp(`adopt ${id} ${hut.bid}: [^\\n]*\\((\\S+), \\d+ blocks\\)`), 60_000);
      const role = settlements().find((x) => x.id === id)?.log.at(-1)?.text?.match(/Took on (.*) \(build-/)?.[1];
      const change = { reply: 'A second floor for your hut: it is in the inbox.', intent: 'change', change: { target: role ?? 'build', request: 'Add a second floor with a window on each side.' } };
      await cmd(`/steward dev sim_answer talk ${JSON.stringify(change)}`);
      await cmd(`/steward talk ${id} add a floor to my hut`);
      let cp = null;
      for (let i = 0; i < 60 && !cp; i++) {
        await sleep(1000);
        cp = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('change_') && p.changeSite === took?.[1]) ?? null;
      }
      if (!took || !cp) fail('adopted change', `adopted ${took ? took[1] : 'no'}; proposal ${cp ? cp.key : 'none'}`);
      else {
        from = logSize();
        await cmd(`/steward proposals ${id} accept ${cp.key}`);
        const designed = await waitLog(from, /The change to [^\n]* is designed/, 300_000);
        from = logSize();
        await cmd('/steward updates');
        const offer = await waitLog(from, new RegExp(`update check ${id} ${took[1]} v1 -> v\\d+: (\\w+) \\(([^\\n]*)`), 60_000);
        if (designed && offer && offer[1] === 'ASK' && /as you made it/.test(offer[2])) ok('adopted change', offer[2].slice(0, 160));
        else fail('adopted change', `designed ${!!designed}; ${offer ? offer[0].slice(0, 200) : 'no update check'}`);
      }
      // let it go (the adoption is the newest undoable) and take the hut down
      await cmd(`/steward undo ${id}`);
      for (let i = 0; i < 30 && /stands/.test(await cmd(`/steward dev site ${took?.[1] ?? 'none'}`)); i++) await sleep(1000);
      await cmd(`/steward builds ${id} release ${hut.bid}`);
      await cmd(`/fill ${hut.x0} ${hut.y} ${hut.z0} ${hut.x0 + 6} ${hut.y + 4} ${hut.z0 + 6} minecraft:air`);
    }
  }
  // a district through talk, founded; then a building in it lays its street and the link road
  await cmd(`/steward dev sim_answer talk ${fixture('talk/harbour.json')}`);
  const st = settlements().find((x) => x.id === id);
  const [cx, cz] = [st.claim.centerX, st.claim.centerZ];
  await cmd(`/tp @p ${cx + 120} 100 ${cz}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd(`/steward talk ${id} we need a harbour district out east`);
  let prop = null;
  for (let i = 0; i < 60 && !prop; i++) {
    await sleep(1000);
    prop = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.found === 'E') ?? null;
  }
  if (!prop) return fail('district by talk', 'no district proposal');
  await cmd(`/steward proposals ${id} accept ${prop.key}`);
  let d = null;
  for (let i = 0; i < 20 && !d; i++) {
    await sleep(1000);
    d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.direction === 'E') ?? null;
  }
  if (!d) return fail('district by talk', `not founded: ${logSince(from).split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ')}`);
  ok('district by talk', `${d.name} founded with road ${d.roads[0].siteId}`);
  const inHarbour = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer;
  inHarbour.building = { ...inHarbour.building, role: "harbourmaster's office", type: 'harbour_office', footprint: 'S', placement: undefined };
  inHarbour.district = d.name;
  inHarbour.reply = 'A harbourmaster\'s office in the harbour: it is in the inbox.';
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(inHarbour)}`);
  await cmd(`/tp @p ${d.claim.centerX - 20} 100 ${d.claim.centerZ + 10}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd(`/steward talk ${id} put a harbourmaster's office in ${d.name}`);
  let office = null;
  for (let i = 0; i < 60 && !office; i++) {
    await sleep(1000);
    office = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_') && p.district === d.id) ?? null;
  }
  if (!office) return fail('district build', 'no proposal in the district');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${office.key}`);
  const inDistrict = await buildThrough(id, from, 'district build');
  if (!inDistrict) return;
  let linked = null;
  for (let i = 0; i < 20 && !linked; i++) {
    await sleep(1000);
    linked = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.id === d.id && (x.roads ?? []).some((r) => r.link)) ?? null;
  }
  const log = settlements().find((x) => x.id === id)?.log ?? [];
  if (linked && log.some((e) => e.kind === 'ROAD_PLACED')) ok('district build', `${inDistrict.placed} placed in ${d.name}, its street linked by road ${linked.roads.find((r) => r.link).siteId}`);
  else fail('district build', `built, but no link road (${JSON.stringify(linked?.roads ?? d.roads)})`);
  // a picture of the district from above, in survey mode
  await cmd('/gamemode spectator');
  await cmd('/time set noon');
  // above the ground the survey found, looking down on the district and its road
  const groundY = Number((logSince(0).match(/survey: 97x97 columns[^\n]*ground y (-?\d+)/) ?? [0, 64])[1]);
  await cmd(`/tp @p ${d.claim.centerX - 75} ${groundY + 45} ${d.claim.centerZ + 65} facing ${d.claim.centerX} ${groundY} ${d.claim.centerZ}`);
  await dev.request('dev.key', { key: 'u' });
  await sleep(3000);
  const shot = (await dev.request('dev.screenshot', { name: 'e2e-stub-district', frames: 5 }, { timeoutMs: 120_000 })).path ?? '';
  await dev.request('dev.key', { key: 'u' });
  await cmd('/gamemode creative');
  ok('district picture', shot);
  // undo the newest operation (the link road)
  await cmd(`/steward undo ${id}`);
  await sleep(10_000);
  if (settlements().find((s) => s.id === id)?.log.at(-1)?.kind === 'PROJECT_REMOVED') ok('undo');
  else fail('undo', 'not logged');
}

/**
 * (docs/FOLLOW.md, Architect FS) A settlement's copies follow their source: a flat village with copies is built; a change is asked of a copy, and is
 * asked of its source instead; the source's new version is applied; then Architect re-makes the copies from that version ($0, followAll) and each
 * copy answers. A followed copy with a delta applies by itself at Full (Noah, 2026-11-11) and is reverted; a refused copy is told once and not offered; a follow
 * with nothing to write is fine (the sim's recipes are seeded by the group id, so which of these happens varies by run). A rescan tells nothing new.
 */
async function followOnce(attempt, last) {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 39000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Follow Hamlet';
  // the huts M: the sim's SMALL stand-in (a shed) has no int param, so its versionOf changes nothing; an M cabin's width grows by one
  for (const e of card.program) if (e.role === "fisher's hut") e.footprint = 'M';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a hamlet of fishers' huts`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail('follow', 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  // seven buildings: some of the fisher's huts are copies of a hut design ($0)
  await cmd(`/steward start ${id} 7 40`);
  const town = await buildThrough(id, from, 'follow town');
  if (!town) return;
  const listed = await cmd(`/steward dev copies ${id}`);
  const copies = [...listed.matchAll(/copy (\S+) (\S+) v(\d+) of (\S+) v(\d+) at (\S+)/g)].map((m) => ({ site: m[1], entry: m[2], v: Number(m[3]), source: m[4], sourceSite: m[6] }));
  const fam = copies.find((c) => c.sourceSite !== '-');
  if (!fam) return fail('follow copies', `no copy with its source standing: ${listed.slice(0, 200)}`);
  const family = copies.filter((c) => c.source === fam.source);
  ok('follow copies', `${family.map((c) => c.site).join(', ')} copy ${fam.source} at ${fam.sourceSite}`);
  // a change asked of a copy, by its site: the proposal is the source's
  const change = { reply: 'A wider hut: it is in the inbox.', intent: 'change', change: { target: fam.site, request: 'Make it a little wider.' } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(change)}`);
  await cmd(`/steward talk ${id} make that hut a little wider`);
  let cp = null;
  for (let i = 0; i < 60 && !cp; i++) {
    await sleep(1000);
    cp = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('change_')) ?? null;
  }
  if (cp?.changeSite === fam.sourceSite) ok('follow change of a copy', `asked of ${fam.site}, proposed for its source ${cp.changeSite}`);
  else return fail('follow change of a copy', `proposal ${JSON.stringify(cp)?.slice(0, 160)}`);
  // Full: the source's own update applies by itself in creative; its copies' updates must still wait for the player
  const perm = await cmd(`/steward dev permission ${id} full`);
  if (!/permission FULL/.test(perm)) return fail('follow source', perm);
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${cp.key}`);
  if (!(await waitLog(from, /The change to [^\n]* is designed/, 300_000))) return fail('follow source', 'the change was not designed');
  let updated = await waitLog(from, new RegExp(`Updated [^\\n]* to version (\\d+)`), 30_000);
  // asked instead (a version that takes a part away is a demolition): applied by hand
  if (!updated) {
    await cmd(`/steward update ${id} ${fam.sourceSite}`);
    updated = await waitLog(from, /Updated [^\n]* to version (\d+)/, 120_000);
  }
  if (!updated) return fail('follow source', `not updated: ${logSince(from).split('\n').filter((l) => /update check|CHAT/.test(l)).slice(-3).join(' | ')}`);
  const target = Number(updated[1]);
  // nothing followed while the source stood at v1 (designed, not yet applied): the follow comes after the update
  const all = logSince(from);
  const followAt = all.search(new RegExp(`follow ${id}: ${fam.source} v\\d+ -> copies`));
  // Architect's own line for the source's update (the server's; the chat line is the client's, printed later)
  const sourceAt = all.indexOf(`Updated site ${fam.sourceSite} (`);
  if (followAt >= 0 && (sourceAt < 0 || followAt < sourceAt)) return fail('follow source', `the copies followed before the source was updated (${followAt} < ${sourceAt})`);
  ok('follow source', `${fam.sourceSite} updated to v${target} (Full); nothing followed while it stood at v1`);
  // the copies are re-made from that version and each answers
  const asked = await waitLog(from, new RegExp(`follow ${id}: ${fam.source} v${target} -> copies \\[([^\\]]*)\\] \\(([^)]*)\\)`), 120_000);
  if (!asked) return fail('follow all', `no followAll: ${logSince(from).split('\n').filter((l) => /follow|CHAT/.test(l)).slice(-3).join(' | ')}`);
  const answers = {};
  for (let i = 0; i < 120 && Object.keys(answers).length < family.length; i++) {
    for (const m of logSince(from).matchAll(new RegExp(`follow ${id}: (\\S+) (followed|already followed|refused (\\S+)) \\(v(\\d+) -> v(\\d+)`, 'g'))) answers[m[1]] = { how: m[2], refused: m[3], to: Number(m[5]) };
    if (Object.keys(answers).length < family.length) await sleep(1000);
  }
  const missing = family.filter((c) => !answers[c.entry]);
  if (missing.length) return fail('follow all', `no answer for ${missing.map((c) => c.entry).join(', ')} (key ${asked[2]})`);
  ok('follow all', `${asked[2]}: ${family.map((c) => `${c.site} ${answers[c.entry].how}`).join('; ')}`);
  // each copy as it answered
  await sleep(3000);
  const notes = () => (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'NOTE' && /follow|stays as it is/.test(e.text)).map((e) => e.text);
  let applied = 0;
  for (const c of family) {
    const a = answers[c.entry];
    if (a.how === 'followed') {
      const check = await waitLog(from, new RegExp(`update check ${id} ${c.site} v\\d+ -> v${a.to}: (\\w+) \\(([^\\n]*)`), 60_000);
      if (!check) { fail(`follow ${c.site}`, 'no update check for the followed copy'); continue; }
      if (check[1] === 'NOTHING') { ok(`follow ${c.site}`, `followed to v${a.to}, nothing to write (its recipe pins what the source changed)`); continue; }
      // at Full a copy's update applies by itself (Noah, 2026-11-11: copies auto-apply at Autonomous and Full)
      if (check[1] !== 'APPLY' || !/follows the /.test(check[2])) { fail(`follow ${c.site}`, `${check[1]}: ${check[2].slice(0, 160)}`); continue; }
      let up = null;
      for (let i = 0; i < 120 && !up; i++) {
        const e = (settlements().find((x) => x.id === id)?.log ?? []).find((e) => e.kind === 'UPDATED' && (e.siteIds ?? []).includes(c.site));
        if (e) up = [null, String((e.changes ?? []).find((x) => x.siteId === c.site)?.to ?? a.to)];
        else await sleep(1000);
      }
      let f2 = logSize();
      await cmd(`/steward revert ${id} ${c.site} ${c.v}`);
      const back = await waitLog(f2, new RegExp(`Reverted [^\\n]* to version ${c.v}`), 120_000);
      const hist = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => (e.kind === 'UPDATED' || e.kind === 'REVERTED') && (e.siteIds ?? []).includes(c.site));
      if (up && back && hist.length >= 2) { applied++; ok(`follow ${c.site}`, `applied by itself at Full (${check[2].slice(0, 90)}), updated to v${up[1]}, reverted to v${c.v}`); }
      else fail(`follow ${c.site}`, `updated ${!!up}, reverted ${!!back}, history ${hist.map((e) => e.kind).join(',')}`);
    } else if (a.how.startsWith('refused')) {
      const told = notes().filter((t) => t.includes('stays as it is')).length;
      const offered = logSince(from).match(new RegExp(`update check ${id} ${c.site} v\\d+ -> v\\d+: ASK`));
      if (told >= 1 && !offered) ok(`follow ${c.site}`, `refused ${a.refused}, told: ${notes().find((t) => t.includes('stays as it is')).slice(0, 120)}`);
      else fail(`follow ${c.site}`, `refused ${a.refused}; told ${told}; offered ${!!offered}`);
    } else ok(`follow ${c.site}`, a.how);
  }
  // asked again (a rescan): the key is answered, nothing new is told
  const before = notes().length;
  from = logSize();
  await cmd('/steward updates');
  await sleep(5000);
  const again = logSince(from).match(new RegExp(`follow ${id}: ${fam.source} v${target} -> copies`));
  if (!again && notes().length === before) ok('follow told once', `${before} note(s): ${notes().map((t) => t.slice(0, 60)).join(' | ')}`);
  else fail('follow told once', `asked again ${!!again}; notes ${before} -> ${notes().length}`);
  // at least one copy took the new design: which ones do varies with the group's seed (a copy whose param is the one the sim changes stays)
  if (applied > 0) ok('follow applied', `${applied} copy update(s) applied by themselves at Full, then reverted (village ${attempt})`);
  else if (last) fail('follow applied', `no copy followed with something to write in ${attempt} villages: ${family.map((c) => `${c.site} ${answers[c.entry].how}`).join('; ')}`);
  else console.log(`follow: village ${attempt}'s copies had nothing to write (${family.map((c) => `${c.site} ${answers[c.entry].how}`).join('; ')}); another village (a new seed)`);
  return applied;
}

/** The follow flow, on up to 4 villages: the copies' recipes are seeded by the group, so a village whose copies all pin what the sim changes is made again. */
async function followFlow() {
  for (let i = 1; i <= 4; i++) {
    const r = await followOnce(i, i === 4);
    if (r !== 0) return;
  }
}

// ------------------------------------------------------------------ run

const started = Date.now();
const skipped = [];
// ------------------------------------------------------------------ phase 5 slice M3: offering and placing a module (docs/MODULES.md 4, 6, 7)

/** The module the flows offer: crop_farm@1 (M2), certified on the pinned Architect. */
const MODULE = 'crop_farm';
const MODULE_DIR = path.join(ROOT, 'modules', MODULE, '1');

/**
 * The live catalog's crop_farm as the offer's dev source, its real certification gate (no measuring), with bounds that override its measured ones
 * (dev only: to hold its bill on purpose).
 */
async function moduleSource(bounds) {
  // (LIFT-S) its real certification gate, or a measuring one until the pin's smoke carry certifies it on this Architect
  const req = { dir: path.join(ROOT, 'modules'), id: MODULE, measuring: !modulesCertified(), ...(bounds ? { bounds, override: true } : {}) };
  return cmd(`/steward dev modules ${JSON.stringify(req)}`);
}

/** The module offer of a settlement, waited for up to {@code ms} once the player carries seeds (the proposals are read once a minute). */
async function moduleOffer(id, ms = 90_000) {
  // a tier proposal the town's build opened takes the proposal slot for its 20 min cooldown, and the module waits behind it: declined here and the
  // cooldown cleared, so the next pass offers the module (modules come first in a pass); never a module, part, district or quarter
  const st = settlements().find((x) => x.id === id);
  for (const p of st?.proposals?.open ?? []) {
    if (!p.module && !/^(module\.|district_|quarter_|plan_district_|part)/.test(p.key)) await cmd(`/steward proposals ${id} decline ${p.key}`);
  }
  await cmd(`/steward dev proposal_room ${id}`);
  for (let i = 0; i < ms / 1000; i++) {
    await sleep(1000);
    const p = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.key === `module.${MODULE}`);
    if (p) return p;
  }
  return null;
}

/** The newest growth entry of a settlement: its revision tag parsed, and the revision as Architect has it. */
async function growthOf(id) {
  const st = settlements().find((x) => x.id === id);
  const op = (st?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const m = /^revision:(.+):(\d+)$/.exec(op?.siteGroup ?? '');
  if (!m) return { op, m: null, rev: null, view: null };
  const v = await dev.request('dev.region.state', { region: m[1] }).catch(() => null);
  const view = v?.view ?? v ?? {};
  return { op, m, rev: (view.revisions ?? []).find((r) => String(r.rid) === m[2]) ?? null, view };
}

/** The module lots among a growth's sites ("site <id> module crop_farm@1 <sha12> {...} blueprint <entry>"). */
async function moduleSites(op) {
  const out = [];
  for (const sid of op?.siteIds ?? []) {
    const t = await cmd(`/steward dev site_module ${sid}`);
    const mm = /module (\S+@\d+) (\w+) (\{.*\}) blueprint (\S+)/.exec(t);
    if (mm) out.push({ sid, key: mm[1], sha: mm[2], params: JSON.parse(mm[3]), blueprint: mm[4] });
  }
  return out;
}

/**
 * The module flow (MODULES.md section 7, on the fixture for now): a V town built at once; seeds carried → the module offered by its rule (sized by the
 * seeds); asked for in talk while it waits → coalesced by module identity; accepted → a growth (A) whose lot is the catalog's variant (steward_mc:module
 * on the site, never a design, no street piece), at $0; asked again in talk once it stands → the decorative farm as its own priced proposal; undone by
 * undoRevision, the ground as before the growth.
 */
async function moduleFlow() {
  const label = 'module';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 69000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Module Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet that will farm`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  const town = await buildThrough(id, from, `${label} town`);
  if (!town) return;
  const st0 = settlements().find((x) => x.id === id);
  const founding = (st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const region = /^region:(.+)$/.exec(founding?.siteGroup ?? '')?.[1];
  if (!region) return fail(label, `the town is not a region: ${founding?.siteGroup}`);
  const claim = st0.claim;
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `module-town-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  // the live catalog, the player's own gate (no dev source): crop_farm@1 certified on the pinned Architect
  await cmd('/steward dev modules {}');
  // the sign: 16 wheat seeds carried, in the town
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  const offer = await moduleOffer(id);
  if (!offer) return fail(`${label} offer`, `no module.${MODULE} proposal within 90 s`);
  const farmToo = settlements().find((x) => x.id === id)?.proposals?.open?.some((p) => p.key === 'farm');
  if (offer.module?.moduleId === MODULE && offer.module.params?.width === 9 && offer.module.params?.depth === 9 && offer.module.bound == null && /You carry wheat seeds/.test(offer.why)
    && /a day once it's going/.test(offer.why) && !farmToo) {
    ok(`${label} offer`, `${offer.title}: ${offer.why.slice(0, 160)} (9x9 for 16 seeds, the measured rate; no decorative farm beside it)`);
  } else return fail(`${label} offer`, JSON.stringify(offer).slice(0, 300));
  // asked for in talk while it waits: one module offer, coalesced by module identity
  const ask = { reply: 'A working field: I have put it in the inbox.', intent: 'building', building: { role: 'farm', type: 'farm', footprint: 'L', landmark: false },
    module: { id: MODULE, params: { crop: 'wheat' } } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
  from = logSize();
  await cmd(`/steward talk ${id} we need a farm that grows food`);
  const coalesced = await waitLog(from, /waits in the inbox already/, 60_000);
  const opens = settlements().find((x) => x.id === id)?.proposals?.open ?? [];
  if (coalesced && opens.filter((p) => p.module?.moduleId === MODULE).length === 1) ok(`${label} talk coalesced`, coalesced[0].slice(0, 120));
  else fail(`${label} talk coalesced`, `said ${!!coalesced}; open ${opens.map((p) => p.key).join(', ')}`);
  // accepted: a growth whose lot is the catalog's variant, $0
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  from = logSize();
  const accepted = await cmd(`/steward proposals ${id} accept module.${MODULE}`);
  const planned = await waitLog(from, /The town grows: Architect finds room[^\n]*/, 120_000);
  const grew = await buildThrough(id, from, label);
  if (!grew) return;
  const said = logSince(from);
  const g = await growthOf(id);
  const mods = await moduleSites(g.op);
  const noDesign = !/Designing|massings|Style bible/.test(said);
  const sha = JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'module.json'), 'utf8')).programSha;
  if (planned && g.m && g.m[1] === region && g.rev && mods.length === 1 && mods[0].key === `${MODULE}@1` && sha.startsWith(mods[0].sha) && mods[0].params.width === 9 && noDesign) {
    ok(label, `${accepted.slice(0, 80)}; revision ${g.m[2]} of ${region} (${g.rev.state}); lot ${mods[0].sid} = ${mods[0].blueprint} (${mods[0].key}, ${JSON.stringify(mods[0].params)}); no design`);
  } else return fail(label, `planned ${!!planned}; entry ${g.op?.siteGroup}; revision ${JSON.stringify(g.rev)?.slice(0, 160)}; module sites ${JSON.stringify(mods)}; no design ${noDesign}`);
  const keyed = new RegExp(`module ${id} lot (\\S+): (\\S+) under steward\\.b\\d+\\.module\\.\\S+`).exec(logSince(from));
  if (keyed) ok(`${label} binding`, `${keyed[1]} -> ${keyed[2]}, made under its lot key`);
  else fail(`${label} binding`, 'no "module ... under steward.<build>.module.<lot>" line');
  const proposalsAfter = settlements().find((x) => x.id === id)?.proposals ?? {};
  if ((proposalsAfter.accepted ?? []).includes(`module.${MODULE}`) && !(proposalsAfter.open ?? []).some((p) => p.module)) ok(`${label} accepted`, 'the offer left the inbox for the accepted');
  else fail(`${label} accepted`, JSON.stringify(proposalsAfter).slice(0, 200));
  // asked again in talk once it stands: no second module; the decorative farm as its own priced proposal, said
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
  from = logSize();
  await cmd(`/steward talk ${id} another farm please`);
  let deco = null;
  for (let i = 0; i < 60 && !deco; i++) {
    await sleep(1000);
    deco = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_') && !p.module) ?? null;
  }
  if (deco && /can't go here \(one stands already\)/.test(deco.why) && /about \$\d+/.test(deco.why)) ok(`${label} decorative`, deco.why.slice(0, 160));
  else fail(`${label} decorative`, JSON.stringify(deco)?.slice(0, 200));
  if (deco) await cmd(`/steward proposals ${id} decline ${deco.key}`);
  // (MODULE-TYPE, Noah 11-20 "Never as plain buildings") asked in the module's own type with no module named: asked of the module, which stands, so
  // it is left out and said; nothing of that type waits in the inbox, nothing priced
  const plainAsk = { reply: 'A crop farm: drawn up, it waits in the inbox.', intent: 'building', building: { role: 'crop farm', type: MODULE, footprint: 'L', landmark: false } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(plainAsk)}`);
  from = logSize();
  await cmd(`/steward talk ${id} build me a crop farm`);
  const plainSaid = await waitLog(from, /A working [^\n]*I won't draw one up for the inbox: [^\n]*never design one as an ordinary building/, 60_000);
  const plainOpen = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).filter((p) => p.building?.type === MODULE && !p.module);
  if (plainSaid && /can't go here: one stands already/.test(plainSaid[0]) && plainOpen.length === 0) ok(`${label} plain type`, plainSaid[0].slice(0, 200));
  else fail(`${label} plain type`, `said ${plainSaid?.[0]?.slice(0, 160)}; plain proposals of ${MODULE} open: ${plainOpen.map((p) => p.key).join(', ')}`);
  // undone: the revision goes, the ground as before the growth
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const v2 = await dev.request('dev.region.state', { region }).catch(() => null);
  const after = v2?.view ?? v2 ?? {};
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  const undone = (after.revisions ?? []).find((r) => String(r.rid) === g.m[2]);
  if (last?.kind === 'PROJECT_REMOVED' && undone?.state === 'UNDONE' && off.length === 0) ok(`${label} undo`, `${last.text}; revision ${g.m[2]} UNDONE, the ground as before the growth`);
  else fail(`${label} undo`, `last ${last?.kind}; revision ${undone?.state}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}`);
  await cmd('/steward dev modules {}');
}

/** One `/steward dev module` request (M4's hooks: containers, putItems, clearContainers); its answer from <gameDir>/steward-modules/<label>.json. */
let nDevModule = 0;
async function devModule(r, ms = 120_000) {
  const lab = `e2e_${RUN_TAG}_${++nDevModule}`;
  const f = path.join(GAME, 'steward-modules', `${lab}.json`);
  // (E2E-DISK-3 P2) the answer's name is this run's before the request: an empty placeholder made exclusively, which the mod writes over
  const claim = claimAnswerFile(f);
  if (claim) { console.log(`dev module ${lab}: ${claim}`); return null; }
  try {
    await cmd(`/steward dev module ${lab} ${JSON.stringify(r)}`);
    for (let t = 0; t < ms / 200; t++) {
      try { const o = JSON.parse(fs.readFileSync(f, 'utf8')); fs.rmSync(f, { force: true }); return o; } catch { /* the placeholder, or still being written */ }
      await sleep(200);
    }
  } catch (e) {
    try { if (fs.readFileSync(f, 'utf8') === '') fs.rmSync(f, { force: true }); } catch {}
    throw e;
  }
  // no answer: this run's placeholder goes (a half-written answer stays, for a look)
  try { if (fs.readFileSync(f, 'utf8') === '') fs.rmSync(f, { force: true }); } catch {}
  return null;
}

/**
 * (M5-HARD) The ground before a build, for the undo's world audit: the claim and 16 around it, y 20..240, snapped to a file (dev.region.hash snap).
 * -> { box, file } or { box, error }.
 */
async function snapBeforeBuild(claim, tag) {
  const box = [claim.centerX - claim.radius - 16, 20, claim.centerZ - claim.radius - 16, claim.centerX + claim.radius + 16, 240, claim.centerZ + claim.radius + 16];
  const file = path.join(ROOT, 'artifacts', 'e2e', `${tag}.snap.gz`);
  return dev.call('dev.region.hash', { box, mode: 'snap', file }, { timeoutMs: 1_800_000 }).then(() => ({ box, file }), (e) => ({ box, error: String(e?.message ?? e) }));
}

/**
 * (M5-HARD) The undo's world audit (tools/lib/undo-audit.mjs): every site and tile the build added gone (the ledger's hidden tiles too), and every
 * cell of their boxes as in the snapshot before the build, the crate cells left out; only growth and grazed are the world's doing. `start`, `built`,
 * `undone`: the ledgers before the build, once built and after the undo.
 */
async function undoWorldAudit(lbl, snap, { start, built, undone, requireTiles = true }) {
  const exclude = crateBoxes(start, built, undone);
  const diff = snap?.error ? null : await dev.call('dev.region.hash', { box: snap.box, mode: 'diff', file: snap.file, exclude, limit: 1_000_000 }, { timeoutMs: 1_800_000 })
    .catch((e) => ({ error: String(e?.message ?? e) }));
  // (HARNESS-T) the unchanged neighbours of new cane, kelp or vine cells in the boxes, read now (unchanged: as before the build), so the audit can
  // tell growth from a root of its kind from a plant the build left; a cell not read (unloaded, past the bound) is no root, so it fails
  const lookup = {};
  const probes = diff?.list ? rootProbes(diff, addedBoxes(start, built)) : [];
  for (const pr of probes.slice(0, 600)) {
    const [x, y, z] = pr.pos.split(',');
    for (const id of pr.ids) {
      const r = checkCommand(await dev.request('dev.command', { cmd: `/execute if block ${x} ${y} ${z} ${id}` }).catch(() => null), { allowFail: true });
      if (r?.success === true) { lookup[pr.pos] = id; break; }
    }
  }
  const a = judgeUndoWorld({ start, built, undone, diff, snapBox: snap?.box, exclude, requireTiles, lookup });
  const words = [auditWords(a), probes.length > 600 ? `${probes.length - 600} root probe(s) past the bound of 600 not read` : ''].filter(Boolean).join('; ');
  if (!words) {
    ok(lbl, `the ${a.added} sites the build added (${a.tiles} of them region tiles) gone; their ${a.boxes} boxes as before the build (${diff.cells} cells compared, `
      + `${exclude.length} crate cells left out; in the boxes ${JSON.stringify(a.classes)}, allowed ${ALLOWED_CLASSES.join(', ')}; outside them ${a.outside.count} `
      + `${JSON.stringify(a.outside.classes)})`);
  } else fail(lbl, `${words}${snap?.error ? `; the snapshot failed: ${snap.error}` : ''}${diff?.error ? `; the diff failed: ${diff.error}` : ''}`);
  return a;
}

/** A placed site's box as [x0, y0, z0, x1, y1, z1] (Architect's dev.sites.state), or null. */
async function siteBox(sid) {
  const r = await dev.request('dev.sites.state', {}).catch(() => null);
  const all = [...(r?.sites ?? r?.placed ?? []), ...(Array.isArray(r) ? r : [])];
  const v = all.find((x) => x.id === sid || x.siteId === sid);
  const b = v?.box;
  if (!b) return null;
  return Array.isArray(b) ? b : [b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ];
}

/**
 * The sorting hall (M4b, docs/MEASURE-M4.md 12): a V town built at once, the player at the Nether tier carrying 12 kinds (5 filter items) →
 * storage_hall@2's sorting hall offered (4 slots, the most-held filter items, the slab warning); one slot's item changed with /steward hall items;
 * accepted → a growth whose filter hoppers are filled (41 + 4) at $0; /steward hall lists the slots; a short mix sorts; cargo refuses the undo, said;
 * emptied (the fill stays: it is ours), undone, the ground as before. Until @2 is certified the dev source offers it under a measuring gate.
 */
/** The newest version of a catalog module, certified or not (ModuleCatalog.newest: the one the gate judges and offers, or refuses). */
function catalogNewest(id) {
  const vs = fs.readdirSync(path.join(ROOT, 'modules', id)).filter((d) => /^\d+$/.test(d)).map(Number);
  return vs.length ? Math.max(...vs) : null;
}

/** The newest version of a catalog module whose measured.json certifies it (result pass). */
function newestCertified(id) {
  const dir = path.join(ROOT, 'modules', id);
  const vs = fs.readdirSync(dir).filter((d) => /^\d+$/.test(d)).map(Number).sort((a, b) => b - a);
  for (const v of vs) {
    const f = path.join(dir, String(v), 'measured.json');
    if (fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).result === 'pass') return v;
  }
  return null;
}

/** The sorting hall's flow, its Nether-tier grant taken back on every way out (the flows after it share the player). */
async function moduleHallSortFlow() {
  try {
    return await moduleHallSortFlowBody();
  } finally {
    // (HARNESS-T) its measuring source (an uncertified hall) put back to the live catalog on every exit, early returns included
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/advancement revoke @p until minecraft:story/enter_the_nether').catch(() => null);
  }
}

async function moduleHallSortFlowBody() {
  const label = 'module hall sort';
  const HALL = 'storage_hall';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 81000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Sorting Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet that keeps its stores sorted`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  const town = await buildThrough(id, from, `${label} town`);
  if (!town) return;
  const st0 = settlements().find((x) => x.id === id);
  const region = /^region:(.+)$/.exec((st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1];
  if (!region) return fail(label, 'the town is not a region');
  const claim = st0.claim;
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `module-hall-sort-town-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  // @2 under its measuring gate until it is certified; then the live catalog
  const certFile = path.join(ROOT, 'modules', HALL, '2', 'measured.json');
  const cert = fs.existsSync(certFile) ? JSON.parse(fs.readFileSync(certFile, 'utf8')) : {};
  if (cert.result === 'pass') await cmd('/steward dev modules {}');
  else await cmd(`/steward dev modules ${JSON.stringify({ dir: path.join(ROOT, 'modules'), id: HALL, measuring: true })}`);
  await cmd('/advancement grant @p until minecraft:story/enter_the_nether');
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
  const kinds = [['cobblestone', 64 * 5], ['iron_ingot', 64 * 4], ['wheat', 64 * 3], ['oak_log', 64 * 2], ['coal', 64], ['dirt', 1], ['oak_planks', 1], ['torch', 1], ['bread', 1], ['apple', 1], ['stick', 1], ['glass', 1]];
  for (const [k, c] of kinds) await cmd(`/give @p minecraft:${k} ${c}`);
  let offer = null;
  for (let i = 0; i < 90 && !offer; i++) {
    await sleep(1000);
    offer = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.key === `module.${HALL}`) ?? null;
  }
  if (!offer) return fail(`${label} offer`, `no module.${HALL} proposal within 90 s`);
  const P = offer.module?.params ?? {};
  if (offer.module?.version === 2 && P.slots === 4 && P.item1 === 'cobblestone' && P.item4 === 'oak_log' && /4 slots for cobblestone, iron ingot, wheat, oak log/.test(offer.why)
    && /Never put petrified oak slabs in it/.test(offer.why)) ok(`${label} offer`, offer.why.slice(0, 220));
  else return fail(`${label} offer`, JSON.stringify(offer).slice(0, 400));
  // the player changes slot 4 to coal
  const changed = await cmd(`/steward hall ${id} items 4=coal`);
  const o2 = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.key === `module.${HALL}`);
  if (/now sorts slot 1 cobblestone, slot 2 iron ingot, slot 3 wheat, slot 4 coal/.test(changed) && o2?.module?.params?.item4 === 'coal' && /coal/.test(o2.why)) ok(`${label} items`, changed.slice(0, 160));
  else return fail(`${label} items`, `${changed}; ${JSON.stringify(o2?.module?.params)}`);
  const bad = await cmd(`/steward hall ${id} items 2=cobblestone`);
  if (/repeats/.test(bad)) ok(`${label} items refused`, bad.slice(0, 120));
  else fail(`${label} items refused`, bad);
  await cmd('/clear @p');
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept module.${HALL}`);
  const grew = await buildThrough(id, from, label);
  if (!grew) return;
  const g = await growthOf(id);
  const mods = await moduleSites(g.op);
  if (g.m && g.m[1] === region && mods.length === 1 && mods[0].key === `${HALL}@2` && mods[0].params.slots === 4 && mods[0].params.item4 === 'coal') ok(label, `revision ${g.m[2]} of ${region}; lot ${mods[0].sid} = ${mods[0].blueprint} (${JSON.stringify(mods[0].params).slice(0, 120)})`);
  else return fail(label, `entry ${g.op?.siteGroup}; module sites ${JSON.stringify(mods).slice(0, 300)}`);
  const fk = await dev.request('dev.fk.state', { site: mods[0].sid }).catch(() => null);
  const holds = (fk?.containers ?? []).map((c) => c.holds);
  const want = ['cobblestone', 'iron_ingot', 'wheat', 'coal'];
  if (fk?.phase === 'UNLOCKED' && holds.length === 4 && holds.every((m, u) => m?.[`minecraft:${want[u]}`] === 41 && m?.['minecraft:petrified_oak_slab'] === 4)) ok(`${label} fill`, `UNLOCKED; every filter hopper 41 + 4 slabs`);
  else fail(`${label} fill`, JSON.stringify(fk).slice(0, 300));
  const listed = await cmd(`/steward hall ${id}`);
  if (/slot 1 cobblestone, slot 2 iron ingot, slot 3 wheat, slot 4 coal/.test(listed) && /the input chest at/.test(listed) && /overflow at/.test(listed)) ok(`${label} slots`, listed.slice(0, 220));
  else fail(`${label} slots`, listed);
  // a short mix into the input chest: 64 cobblestone, 64 coal, 64 dirt; then (batch-074 review) each where it belongs: the input and the line
  // drained, slot 1's chest and output hopper hold the 64 cobblestone, slot 4's the 64 coal, slots 2 and 3 nothing, the overflow the 64 dirt, every
  // filter hopper as filled (judged on the cells the hall declares, tools/lib/hall-sort.mjs; polled until drained, at most 4 min)
  const sb = await siteBox(mods[0].sid);
  const cs0 = await devModule({ op: 'containers', box: sb });
  const input = /the input chest at (-?\d+), (-?\d+), (-?\d+)/.exec(listed)?.slice(1).map(Number);
  const hc = await devModule({ op: 'hallCargo', owner: `steward_mc:settlement/${id}`, message: '', site: mods[0].sid });
  const fed = { 'minecraft:cobblestone': 64, 'minecraft:coal': 64, 'minecraft:dirt': 64 };
  const sortItems = want.map((k) => `minecraft:${k}`);
  await devModule({ op: 'putItems', at: input, stacks: Object.entries(fed).map(([k, count], slot) => ({ slot, id: k, count })) });
  let cs1 = null, judged = null;
  for (let t = 0; t < 240 && !(judged?.drained && judged.ok); t += 5) {
    await sleep(5000);
    cs1 = await devModule({ op: 'containers', box: sb });
    judged = judgeSort({ cells: hc?.cells, before: cs0, after: cs1, fed, items: sortItems });
  }
  const conserved = Object.entries(fed).every(([k, n]) => (cs1?.totals?.[k] ?? 0) - (cs0?.totals?.[k] ?? 0) === n);
  if (judged?.ok && conserved) ok(`${label} sorts`, `192 items in: the input and the line drained, 64 cobblestone in slot 1, 64 coal in slot 4, 64 dirt in the overflow; the filters as filled`);
  else fail(`${label} sorts`, `${(judged?.why ?? ['no cells']).join('; ').slice(0, 300)}; conserved ${conserved}`);
  // the undo: refused while the hall holds the player's items, said; emptied (its fill stays: it is ours), undone, the ground as before
  from = logSize();
  const said = await cmd(`/steward undo ${id}`);
  await sleep(4000);
  const words = `${said}\n${logSince(from)}`.match(/the storage hall still holds [^\n]*/);
  if (words) ok(`${label} undo refused`, words[0].slice(0, 200));
  else return fail(`${label} undo refused`, `${said} ${logSince(from).slice(-300)}`);
  // emptied: every container but the filter hoppers (the ones holding the provided slabs: their fill is ours); the last item each slot let
  // through waits in its output hopper, the player's, taken too
  const cs2 = await devModule({ op: 'containers', box: sb });
  for (const c of cs2?.containers ?? []) if (!c.slots.some(([, k]) => k === 'minecraft:petrified_oak_slab')) await devModule({ op: 'clearContainers', box: [...c.at, ...c.at] });
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const v2 = await dev.request('dev.region.state', { region }).catch(() => null);
  const undone = ((v2?.view ?? v2 ?? {}).revisions ?? []).find((r) => String(r.rid) === g.m[2]);
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  const slabs = await dev.request('dev.fk.slabs', { pos: input }).catch(() => ({}));
  if (last?.kind === 'PROJECT_REMOVED' && undone?.state === 'UNDONE' && off.length === 0 && (slabs.entities ?? 0) === 0 && (slabs.player ?? 0) === 0) ok(`${label} undo`, `${last.text}; revision ${g.m[2]} UNDONE, the ground as before; no slab loose`);
  else fail(`${label} undo`, `last ${last?.kind}; revision ${undone?.state}; ${off.length} cell(s) differ; slabs ${JSON.stringify(slabs)}`);
  await cmd('/steward dev modules {}');
}

/**
 * The storage hall's flow (M4, docs/MEASURE-M4.md 2; the live catalog's certified storage_hall@1, the plain hall): a V town built at once; 12 kinds
 * of items carried → the hall offered by its rule (bulk from the stacks held); accepted → a growth whose lot is the catalog's variant, at $0;
 * cargo in its input chest → the undo refused and said with the count (Q3); emptied → undone, the ground as before the growth.
 */
async function moduleHallFlow() {
  const label = 'module hall';
  const HALL = 'storage_hall';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 75000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Hall Hamlet';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little hamlet with a lot of stores`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  const town = await buildThrough(id, from, `${label} town`);
  if (!town) return;
  const st0 = settlements().find((x) => x.id === id);
  const region = /^region:(.+)$/.exec((st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1];
  if (!region) return fail(label, 'the town is not a region');
  const claim = st0.claim;
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `module-hall-town-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  await cmd('/steward dev modules {}');
  // the sign: 12 kinds of items carried (64 each: 12 stacks, so the fewest bulk chests, 2)
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
  const kinds = ['cobblestone', 'dirt', 'oak_planks', 'oak_log', 'sand', 'gravel', 'andesite', 'granite', 'diorite', 'coal', 'iron_ingot', 'wheat'];
  for (const k of kinds) await cmd(`/give @p minecraft:${k} 64`);
  let offer = null;
  for (let i = 0; i < 90 && !offer; i++) {
    await sleep(1000);
    offer = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.key === `module.${HALL}`) ?? null;
  }
  if (!offer) return fail(`${label} offer`, `no module.${HALL} proposal within 90 s`);
  if (offer.module?.moduleId === HALL && offer.module.params?.slots === 0 && offer.module.params?.bulk === 2 && offer.module.bound == null
    && /Your stores are getting mixed: 12 kinds of items/.test(offer.why) && /2 double chests and an input chest by the door/.test(offer.why) && /they could be lost/.test(offer.why)) ok(`${label} offer`, offer.why.slice(0, 200));
  else return fail(`${label} offer`, JSON.stringify(offer).slice(0, 300));
  await cmd('/clear @p');
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept module.${HALL}`);
  const grew = await buildThrough(id, from, label);
  if (!grew) return;
  const g = await growthOf(id);
  const mods = await moduleSites(g.op);
  // the catalog's newest certified hall builds the plain hall (M4b: @2's slots 0 branch, unchanged from @1, MEASURE-M4 12.1)
  const v = newestCertified(HALL);
  const sha = JSON.parse(fs.readFileSync(path.join(ROOT, 'modules', HALL, String(v), 'module.json'), 'utf8')).programSha;
  const noDesign = !/Designing|massings|Style bible/.test(logSince(from));
  if (g.m && g.m[1] === region && mods.length === 1 && mods[0].key === `${HALL}@${v}` && sha.startsWith(mods[0].sha) && mods[0].params.bulk === 2 && (mods[0].params.slots ?? 0) === 0 && noDesign)
    ok(label, `revision ${g.m[2]} of ${region} (${g.rev?.state}); lot ${mods[0].sid} = ${mods[0].blueprint} (${JSON.stringify(mods[0].params)}); no design`);
  else return fail(label, `entry ${g.op?.siteGroup}; module sites ${JSON.stringify(mods)}; no design ${noDesign}`);
  // its containers: 2 double chests (4 halves) and the input chest, all empty
  const sb = await siteBox(mods[0].sid);
  const cs = sb ? await devModule({ op: 'containers', box: sb }) : null;
  const chests = (cs?.containers ?? []).filter((c) => c.block === 'minecraft:chest');
  const input = chests.find((c) => /type=single/.test(c.state));
  if (chests.length === 5 && input && chests.every((c) => c.slots.length === 0)) ok(`${label} chests`, `5 chests in ${mods[0].sid} (the input ${input.at.join(',')} single), empty`);
  else return fail(`${label} chests`, `box ${JSON.stringify(sb)}; ${JSON.stringify(cs)?.slice(0, 300)}`);
  // (M4-L) the hall's declared containers, turned into its box by HallCargo, are exactly the 5 chests standing
  const dc = await devModule({ op: 'hallCargo', owner: `steward_mc:settlement/${id}`, message: '', site: mods[0].sid });
  const key = (a) => a.map((c) => c.join(',')).sort().join(' ');
  if (Array.isArray(dc?.declared) && key(dc.declared) === key(chests.map((c) => c.at))) ok(`${label} declared`, `HallCargo's 5 declared cells are the chests (${dc.declared[0].join(',')} the input)`);
  else return fail(`${label} declared`, `declared ${JSON.stringify(dc?.declared)}; chests ${JSON.stringify(chests.map((c) => c.at))}`);
  // cargo: the undo is refused and said with the count (Q3), nothing changes
  await devModule({ op: 'putItems', at: input.at, stacks: [{ slot: 0, id: 'minecraft:cobblestone', count: 64 }, { slot: 1, id: 'minecraft:iron_ingot', count: 10 }] });
  from = logSize();
  const undoSaid = await cmd(`/steward undo ${id}`);
  await sleep(5000);
  const said = `${undoSaid}\n${logSince(from)}`.match(/the storage hall still holds 74 items in 1 chest; empty it first[^\n]*/);
  const still = await devModule({ op: 'containers', box: sb });
  const kept = (still?.totals ?? {})['minecraft:cobblestone'] === 64 && (still?.totals ?? {})['minecraft:iron_ingot'] === 10;
  const last0 = settlements().find((x) => x.id === id)?.log.at(-1);
  if (said && kept && last0?.kind !== 'PROJECT_REMOVED') ok(`${label} undo refused`, said[0].slice(0, 200));
  else return fail(`${label} undo refused`, `said ${!!said}; kept ${kept}; last ${last0?.kind}; ${undoSaid} ${logSince(from).slice(-300)}`);
  // (M4-L) a barrel a player stands in the lot (on the input chest) is not one of the hall's chests: said apart; alone, it still refuses the undo
  const bar = [input.at[0], input.at[1] + 1, input.at[2]];
  await cmd(`/setblock ${bar.join(' ')} minecraft:barrel`);
  await devModule({ op: 'putItems', at: bar, stacks: [{ slot: 0, id: 'minecraft:dirt', count: 12 }] });
  for (const [lbl, re] of [
    ['with a barrel', /the storage hall still holds 74 items in 1 chest, and 12 items in 1 other container that is not the hall's; empty them first[^\n]*/],
    ['a barrel alone', /the storage hall's lot still holds 12 items in 1 other container that is not the hall's; empty it first[^\n]*/],
  ]) {
    // the hall's chests emptied, the barrel left holding
    if (lbl === 'a barrel alone') await devModule({ op: 'clearContainers', box: [...input.at, ...input.at] });
    from = logSize();
    const u = await cmd(`/steward undo ${id}`);
    await sleep(5000);
    const m = `${u}\n${logSince(from)}`.match(re);
    const lastB = settlements().find((x) => x.id === id)?.log.at(-1);
    if (m && lastB?.kind !== 'PROJECT_REMOVED') ok(`${label} undo refused ${lbl}`, m[0].slice(0, 200));
    else return fail(`${label} undo refused ${lbl}`, `last ${lastB?.kind}; ${u} ${logSince(from).slice(-300)}`);
  }
  await devModule({ op: 'clearContainers', box: sb });
  await cmd(`/setblock ${bar.join(' ')} minecraft:air`);
  // emptied: undone, the ground as before the growth
  await devModule({ op: 'clearContainers', box: sb });
  from = logSize();
  await cmd(`/steward undo ${id}`);
  let last = null;
  for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
    await sleep(1000);
    last = settlements().find((x) => x.id === id)?.log.at(-1);
  }
  const v2 = await dev.request('dev.region.state', { region }).catch(() => null);
  const undone = ((v2?.view ?? v2 ?? {}).revisions ?? []).find((r) => String(r.rid) === g.m[2]);
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  if (last?.kind === 'PROJECT_REMOVED' && undone?.state === 'UNDONE' && off.length === 0) ok(`${label} undo`, `${last.text}; revision ${g.m[2]} UNDONE, the ground as before the growth`);
  else fail(`${label} undo`, `last ${last?.kind}; revision ${undone?.state}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}`);
}

/**
 * The storage hall in survival (M4): a Supplied town built from its stockpile; 12 kinds of items in the stockpile → the plain hall offered with its
 * measured bound (the live catalog's storage_hall@1); accepted with the bound stocked twice → built from materials (an inexact quote approved once);
 * consumed equals the quote; undone emptied, refunding exactly what it consumed, once.
 */
async function moduleHallSurvivalFlow() {
  const label = 'module hall survival';
  const HALL = 'storage_hall';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false;
  let feeder = null;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 78000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Hall Supply';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town that keeps its stores`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
    await away();
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? JSON.parse(m[1]) : null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (!feeding) continue;
        const sp = await ledger().catch(() => null);
        if (sp && Object.keys(sp.need ?? {}).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      }
    })();
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    const town = await buildThrough(id, from, `${label} town`, false, null, 1_200_000);
    if (!town) return;
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const st0 = settlements().find((x) => x.id === id);
    const region = /^region:(.+)$/.exec((st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1];
    if (!region) return fail(label, 'the town is not a region');
    ok(`${label} town`, `${region} built from the stockpile (${town.placed} buildings)`);
    // (LIFT-S) the live catalog, or @1 under a measuring gate until the pin's smoke carry certifies it on this Architect
    await cmd(modulesCertified() ? '/steward dev modules {}' : `/steward dev modules ${JSON.stringify({ dir: path.join(ROOT, 'modules'), id: HALL, measuring: true })}`);
    // the sign: 12 kinds; then the offer's bound, stocked twice
    const kinds = ['cobblestone', 'dirt', 'oak_planks', 'oak_log', 'sand', 'gravel', 'andesite', 'granite', 'diorite', 'coal', 'iron_ingot', 'wheat'];
    // (carried: the stockpile takes only what its targets owe, so the 12 kinds go in the player's inventory, which the sign reads too)
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    for (const k of kinds) await cmd(`/give @p minecraft:${k} 64`);
    let offer = null;
    for (let i = 0; i < 90 && !offer; i++) {
      await sleep(1000);
      offer = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.key === `module.${HALL}`) ?? null;
    }
    if (!offer) return fail(`${label} offer`, `no module.${HALL} proposal within 90 s`);
    const bound = offer.module?.bound ?? null;
    if (offer.module?.params?.slots === 0 && bound && Object.keys(bound).length && /at most/.test(offer.why) && /Your stores are getting mixed/.test(offer.why) && /they could be lost/.test(offer.why)) ok(`${label} offer`, offer.why.slice(0, 220));
    else return fail(`${label} offer`, JSON.stringify(offer).slice(0, 300));
    let hallKey = `module.${HALL}`;
    let snap = null;
    // (M4-L) a cancel at a real partial point: accepted with half the bound stocked and no feeder, so the build draws what it can and waits; undone
    // there (Architect's RU through Steward's undo), it gives back exactly what it drew, once. Then asked again in talk for the full round below.
    {
      const lbl = `${label} cancel part way`;
      const tot = (m) => Object.values(m ?? {}).reduce((a, b) => a + b, 0);
      const diff = (a, b) => Object.fromEntries(Object.entries(plusItems(a, Object.fromEntries(Object.entries(b ?? {}).map(([k, v]) => [k, -v])))).filter(([, v]) => v));
      await cmd('/clear @p');
      const spC0 = await ledger();
      await away();
      // (M5-HARD, GPT review P1) the ground before either hall, for both undos' world audits: a leftover of the cancel would otherwise be the
      // second round's baseline
      snap = await snapBeforeBuild(claim, `module-hall-before-${id}`);
      from = logSize();
      await cmd(`/steward proposals ${id} accept module.${HALL}`);
      await waitLog(from, new RegExp(`module ${id} quote `), 240_000);
      await sleep(3000);
      if (/Architect can't quote the bill exactly/.test(logSince(from))) await cmd(`/steward approve ${id}`);
      const quotedC = (() => { const m = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`).exec(logSince(from)); return m ? JSON.parse(m[1]) : null; })();
      // fed half of what its sites owe, once (run 1: crates stocked before the accept were not booked to it, so nothing was drawn); drawn as far as
      // the half goes: the draws stop (unchanged 30 s) while it still owes
      let owed = {};
      for (let i = 0; i < 60 && !Object.keys(owed).length; i++) { await sleep(2000); owed = (await ledger())?.need ?? {}; }
      await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(Object.entries(owed).map(([k, n]) => [k, Math.max(1, Math.floor(n / 2))])) }).catch(() => null);
      let drawn = 0, still = 0, spW = null;
      for (let i = 0; i < 160 && still < 6; i++) {
        await sleep(5000);
        spW = await ledger();
        const n = tot(diff(spW?.consumed, spC0?.consumed));
        still = n > 0 && n === drawn && Object.keys(spW?.need ?? {}).length ? still + 1 : 0;
        drawn = n;
      }
      const g = await growthOf(id);
      const tag = g.op?.siteGroup;
      const n0 = removedCount(id);
      from = logSize();
      const said = await cmd(`/steward undo ${id}`);
      let removed = false;
      for (let i = 0; i < 300 && !removed; i++) { await sleep(1000); removed = removedCount(id) > n0; }
      const spU = await ledger();
      await sleep(20_000);
      const spL = await ledger();
      const paidC = diff(spL?.consumed, spC0?.consumed);
      const backC = diff(spL?.returned, spW?.returned);
      const overC = diff(spL?.refundOverflow, spW?.refundOverflow);
      const againC = plusItems(plusItems(diff(spL?.returned, spU?.returned), diff(spL?.consumed, spU?.consumed)), diff(spL?.refundOverflow, spU?.refundOverflow));
      const removedN = removedCount(id) - n0;
      const q = tot(quotedC);
      const part = q > 0 && tot(paidC) >= Math.ceil(q / 4) && tot(paidC) < q;
      const words = `drew ${tot(paidC)} of the quote's ${q} items; back ${tot(backC)}; overflow ${JSON.stringify(overC)}; more ${JSON.stringify(againC)}; ${removedN} removal of ${tag}`;
      if (removed && part && still >= 6 && sameItems(backC, paidC) && !Object.keys(overC).length && !Object.keys(againC).length && removedN === 1)
        ok(lbl, `${words}: the same back, once`);
      else return fail(lbl, `${words}; waiting ${still >= 6}; removed ${removed}; paid ${JSON.stringify(paidC).slice(0, 160)}; back ${JSON.stringify(backC).slice(0, 160)}; ${String(said).slice(0, 120)} ${chatTail(from)}`);
      // (M5-HARD) the part-built hall's sites gone and the ground in their boxes as before it
      await undoWorldAudit(`${lbl} world`, snap, { start: spC0, built: spW, undone: spL, requireTiles: false });
      // asked again in talk (the rules' 20 min cooldown holds a second offer back): the same plain hall
      await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
      for (const k of kinds) await cmd(`/give @p minecraft:${k} 64`);
      const ask = { reply: 'A storage hall: I have put it in the inbox.', intent: 'building', building: { role: 'storage hall', type: 'storage_hall', footprint: 'M', landmark: false },
        module: { id: HALL, params: offer.module.params } };
      await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
      await cmd(`/steward talk ${id} we need a storage hall for our stores`);
      let again = null;
      for (let i = 0; i < 60 && !again; i++) {
        await sleep(1000);
        // asked in talk: keyed asked_<time>_storage_hall, a module offer all the same
        again = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.module?.moduleId === HALL) ?? null;
      }
      if (!again || JSON.stringify(again.module?.params) !== JSON.stringify(offer.module.params) || again.module?.bound == null) return fail(`${lbl} asked again`, `${JSON.stringify(again)?.slice(0, 200)}; ${chatTail(0)}`);
      hallKey = again.key;
    }
    await cmd('/clear @p');
    await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(Object.entries(bound).map(([k, c]) => [k, c * 2 + 16])) });
    const sp0 = await ledger();
    await away();
    from = logSize();
    feeding = true;
    await cmd(`/steward proposals ${id} accept ${hallKey}`);
    await waitLog(from, new RegExp(`module ${id} quote `), 240_000);
    await sleep(3000);
    const past = /The bill came to more than you approved[^\n]*/.exec(logSince(from));
    if (past) return fail(label, `held past its measured bound: ${past[0].slice(0, 300)}`);
    if (/Architect can't quote the bill exactly/.test(logSince(from))) await cmd(`/steward approve ${id}`);
    const grew = await buildThrough(id, from, label, false, null, 1_200_000);
    if (!grew) return;
    for (let i = 0; i < 200; i++) {
      const sp = await ledger();
      if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) break;
      await sleep(3000);
    }
    feeding = false;
    const quoted = (() => { const m = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`).exec(logSince(from)); return m ? JSON.parse(m[1]) : null; })();
    const spB = await ledger();
    const paid = Object.fromEntries(Object.entries(spB?.consumed ?? {}).map(([k, c]) => [k, c - (sp0?.consumed?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const g = await growthOf(id);
    const mods = await moduleSites(g.op);
    const within = quoted && Object.entries(quoted).every(([k, c]) => c <= (bound[k] ?? 0));
    const sameBill = quoted && Object.keys({ ...paid, ...quoted }).every((k) => (paid[k] ?? 0) === (quoted[k] ?? 0));
    if (mods.length === 1 && mods[0].key === `${HALL}@${newestCertified(HALL)}` && within && sameBill) ok(`${label} bill`, `consumed = the quote ${JSON.stringify(quoted).slice(0, 200)}, within the measured bound`);
    else return fail(`${label} bill`, `module sites ${mods.length}; quote ${JSON.stringify(quoted)}; paid ${JSON.stringify(paid)}; within ${within}`);
    // undone emptied: what it consumed comes back, exactly once
    await away();
    from = logSize();
    await cmd(`/steward undo ${id}`);
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(1000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    await sleep(20_000);
    const spR = await ledger();
    const back = Object.fromEntries(Object.entries(spR?.returned ?? {}).map(([k, c]) => [k, c - (spB?.returned?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const exact = Object.keys(paid).length > 0 && Object.entries(paid).every(([k, c]) => back[k] === c) && Object.keys(back).every((k) => paid[k] != null);
    if (last?.kind === 'PROJECT_REMOVED' && exact) ok(`${label} undo refund`, `paid ${JSON.stringify(paid).slice(0, 160)}, returned the same once`);
    else fail(`${label} undo refund`, `last ${last?.kind}; paid ${JSON.stringify(paid)}; returned ${JSON.stringify(back)}`);
    // (M5-HARD) the hall's sites (and any tiles its revision added) gone, the ground in their boxes as before it; the town stands
    await undoWorldAudit(`${label} undo world`, snap, { start: sp0, built: spB, undone: spR, requireTiles: false });
  } finally {
    stop = true;
    await feeder?.catch(() => null);
    // (HARNESS-T) its measuring source (an uncertified hall) put back to the live catalog on every exit, early returns included
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/architect survival off');
    await cmd('/defaultgamemode creative');
  }
}

/**
 * (slice A2L, Architect IG-b) A watered module in a creative street town: a street town (Steward's own street, built at once) is offered crop_farm by
 * its seeds on the ADOPT path; accepted → the town taken on as one region and grown by a revision whose stages end in fluids; the field's irrigation
 * sources stand as water; undone by undoRevision (drained first): no irrigation body left and the ground as before the growth.
 */
async function moduleAdoptFlow() {
  const label = 'module adopt';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 72000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  // Steward's own street for the first build (a street town), then the plan layout for the next addition, as the adopt flow
  await cmd(`/steward dev layout ${id} legacy`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Wet Street Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} an old street town that will farm`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 3 30`);
  const town = await buildThrough(id, from, `${label} town`);
  if (!town) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^region:/.test(founding.siteGroup ?? '')) return fail(label, `not a street town: ${founding?.siteGroup}`);
  await cmd(`/steward dev layout ${id} plan`);
  const claim = settlements().find((x) => x.id === id).claim;
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `module-adopt-${id}.snap.gz`);
  await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
  await cmd('/steward dev modules {}');
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  const offer = await moduleOffer(id);
  if (offer?.module?.moduleId === MODULE && !/watered field yet/.test(offer.why ?? '')) ok(`${label} offer`, `${offer.title}: ${String(offer.why).slice(0, 140)}`);
  else return fail(`${label} offer`, `no module.${MODULE} proposal in the street town: ${JSON.stringify(offer)?.slice(0, 200)}; ${chatTail(0)}`);
  await clearAnimals();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept module.${MODULE}`);
  const grew = await buildThrough(id, from, label);
  if (!grew) return;
  const log1 = settlements().find((x) => x.id === id)?.log ?? [];
  const receipt = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
  const region = receipt?.siteGroup?.slice('region:'.length);
  const g = await growthOf(id);
  const mods = await moduleSites(g.op);
  // (run 4) a revision's bodies are its own live record's, not the region's (dev.fluid.state reads the base: bodies 0): Architect's settle line instead
  const irr = region ? [...logSince(from).matchAll(new RegExp(`Region ${region}: fluid body (\\S+_irr_\\d+_\\d+) (settled)`, 'g'))].map((x) => ({ id: x[1], state: x[2] })) : [];
  const wet = irr.length > 0;
  if (region && g.m && g.m[1] === region && g.rev && mods.length === 1 && mods[0].key === `${MODULE}@1` && wet) {
    ok(label, `adopted as ${region}; revision ${g.m[2]} (${g.rev.state}) holds ${mods[0].sid} (${mods[0].key}); ${irr.length} irrigation source(s) ${irr.map((b) => b.state).join('/')}`);
  } else return fail(label, `region ${region}; entry ${g.op?.siteGroup}; revision ${JSON.stringify(g.rev)?.slice(0, 120)}; module sites ${mods.length}; irrigation ${JSON.stringify(irr).slice(0, 200)}`);
  // undone: drained first, the revision UNDONE, the ground as before the growth
  const last = await undoOnce(id, claim);
  // the water gone with it: the E-flat diff below covers every water cell of the box
  const left = [];
  const undone = ((await regionView(region)).revisions ?? []).find((r) => String(r.rid) === g.m[2]);
  const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap }, { timeoutMs: 1_800_000 });
  const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
  if (last && undone?.state === 'UNDONE' && left.length === 0 && off.length === 0) ok(`${label} undo`, `${last.text}; revision ${g.m[2]} UNDONE, no irrigation left, the ground as before the growth`);
  else fail(`${label} undo`, `removed ${!!last}; revision ${undone?.state}; ${left.length} body(ies) left ${JSON.stringify(left).slice(0, 120)}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}`);
  await cmd('/steward dev modules {}');
}

/**
 * The module's survival flow (MODULES.md section 7, on the fixture): a Supplied town built from its stockpile; the module offered with the bound the dev
 * source gives (a tiny one: 1 dirt); accepted with the stockpile fully stocked → the quote is past the bound: the build holds and asks, nothing consumed;
 * stocked with the whole quote and approved → the bill becomes the bound and the growth is realised from materials at once; undo refused while it is
 * built, then undone with what it consumed refunded exactly once. The mapped round: the measured bound in the town's blocks holds the quote. The
 * waiting round (report only): a lot left waiting for its crop, fed in halves; paid against refunded per item and the wait (S-M5-10, farmland re-lay).
 */
async function moduleSurvivalFlow() {
  const label = 'module survival';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, nudge = null, nudgedAt = 0;
  let feeder = null;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 72000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Module Supply';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town that will farm`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
    await away();
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? JSON.parse(m[1]) : null;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (nudge && Date.now() - nudgedAt > 30_000) {
          const v = await dev.request('dev.region.state', { region: nudge }).catch(() => null);
          const revs = (v?.view ?? v ?? {}).revisions ?? [];
          const head = revs.sort((x, y) => y.rid - x.rid)[0];
          if (head && /^(ACCEPTED|PLACING)$/.test(head.state)) {
            const sp = await ledger().catch(() => null);
            const half = Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, Math.max(1, Math.floor(c / 2))]));
            if (Object.keys(half).length) { await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half }).catch(() => null); nudgedAt = Date.now(); }
          }
        }
        if (!feeding) continue;
        const sp = await ledger().catch(() => null);
        if (sp && Object.keys(sp.need ?? {}).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
      }
    })();
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    const town = await buildThrough(id, from, `${label} town`, false, null, 1_200_000);
    if (!town) return;
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const st0 = settlements().find((x) => x.id === id);
    const region = /^region:(.+)$/.exec((st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1];
    if (!region) return fail(label, 'the town is not a region');
    ok(`${label} town`, `${region} built from the stockpile (${town.placed} buildings)`);
    const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
    const snapPre = path.join(ROOT, 'artifacts', 'e2e', `module-survival-pre-${id}.snap.gz`);
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snapPre }, { timeoutMs: 1_800_000 });
    // the bound the player approves: deliberately tiny (1 dirt), so the quote is past it
    const sides = [9, 18, 27];
    const tiny = sides.flatMap((width) => sides.flatMap((depth) => ['wheat', 'carrots', 'potatoes', 'beetroots'].map((crop) => ({ params: { crop, depth, width }, bom: { 'minecraft:dirt': 1 } }))));
    ok(`${label} source`, await moduleSource(tiny));
    // fully stocked: plenty of what a fenced plot takes (so nothing waits on the stockpile once approved)
    // what crop_farm's measured bound for a wheat 9x9 names in the measured Styles' own blocks (the per-item maximum of its three), and more of each
    const measuredBound = {};
    for (const b of JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'measured.json'), 'utf8')).bounds ?? []) {
      if (b.params.crop !== 'wheat' || b.params.width !== 9 || b.params.depth !== 9) continue;
      for (const [k, n] of Object.entries(b.bom)) measuredBound[k] = Math.max(measuredBound[k] ?? 0, n);
    }
    // twice each item, but the seeds exactly the 9x9's (with the 16 carried, too few for a larger field: the offer stays 9x9)
    const stock = Object.fromEntries(Object.entries(measuredBound).map(([k, n]) => [k, k === 'minecraft:wheat_seeds' ? n : n * 2 + 16]));
    await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: stock });
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    await cmd('/give @p minecraft:wheat_seeds 16');
    const offer = await moduleOffer(id);
    if (!offer) return fail(`${label} offer`, `no module.${MODULE} proposal within 90 s`);
    if (offer.module?.bound?.['minecraft:dirt'] === 1 && offer.module?.params?.width === 9 && offer.module?.params?.depth === 9 && /from the stockpile/.test(offer.why)
      && /at most 1 dirt/.test(offer.why)) ok(`${label} offer`, offer.why.slice(0, 200));
    else return fail(`${label} offer`, JSON.stringify(offer).slice(0, 300));
    const sp0 = await ledger();
    await away();
    from = logSize();
    await cmd(`/steward proposals ${id} accept module.${MODULE}`);
    const held = await waitLog(from, /The bill came to more than you approved[^\n]*/, 240_000);
    await sleep(5000);
    const sp1 = await ledger();
    const same = JSON.stringify(sp1?.consumed ?? {}) === JSON.stringify(sp0?.consumed ?? {});
    const bnow = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id);
    if (held && same && bnow?.state?.phase === 'AWAITING_PLACEMENT_APPROVAL' && !bnow.vRegion) ok(`${label} over the bound`, `${held[0].slice(0, 200)}; nothing consumed, not realised`);
    else return fail(`${label} over the bound`, `held ${!!held}; consumed unchanged ${same}; phase ${bnow?.state?.phase}; region ${bnow?.vRegion}`);
    const whole = /The whole bill: ([^.]*)\./.exec(held[0])?.[1] ?? '';
    // the quote, as logged, against crop_farm's own measured bound (what a player would have approved): within it item by item
    const quoted = (() => { const m = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`).exec(logSince(from)); return m ? JSON.parse(m[1]) : null; })();
    // the bound is per item over the three measured Styles, so only the items no Style dresses compare across styles (this town's Style is none of
    // the three: its fences, lamps and paths are other blocks, and its bill is held for that, as it should be)
    const styleFree = ['minecraft:dirt', 'minecraft:wheat_seeds', 'minecraft:chest', 'minecraft:composter'];
    const pastMeasured = quoted ? styleFree.filter((k) => (quoted[k] ?? 0) > (measuredBound[k] ?? 0)).map((k) => [k, quoted[k], measuredBound[k]]) : null;
    const otherItems = quoted ? Object.keys(quoted).filter((k) => !(k in measuredBound)) : [];
    if (quoted && pastMeasured.length === 0) ok(`${label} measured bound`, `the quote's style-free items are within crop_farm's measured bound (${styleFree.map((k) => `${quoted[k] ?? 0}/${measuredBound[k]}`).join(', ')}); items of this Style the bound doesn't name: ${otherItems.join(', ') || 'none'}`);
    else fail(`${label} measured bound`, `quote ${JSON.stringify(quoted)}; past the measured bound: ${JSON.stringify(pastMeasured)}`);
    // stocked with the whole quote (this town's own fences, lamps and paths, twice; the seeds as they are) before it is approved, and fed in full while
    // placed, so the lot builds at once: its undo refund then measures exactly what it should (a lot left waiting lays its farmland twice: the waiting
    // round below)
    if (!quoted) return fail(label, 'no quote logged to stock the round with');
    await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(Object.entries(quoted).filter(([k]) => k !== 'minecraft:wheat_seeds').map(([k, n]) => [k, n * 2 + 16])) });
    // (QD, Noah's "A: up to N") the held bill shows each terrain item as "up to N" (the quote plus its allowance), every other item exact
    const planOf = new RegExp(`module ${id} quote (\\S+): `).exec(logSince(from))?.[1];
    // (pin-073) the quote's terrain part as logged ("terrain {minecraft:dirt=205}"): since Architect 0.72.0 (QL-b/QL-c) a module growth's shells
    // and verges are always paid, so its quote may name no terrain item and be exact; then every item is shown and capped exactly, no "up to"
    const terrainLogged = new RegExp(`module ${id} quote \\S+: [^\\n]*terrain (\\{[^}]*\\})\\)`).exec(logSince(from))?.[1] ?? null;
    const noTerrain = terrainLogged === '{}';
    if (noTerrain) {
      if (planOf && !/up to /.test(whole)) ok(`${label} up to`, `the quote names no terrain item (terrain {}): every item shown exactly, no "up to": ${whole.slice(0, 160)}`);
      else return fail(`${label} up to`, `plan ${planOf}; terrain {}; whole bill ${whole.slice(0, 300)}`);
    }
    const upDirt = noTerrain ? NaN : Number(/up to (\d+) dirt/.exec(whole)?.[1] ?? NaN);
    const allowance = upDirt - (quoted['minecraft:dirt'] ?? 0);
    if (noTerrain) { /* said above */ } else if (planOf && allowance >= 2) ok(`${label} up to`, `the held bill shows dirt as up to ${upDirt} (quoted ${quoted['minecraft:dirt'] ?? 0}, allowed ${allowance} over): ${whole.slice(0, 160)}`);
    else return fail(`${label} up to`, `plan ${planOf}; whole bill ${whole.slice(0, 300)}`);
    let heldShown = null, upDirt2 = NaN, qPast = quoted;
    const quoteAt = (since) => { const m = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`).exec(logSince(since)); return m ? JSON.parse(m[1]) : null; };
    const delta = (a, b) => Object.fromEntries(Object.keys({ ...a, ...b }).map((k) => [k, (b?.[k] ?? 0) - (a?.[k] ?? 0)]).filter(([, d]) => d !== 0));
    if (noTerrain) {
      heldShown = Object.values(JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id)?.moduleOrders ?? {})[0]?.held ?? null;
      from = logSize();
      feeding = true;
      ok(`${label} drift`, 'report: no terrain item to drift (terrain {}), the drift rounds are skipped');
    } else {
    // the terrain under it drifts while it is held, by kept cells that stand turned to coarse dirt (a realise writes them again, billing a dirt each):
    // past the allowance it is asked again with the new "up to"; then one cell more stays within it and is placed with no further ask
    const tc = await dev.call('dev.ql.terrainCells', { planId: planOf, max: 4096 }, { timeoutMs: 120_000 }).catch((e) => ({ refused: String(e) }));
    const oneDirt = (c) => c.standing && c.loaded && JSON.stringify(c.items ?? {}) === JSON.stringify({ 'minecraft:dirt': 1 });
    const standing = (tc.cells ?? []).filter(oneDirt);
    if (standing.length < allowance + 2) return fail(`${label} drift`, `${standing.length} standing kept cells billing one dirt (need ${allowance + 2}); ${JSON.stringify(tc).slice(0, 200)}`);
    const drift = async (cells) => { for (const c of cells) await cmd(`/setblock ${c.x} ${c.y} ${c.z} minecraft:coarse_dirt`); await sleep(1500); };
    await drift(standing.slice(0, allowance + 1));
    from = logSize();
    feeding = true;
    await cmd(`/steward approve ${id}`);
    const again = await waitLog(from, /The bill came to more than you approved[^\n]*/, 240_000);
    upDirt2 = Number(/up to (\d+) dirt/.exec(again?.[0] ?? '')?.[1] ?? NaN);
    const bAgain = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id);
    // the re-quote moved by exactly the drifted cells, in dirt only
    qPast = quoteAt(from);
    const d2 = qPast ? delta(quoted, qPast) : null;
    if (again && upDirt2 > upDirt && JSON.stringify(d2) === JSON.stringify({ 'minecraft:dirt': allowance + 1 }) && bAgain?.state?.phase === 'AWAITING_PLACEMENT_APPROVAL' && !bAgain.vRegion)
      ok(`${label} past the cap`, `${allowance + 1} dirt cells drifted while held (re-quote ${JSON.stringify(d2)}): asked again, now up to ${upDirt2} dirt (was ${upDirt}); not realised`);
    else return fail(`${label} past the cap`, `asked again ${!!again}; re-quote moved ${JSON.stringify(d2)} (want ${allowance + 1} dirt only); up to ${upDirt2} (was ${upDirt}); phase ${bAgain?.state?.phase}; region ${bAgain?.vRegion}`);
    heldShown = Object.values(bAgain.moduleOrders ?? {})[0]?.held ?? null;
    await drift(standing.slice(allowance + 1, allowance + 2));
    }
    // approved: the bill becomes the bound and the realise's maxBill; realised from materials, fed in full whatever the stockpile still asks for
    // (every 3 s), never left waiting
    from = logSize();
    await cmd(`/steward approve ${id}`);
    const grew = await buildThrough(id, from, label, false, null, 1_200_000);
    feeding = false;
    if (!grew) return;
    let capSent = null;
    {
      const said = logSince(from);
      const third = /The bill came to more than you approved|so I ask first/.test(said);
      const qWithin = quoteAt(from);
      const d3 = qWithin ? delta(qPast, qWithin) : null;
      const capLine = new RegExp(`module ${id} realise \\S+ under \\S+: maxBill \\{([^}]*)\\}`).exec(said);
      capSent = capLine ? Object.fromEntries(capLine[1].split(', ').map((kv) => kv.split('=')).map(([k, n]) => [k, Number(n)])) : null;
      // the maxBill sent is exactly the bill shown at the second hold (saved as held, approved as the bound), item by item
      const same = !!(capSent && heldShown) && Object.keys({ ...capSent, ...heldShown }).every((k) => capSent[k] === heldShown[k]);
      if (noTerrain ? !third && same && (d3 == null || JSON.stringify(d3) === '{}') : !third && same && capSent['minecraft:dirt'] === upDirt2 && JSON.stringify(d3) === JSON.stringify({ 'minecraft:dirt': 1 }))
        ok(`${label} within the cap`, noTerrain ? `placed as approved with no second ask; the realise's maxBill is the approved bill (${JSON.stringify(capSent).slice(0, 200)})` : `one more dirt cell drifted (re-quote ${JSON.stringify(d3)}): placed with no third ask; the realise's maxBill is the approved bill (${JSON.stringify(capSent).slice(0, 200)})`);
      else fail(`${label} within the cap`, `asked a third time ${third}; re-quote moved ${JSON.stringify(d3)} (want 1 dirt); maxBill ${JSON.stringify(capSent)}; shown ${JSON.stringify(heldShown)}; up to ${upDirt2}`);
    }
    const g = await growthOf(id);
    const mods = await moduleSites(g.op);
    const bill = logSince(from).match(/The addition's construction sites stand and are built from the stockpile[^\n]*/);
    const order = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id);
    // from materials: said while its sites wait for the stockpile, or built at once when the stockpile held it all
    const builtNow = /is built: \d+ buildings? placed/.test(logSince(from));
    if (g.m && g.m[1] === region && g.rev && mods.length === 1 && (bill || builtNow)) ok(label, `approved (${whole.slice(0, 100)}); revision ${g.m[2]} realised from materials; lot ${mods[0].sid} = ${mods[0].blueprint}`);
    else return fail(label, `entry ${g.op?.siteGroup}; module sites ${mods.length}; bill said ${!!bill}; build ${order?.state?.phase}`);
    // undo refused while its targets are built, nothing written
    const spW = await ledger();
    from = logSize();
    const refusedSaid = await cmd(`/steward undo ${id}`);
    await sleep(5000);
    const refused = `${refusedSaid}\n${logSince(from)}`.match(/still being built from the stockpile[^\n]*/);
    if (Object.keys(spW?.need ?? {}).length === 0 || refused) ok(`${label} undo while building`, refused ? refused[0].slice(0, 140) : 'built before the undo (nothing waited)');
    else fail(`${label} undo while building`, `${refusedSaid}`);
    // fed until built, then undone: what it consumed comes back, exactly once. Built before the first undo (the stockpile held it all): that undo
    // took it up already, and its refund is measured from just before it (never a second undo, which would take the town)
    let spB = spW;
    if (refused) {
      feeding = true;
      for (let i = 0; i < 300; i++) {
        const sp = await ledger();
        if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) break;
        await sleep(3000);
      }
      feeding = false;
      spB = await ledger();
      await away();
      from = logSize();
      await cmd(`/steward undo ${id}`);
    }
    const paid = Object.fromEntries(Object.entries(spB?.consumed ?? {}).map(([k, c]) => [k, c - (sp0?.consumed?.[k] ?? 0)]).filter(([, c]) => c > 0));
    // (QD) nothing drawn past the maxBill sent: every item paid within it (an item it doesn't name: 0)
    const pastCap = capSent ? Object.entries(paid).filter(([k, c]) => c > (capSent[k] ?? 0)) : null;
    if (sp0 && spB && Object.keys(paid).length && pastCap && pastCap.length === 0) ok(`${label} drawn within the cap`, `paid ${JSON.stringify(paid).slice(0, 200)}, each item within the maxBill sent`);
    else fail(`${label} drawn within the cap`, `ledgers ${!!(sp0 && spB)}; paid ${JSON.stringify(paid)}; maxBill ${JSON.stringify(capSent)}; past it ${JSON.stringify(pastCap)}`);
    let last = null;
    for (let i = 0; i < 300 && last?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(1000);
      last = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    await sleep(20_000);
    const spR = await ledger();
    const back = Object.fromEntries(Object.entries(spR?.returned ?? {}).map(([k, c]) => [k, c - (spB?.returned?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const exact = Object.keys(paid).length > 0 && Object.entries(paid).every(([k, c]) => back[k] === c) && Object.keys(back).every((k) => paid[k] != null);
    const d0 = await dev.call('dev.region.hash', { box, mode: 'diff', file: snapPre }, { timeoutMs: 1_800_000 });
    const off = (d0.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)) && !/crate|barrel|chest/.test(JSON.stringify(x)));
    if (last?.kind === 'PROJECT_REMOVED' && exact) ok(`${label} undo refund`, `paid ${JSON.stringify(paid)}, returned the same once; ${off.length} cell(s) differ outside the crates`);
    else fail(`${label} undo refund`, `last ${last?.kind}; paid ${JSON.stringify(paid)}; returned ${JSON.stringify(back)}`);
    // the measured bound in this town's own blocks (Noah's "a", 2026-11-13): this town's Style is none of the three measured ones, and the
    // live catalog's bound, re-expressed through its bible, is shown at the offer and holds the quote: placed without being asked again
    const lbl = `${label} mapped`;
    ok(`${lbl} source`, await moduleSource());
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    // asked for in talk (a new offer by its sign waits out the 20-minute proposal cooldown; one asked for doesn't): the same offer, the same bound
    const ask = { reply: 'A working field: I have put it in the inbox.', intent: 'building', building: { role: 'farm', type: 'farm', footprint: 'L', landmark: false },
      module: { id: MODULE, params: { crop: 'wheat' } } };
    await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
    await cmd(`/steward talk ${id} we need a farm that grows food`);
    // an offer asked for in talk is keyed asked_<time>_<lot>: found by its module
    let offer2 = null;
    for (let i = 0; i < 90 && !offer2; i++) {
      await sleep(1000);
      offer2 = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.module?.moduleId === MODULE) ?? null;
    }
    if (!offer2) return fail(`${lbl} offer`, `no module.${MODULE} proposal within 90 s of asking for it after the undo`);
    const bound2 = offer2.module?.bound ?? {};
    const own = Object.keys(bound2).filter((k) => !(k in measuredBound));
    const theirs = Object.keys(measuredBound).filter((k) => !(k in bound2));
    // every item of the bound is shown at the offer: what the player approves is the whole of it
    const plain = (k) => k.replace(/^[^:]*:/, '').replaceAll('_', ' ');
    const unshown = Object.entries(bound2).filter(([k, n]) => !new RegExp(`(^|[ ,])${n} ${plain(k)}(,|;| and|\\.|$)`).test(offer2.why)).map(([k]) => k);
    if (offer2.module?.params?.width === 9 && offer2.module?.params?.depth === 9 && Object.keys(bound2).length && own.length && /at most/.test(offer2.why) && !unshown.length)
      ok(`${lbl} offer`, `the bound in the town's blocks: ${JSON.stringify(bound2)} (its own: ${own.join(', ')}; the measured Styles' it doesn't name: ${theirs.join(', ') || 'none'})`);
    else return fail(`${lbl} offer`, `${JSON.stringify(offer2).slice(0, 400)}; items of its own ${own.join(', ')}; not shown ${unshown.join(', ')}`);
    // the inbox shows the whole bill as its own wrapped line (the row cuts the offer's words): a shot for the design check
    await cmd(`/steward ui inbox ${id}`);
    await sleep(1500);
    const inboxShot2 = (await dev.request('dev.screenshot', { name: 'e2e-module-offer-inbox', frames: 5 }, { timeoutMs: 120_000 }).catch(() => ({}))).path ?? '';
    await dev.request('dev.key', { key: 'escape' }).catch(() => null);
    await sleep(800);
    ok(`${lbl} inbox`, `shot ${inboxShot2 || 'none'}`);
    // stocked with the bound (twice, the seeds as they are: the refund put them back), so nothing waits and nothing is heavy
    await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: Object.fromEntries(Object.entries(bound2).filter(([k]) => k !== 'minecraft:wheat_seeds').map(([k, n]) => [k, n * 2 + 16])) });
    const sq0 = await ledger();
    // accepted from the town; away once it is quoted
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    await sleep(3000);
    from = logSize();
    nudge = region;
    await cmd(`/steward proposals ${id} accept ${offer2.key}`);
    await waitLog(from, new RegExp(`module ${id} quote `), 240_000);
    await sleep(3000);
    await away();
    // the mapped bound holds the quote: never "more than you approved". Architect quotes every crop_farm lot inexactly (on 0.64.1 and 0.65.0, in
    // every Style, the measured ones too: "a cell the plan reads is not loaded"), and that alone asks first (M3's rule): approved once, then placed
    // with no second ask
    const pastSaid = /The bill came to more than you approved[^\n]*/.exec(logSince(from));
    if (pastSaid) return fail(lbl, `the quote was held past the mapped bound: ${pastSaid[0].slice(0, 300)}`);
    const inexact = /Architect can't quote the bill exactly \(([^)]*\))[^\n]*/.exec(logSince(from));
    if (inexact) {
      ok(`${lbl} within the bound`, `not past the bound; asked only for Architect's inexact quote (${inexact[1].slice(0, 160)}): approved`);
      await cmd(`/steward approve ${id}`);
    }
    const from2 = logSize();
    const grew2 = await buildThrough(id, from, lbl, false, null, 1_200_000);
    nudge = null;
    const said2 = logSince(from);
    const qline2 = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\}) \\(bound .*?, exact (true|false)`).exec(said2);
    const quoted2 = qline2 ? JSON.parse(qline2[1]) : null;
    const exact2 = qline2?.[2] === 'true';
    const past2 = quoted2 ? Object.entries(quoted2).filter(([k, n]) => n > (bound2[k] ?? 0)) : null;
    const askedAgain = /The bill came to more than you approved|so I ask first|Approve to build it with this bill/.test(logSince(from2));
    const askedFirst = !inexact && /The bill came to more than you approved|so I ask first|Approve to build it with this bill/.test(said2);
    const g2 = await growthOf(id);
    const mods2 = await moduleSites(g2.op);
    if (grew2 && quoted2 && past2.length === 0 && !askedAgain && !askedFirst && g2.m && g2.m[1] === region && mods2.length === 1)
      ok(lbl, `quoted ${JSON.stringify(quoted2)} (exact ${exact2}), within the bound item by item; placed ${inexact ? 'once approved, without being asked again' : 'without being asked'}; revision ${g2.m[2]}, lot ${mods2[0].sid} = ${mods2[0].blueprint}`);
    else return fail(lbl, `grew ${!!grew2}; quote ${JSON.stringify(quoted2)}; past ${JSON.stringify(past2)}; asked again ${askedAgain}; asked first ${askedFirst}; entry ${g2.op?.siteGroup}; module sites ${mods2.length}`);
    // fed until built, then undone: the second growth comes off and what it consumed comes back
    feeding = true;
    for (let i = 0; i < 300; i++) {
      const sp = await ledger();
      if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) break;
      await sleep(3000);
    }
    feeding = false;
    const sqB = await ledger();
    await away();
    await cmd(`/steward undo ${id}`);
    let last2 = null;
    for (let i = 0; i < 300 && last2?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(1000);
      last2 = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    await sleep(20_000);
    const sqR = await ledger();
    const paid2 = Object.fromEntries(Object.entries(sqB?.consumed ?? {}).map(([k, c]) => [k, c - (sq0?.consumed?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const back2 = Object.fromEntries(Object.entries(sqR?.returned ?? {}).map(([k, c]) => [k, c - (sqB?.returned?.[k] ?? 0)]).filter(([, c]) => c > 0));
    // what it paid is what Architect quoted (exactly, for an exact quote; never an item or a count past it), and it all came back, nothing else
    const eq = (a, b) => Object.keys({ ...a, ...b }).every((k) => (a[k] ?? 0) === (b[k] ?? 0));
    const asQuoted2 = exact2 ? eq(paid2, quoted2) : Object.entries(paid2).every(([k, c]) => c <= (quoted2[k] ?? 0));
    const ledgers2 = !!(sq0 && sqB && sqR);
    if (last2?.kind === 'PROJECT_REMOVED' && ledgers2 && Object.keys(paid2).length && asQuoted2 && eq(paid2, back2))
      ok(`${lbl} undo`, `paid ${JSON.stringify(paid2)} (as quoted${exact2 ? ', exactly' : ', within it'}), returned the same once`);
    else fail(`${lbl} undo`, `last ${last2?.kind}; ledgers ${ledgers2}; paid ${JSON.stringify(paid2)}; quote ${JSON.stringify(quoted2)} exact ${exact2}; returned ${JSON.stringify(back2)}`);
    // the waiting round (report only; Noah's "a+b", 2026-11-13): a carrot field with no carrots in the stockpile, so its lot waits and is fed half of
    // what it needs every 30 s. Bare farmland waiting for its crop dries back to dirt and is laid again, past the quote, and the undo doesn't refund the
    // re-laid cells: paid against refunded per item and the wait, never a failure, until Architect answers (S-M5-10, Architect's farmland re-lay)
    const wl = `${label} waiting (report, S-M5-10, Architect's farmland re-lay)`;
    // (E2E-SPEED, docs/SPEED-CUTS.md) report only, so it never fails a batch: about 5 min, run with --full or in the nightly
    if (!fullTier && process.env.E2E_NIGHTLY !== '1') { console.log(`skip ${wl}: report only, --full runs it`); return; }
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    await cmd('/give @p minecraft:carrot 16');
    await cmd(`/steward dev sim_answer talk ${JSON.stringify({ ...ask, module: { id: MODULE, params: { crop: 'carrots' } } })}`);
    await cmd(`/steward talk ${id} we need a field of carrots`);
    let offer3 = null;
    for (let i = 0; i < 90 && !offer3; i++) {
      await sleep(1000);
      offer3 = settlements().find((x) => x.id === id)?.proposals?.open?.find((x) => x.module?.moduleId === MODULE && x.key !== offer2.key) ?? null;
    }
    if (!offer3) { ok(wl, 'not run: no carrot offer within 90 s of asking for it'); return; }
    const sw0 = await ledger();
    await sleep(3000);
    from = logSize();
    nudge = region;
    await cmd(`/steward proposals ${id} accept ${offer3.key}`);
    await waitLog(from, new RegExp(`module ${id} quote `), 240_000);
    await sleep(3000);
    await away();
    const qline3 = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`).exec(logSince(from));
    const quoted3 = qline3 ? JSON.parse(qline3[1]) : null;
    if (/The bill came to more than you approved|so I ask first|Approve to build it with this bill/.test(logSince(from))) await cmd(`/steward approve ${id}`);
    const t3 = Date.now();
    const r3 = results.length;
    const grew3 = await buildThrough(id, from, wl, false, null, 1_200_000);
    // report only: a stall in this round (often load) is recorded, never failed
    for (const r of results.slice(r3)) if (r.check === wl && !r.ok) { r.ok = true; r.note = `report: ${r.why}`; console.log(`ok ${wl} (report: ${r.why})`); }
    let waitedS = null;
    for (let i = 0; grew3 && i < 300; i++) {
      const sp = await ledger();
      if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) { waitedS = Math.round((Date.now() - t3) / 1000); break; }
      await sleep(3000);
    }
    nudge = null;
    const swB = await ledger();
    await away();
    await cmd(`/steward undo ${id}`);
    let last3 = null;
    for (let i = 0; i < 300 && last3?.kind !== 'PROJECT_REMOVED'; i++) {
      await sleep(1000);
      last3 = settlements().find((x) => x.id === id)?.log.at(-1);
    }
    await sleep(20_000);
    const swR = await ledger();
    const paid3 = Object.fromEntries(Object.entries(swB?.consumed ?? {}).map(([k, c]) => [k, c - (sw0?.consumed?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const back3 = Object.fromEntries(Object.entries(swR?.returned ?? {}).map(([k, c]) => [k, c - (swB?.returned?.[k] ?? 0)]).filter(([, c]) => c > 0));
    const short3 = Object.entries(paid3).filter(([k, c]) => (back3[k] ?? 0) !== c).map(([k, c]) => `${k.replace(/^minecraft:/, '')} paid ${c}, refunded ${back3[k] ?? 0}, quoted ${quoted3?.[k] ?? '?'}`);
    ok(wl, `${grew3 ? `waited ${waitedS ?? '>900'} s for materials` : 'not built'}; last ${last3?.kind}; ${short3.length ? `over-charged: ${short3.join('; ')}` : 'refunded what it paid, item for item'}; paid ${JSON.stringify(paid3)}`);
  } finally {
    stop = true;
    if (feeder) await feeder.catch(() => null);
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/architect survival off').catch(() => null);
    await cmd('/defaultgamemode creative').catch(() => null);
  }
}

/**
 * (QD on Architect v0.73.0, BC-c/BC-d; pin-073) A module growth from materials under its revision's own cap, then a plain growth: the cap sent is
 * the revision's alone (dev.bc.cap, `survival.caps.<rid>`); an unclean halt mid-build within it leaves no overshoot, no target held, the cap's
 * draws equal to its charges; a cap set below what was drawn (the constructed overshoot, as Architect's bcc-over) holds the target bill_cap with
 * `nextNeeded` past its need, said in the steward's words; restored, it builds within the cap; then a library growth is sent with no cap and its
 * own rid is uncapped (draws freely), the module rid's cap kept.
 */
async function moduleCapFlow() {
  const label = 'module cap';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false;
  let feeder = null;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 78000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/clear @p');
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Capped Supply';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town that will farm and read`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    await closeScreens();
    await clearAnimals();
    const claim = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
    await away();
    const owner = `steward_mc:settlement/${id}`;
    const ledger = async () => {
      const r = await cmd(`/steward dev stockpile ${id}`);
      const m = r.match(/stockpile \S+ (\{.*\})/);
      return m ? unweathered(JSON.parse(m[1])) : null;
    };
    const feedOnce = async (share = 1) => {
      const sp = await ledger().catch(() => null);
      const part = Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, Math.max(1, Math.floor(c * share))]));
      if (Object.keys(part).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: part }).catch(() => null);
      return part;
    };
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        if (feeding && dev) await feedOnce().catch(() => null);
      }
    })();
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    const town = await buildThrough(id, from, `${label} town`, false, null, 1_200_000);
    if (!town) return;
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const st0 = settlements().find((x) => x.id === id);
    const region = /^region:(.+)$/.exec((st0?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1)?.siteGroup ?? '')?.[1];
    if (!region) return fail(label, 'the town is not a region');
    ok(`${label} town`, `${region} built from the stockpile (${town.placed} buildings)`);
    // (B092-LEFT-2) a failed call ({ok: false}, not thrown) is a refusal too (tools/lib/sculpt-halts.mjs capAnswer)
    const capOf = async (rid) => capAnswer(await dev.request('dev.bc.cap', { region, ...(rid === undefined ? {} : { rid: Number(rid) }) }, { timeoutMs: 30_000 }).catch((e) => ({ refused: String(e) })));
    const same = (a, b) => Object.keys({ ...a, ...b }).every((k) => (a?.[k] ?? 0) === (b?.[k] ?? 0));
    const sum = (o) => Object.values(o ?? {}).reduce((s, v) => s + v, 0);
    const needOf = (t) => Array.isArray(t?.nextNeeded) ? Object.fromEntries(t.nextNeeded.map((x) => [x.item ?? x.id, x.count])) : (t?.nextNeeded ?? {});
    // the module offer on the live catalog's bound in the town's blocks; the seeds only stocked (the 9x9's), so the lot builds from what is fed
    ok(`${label} source`, await moduleSource());
    const measuredBound = {};
    for (const b of JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'measured.json'), 'utf8')).bounds ?? []) {
      if (b.params.crop !== 'wheat' || b.params.width !== 9 || b.params.depth !== 9) continue;
      for (const [k, c] of Object.entries(b.bom)) measuredBound[k] = Math.max(measuredBound[k] ?? 0, c);
    }
    await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: { 'minecraft:wheat_seeds': measuredBound['minecraft:wheat_seeds'] ?? 81 } });
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    await cmd('/give @p minecraft:wheat_seeds 16');
    const offer = await moduleOffer(id);
    if (!offer) return fail(`${label} offer`, `no module.${MODULE} proposal within 90 s`);
    const sp0 = await ledger();
    const ridBefore = Math.max(0, ...((await regionView(region)).revisions ?? []).map((r) => Number(r.rid)));
    await away();
    // (QD-2) the first realise refused at put-down: its maxBill sent with the seeds as 0 (once, /steward dev cap_short), so Architect refuses it
    // (BILL_CAP); the steward quotes again and puts the bill to the player, never realising it on its own; approved, it is realised under a bill
    // never below the bound approved, item by item
    const shortItem = 'minecraft:wheat_seeds';
    const startAt = logSize();
    from = startAt;
    // asked first (an inexact quote, or past the bound): approved once, as shown; then refused at put-down and asked again: approved
    const maxBills = () => [...logSince(startAt).matchAll(new RegExp(`module ${id} realise \\S+ under \\S+: maxBill \\{([^}]*)\\}`, 'g'))]
      .map((m) => Object.fromEntries(m[1].split(', ').map((kv) => kv.split('=')).map(([k, c]) => [k, Number(c)])));
    let refusedAt = null, reasked = null, heldSaved = null;
    // (batch-076 review P2-6) the short cap cleared in a finally, set inside it: an early return, a throw or a lost reply never leaves it armed
    try {
      await cmd(`/steward dev cap_short ${shortItem}`);
      await cmd(`/steward proposals ${id} accept ${offer.key}`);
      for (let i = 0; i < 360; i++) {
        const said = logSince(from);
        if (refusedAt != null && reasked && maxBills().length >= 2) break;
        if (refusedAt == null && new RegExp(`module ${id} realise \\S+ refused at put-down`).test(said)) refusedAt = logSize();
        const ask = /Approve to build it with this bill|so I ask first/.test(said);
        if (ask && refusedAt != null && !reasked) {
          reasked = said.match(/When it was put down, the materials needed went past its (measured|approved) limit\.[^\n]*/)?.[0] ?? null;
          // (E2E-STUB-ORDER) the short cap is cleared by the finally below, so the next module realise on this client is not sent short
          if (!reasked) return fail(`${label} put-down`, `asked again after the refusal without saying why: ${said.split('\n').filter((l) => /CHAT/.test(l)).slice(-3).join(' | ').slice(0, 300)}`);
          for (let j = 0; j < 10 && heldSaved?.state?.phase !== 'AWAITING_PLACEMENT_APPROVAL'; j++) {
            if (j) await sleep(500);
            try { heldSaved = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id) ?? null; } catch { /* mid-write */ }
          }
        }
        // the cursor moves before the approve: what it leads to (a refusal, the re-ask) is never skipped (GPT review of QD-2)
        if (ask) { from = logSize(); await cmd(`/steward approve ${id}`); }
        await sleep(1000);
      }
    } finally {
      await cmd('/steward dev cap_short none').catch(() => null);
    }
    {
      const lbl = `${label} put-down`;
      const sent = maxBills();
      const first = sent[0], second = sent.at(-1);
      const notPlaced = /Not placed yet: the materials needed went past its (measured|approved) limit\. Nothing was taken from the stockpile; I'll ask you again\./.test(logSince(startAt));
      const order = Object.values(heldSaved?.moduleOrders ?? {})[0];
      const atLeast = second && Object.entries(order?.bound ?? {}).every(([k, c]) => (second[k] ?? 0) >= c);
      if (refusedAt != null && notPlaced && reasked && sent.length >= 2 && first?.[shortItem] === 0 && second?.[shortItem] > 0 && atLeast
        && heldSaved?.state?.phase === 'AWAITING_PLACEMENT_APPROVAL' && !heldSaved?.vRegion && order?.held && order?.refused === true)
        ok(lbl, `sent ${shortItem} 0: refused at put-down (BILL_CAP), said "Not placed yet"; asked again "${reasked.slice(0, 120)}" (held and saved still marked refused until approved, not realised); approved: realised under ${JSON.stringify(second).slice(0, 160)}, never below the bound`);
      else return fail(lbl, `refused ${refusedAt != null}; said not placed ${notPlaced}; asked again ${!!reasked}; maxBills ${JSON.stringify(sent).slice(0, 300)}; held save ${JSON.stringify({ phase: heldSaved?.state?.phase, vRegion: heldSaved?.vRegion, order }).slice(0, 400)}`);
    }
    const capSent = maxBills().at(-1) ?? null;
    // (pin-073 batch review, P2) the quote the capped realise was sent under (the steward's log, read before the client restarts): the stockpile's
    // own consumption is checked against it once built, a source apart from Architect's cap record (whose drawn is paid + region charges)
    const quoteLine = [...logSince(startAt).matchAll(new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\}) \\(bound [^\\n]*?exact (true|false)`, 'g'))].at(-1);
    const quoted = quoteLine ? JSON.parse(quoteLine[1]) : null;
    const quotedExact = quoteLine?.[2] === 'true';
    if (!capSent) return fail(`${label} sent`, `no capped realise logged: ${logSince(from).split('\n').filter((l) => /CHAT|module /.test(l)).slice(-4).join(' | ').slice(0, 400)}`);
    // the growth's revision: the region's newest (its history entry is written once it is built, so it is read from the region)
    let rid = null;
    for (let i = 0; i < 120 && rid == null; i++) {
      const revs = (await regionView(region)).revisions ?? [];
      const head = revs.filter((r) => Number(r.rid) > ridBefore).sort((x, y) => y.rid - x.rid)[0];
      if (head) rid = String(head.rid);
      else await sleep(1000);
    }
    if (rid == null) return fail(`${label} sent`, `no new revision of ${region} after the capped realise (revisions past ${ridBefore})`);
    // (BC-d) the cap is this revision's own: Architect's record holds it under its rid, item by item as sent
    const c1 = await capOf(rid);
    if (c1 && !c1.refused && Number(c1.rid) === Number(rid) && same(c1.maxBill, capSent)) ok(`${label} per revision`, `revision ${rid}'s maxBill = the approved bound sent (${JSON.stringify(capSent).slice(0, 160)}); caps by rid ${Object.keys(c1.caps ?? {}).join(',')}`);
    else return fail(`${label} per revision`, `sent ${JSON.stringify(capSent)}; Architect ${JSON.stringify(c1).slice(0, 400)}`);
    // part fed: half of what it needs, until it has drawn something and still has more to draw
    let mid = null;
    for (let i = 0; i < 40; i++) {
      await feedOnce(0.5);
      await sleep(8000);
      const c = await capOf(rid);
      const sp = await ledger();
      // well into the lot (30 units or more drawn), still with more to draw; at worst whatever it drew by the end
      if (!Object.keys(sp?.need ?? {}).length && mid) break;
      if (Object.keys(sp?.need ?? {}).length && sum(c?.drawn) > 0) { mid = c; if (sum(c.drawn) >= 30) break; }
    }
    if (!mid) return fail(`${label} mid-build`, 'it never drew part of its bill with more still to draw (8 s steps, 320 s)');
    // (BC-c) an unclean halt mid-build within the cap, then the reconcile at load: no overshoot, no target held, the draws = the charges
    {
      const lbl = `${label} crash within the cap`;
      await dev.request('dev.stockpile.halt', { mode: 'now' }, { timeoutMs: 10_000 }).catch(() => null);
      for (let i = 0; i < 120 && client.exitCode === null; i++) await sleep(1000);
      if (client.exitCode === null) return fail(lbl, 'dev.stockpile.halt did not halt the client in 120 s');
      dev = null;
      await sleep(4000);
      launch();
      await connect();
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      await sleep(5000);
      const a = await dev.request('dev.stockpile.audit', { owner }, { timeoutMs: 120_000 }).catch(() => ({}));
      const under = Object.entries(a.reconciled ?? {}).filter(([, x]) => x.capRegion);
      const c = await capOf(rid);
      const blocked = (c?.targets ?? []).filter((t) => t.blocked === 'bill_cap').map((t) => t.id);
      const total = plusItems(c?.paid ?? {}, c?.regionCharged ?? {});
      if (a.uncleanStart === true && under.length > 0 && under.every(([, x]) => !Object.keys(x.capOver ?? {}).length) && c && !c.refused && same(c.maxBill, capSent)
        && !Object.keys(c.overshoot ?? {}).length && !blocked.length && same(c.drawn, total))
        ok(lbl, `unclean start; ${under.length} target(s) reconciled under the cap, none past it; revision ${rid} keeps its maxBill; drawn ${sum(c.drawn)} = paid ${sum(c.paid)} + region ${sum(c.regionCharged)}; nothing held`);
      else return fail(lbl, `unclean ${a.uncleanStart}; reconciled ${JSON.stringify(under).slice(0, 200)}; cap ${JSON.stringify(c).slice(0, 400)}; held ${blocked.join(',')}`);
    }
    // the constructed overshoot (Architect's bcc-over): the cap set one below what was drawn of an item it still needs; fed in full, the target holds
    // bill_cap with nextNeeded past its need, and the steward says it in its own words; nothing more of it is drawn
    {
      const lbl = `${label} overshoot`;
      const c = await capOf(rid);
      const sp = await ledger();
      const item = Object.keys(c?.drawn ?? {}).find((k) => (c.drawn[k] ?? 0) >= 1 && (sp?.need?.[k] ?? sp?.outstanding?.[k] ?? 0) > 0);
      if (!item) return fail(lbl, `no item drawn with more still to draw: drawn ${JSON.stringify(c?.drawn)}; need ${JSON.stringify(sp?.need)}`);
      const over = 1;
      from = logSize();
      // (E2E-STUB-ORDER) the lowered cap restored in a finally, set inside it: an early return, a throw or a lost reply never leaves it lowered
      try {
        const lowered = await dev.request('dev.bc.cap', { region, rid: Number(rid), set: { ...capSent, [item]: c.drawn[item] - over } }, { timeoutMs: 30_000 }).catch((e) => ({ refused: String(e) }));
        feeding = true;
        const plain = item.replace(/^[^:]*:/, '').replaceAll('_', ' ');
        const said = await waitLog(from, new RegExp(`has stopped: finishing it would take [^\\n]*?(\\d+) ${plain}[^\\n]* more than you approved[^\\n]*`), 240_000);
        feeding = false;
        // the hold read until it shows: while the stock already fed builds the target's other cells, each cell built lifts the hold until the next
        // one would pass the cap (Architect's billUncapped, then billCapped again), so one read can fall between them
        let held = null, t = null;
        for (let i = 0; i < 30 && !t; i++) {
          if (i) await sleep(1000);
          held = await capOf(rid);
          t = (held?.targets ?? []).find((x) => x.blocked === 'bill_cap') ?? null;
        }
        const nn = needOf(t)[item];
        const before = held?.drawn?.[item];
        await sleep(20_000);
        const after = (await capOf(rid))?.drawn?.[item];
        const words = said?.[0] ?? '';
        const n = Number(new RegExp(`(\\d+) ${plain}`).exec(words)?.[1] ?? NaN);
        // (QD-2) the words name the command that takes it up now: cancel while the growth's build still runs (undo is refused as busy then), undo
        // once it has ended
        let build = null;
        try { build = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id) ?? null; } catch { /* none, or mid-write */ }
        const running = !!build && !['DONE', 'FAILED', 'CANCELLED'].includes(build.state?.phase);
        const named = /\/steward (undo|cancel) /.exec(words)?.[1];
        const rightCmd = named === (running ? 'cancel' : 'undo');
        if (lowered && !lowered.refused && said && t && nn > over && n === nn && before === after && !/maxBill|bill_cap/.test(words) && rightCmd)
          ok(lbl, `cap of ${plain} set to ${c.drawn[item] - over} (drawn ${c.drawn[item]}): ${t.id} held bill_cap, nextNeeded ${nn} (its need + ${over} over); said "${words.replace(/^.*?The /, 'The ').slice(0, 200)}" (names ${named}: the build ${running ? `still ${build.state?.phase}` : 'ended'}); nothing more drawn in 20 s (${before} = ${after})`);
        else return fail(lbl, `set ${String(JSON.stringify(lowered)).slice(0, 160)}; item ${item}, cap sent ${String(JSON.stringify(capSent)).slice(0, 200)}; said ${words.slice(0, 200) || 'nothing'}; names ${named} (build ${build?.state?.phase ?? 'none'}); held ${String(JSON.stringify(t)).slice(0, 200)} (nextNeeded ${nn}, said ${n}; targets ${String(JSON.stringify(held?.targets?.map((x) => [x.id, x.blocked]))).slice(0, 200)}); drawn ${before} -> ${after}`);
      } finally {
        feeding = false;
        // restored: it builds on, within the cap sent
        if (dev) await dev.request('dev.bc.cap', { region, rid: Number(rid), set: capSent }, { timeoutMs: 30_000 }).catch(() => null);
      }
    }
    feeding = true;
    for (let i = 0; i < 300; i++) {
      const sp = await ledger();
      if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) break;
      await sleep(3000);
    }
    feeding = false;
    {
      const c = await capOf(rid);
      const spB = await ledger();
      const paid = Object.fromEntries(Object.entries(spB?.consumed ?? {}).map(([k, v]) => [k, v - (sp0?.consumed?.[k] ?? 0)]).filter(([, v]) => v > 0));
      const past = Object.entries(c?.drawn ?? {}).filter(([k, v]) => v > (capSent[k] ?? 0));
      // (pin-073 batch review, P2) a charge replayed after the crash shows here: what the stockpile gave up since the offer (its own ledger) is the
      // revision's draws, and no item past the quote it was realised under (an exact quote: equal to it)
      const pastQuote = quoted ? Object.entries(paid).filter(([k, v]) => v > (quoted[k] ?? 0)).map(([k, v]) => `${k} ${v}/${quoted[k] ?? 0}`) : ['no quote read'];
      const asDrawn = sameItems(paid, c?.drawn);
      const asQuoted = quoted && sameItems(paid, quoted);
      if (c && !c.refused && Object.keys(c.drawn ?? {}).length && !past.length && !Object.keys(spB?.need ?? {}).length && asDrawn && !pastQuote.length && (asQuoted || !quotedExact))
        ok(`${label} built within the cap`, `revision ${rid} drew ${JSON.stringify(c.drawn).slice(0, 200)}, each item within the maxBill sent; the stockpile gave up the same since the offer (${sum(paid)}), nothing past its ${quotedExact ? 'exact' : 'inexact'} quote${asQuoted ? ' (equal to it)' : ''}`);
      else fail(`${label} built within the cap`, `drawn ${JSON.stringify(c?.drawn)}; past ${JSON.stringify(past)}; still needs ${JSON.stringify(spB?.need)}; stockpile gave up ${JSON.stringify(paid).slice(0, 200)} (= drawn ${asDrawn}); past the quote ${pastQuote.slice(0, 6).join(', ') || 'none'}; ${quotedExact ? 'exact' : 'inexact'} quote equal ${!!asQuoted}`);
    }
    // (BC-d) then a plain growth: a library asked in talk, sent with no maxBill; its own rid is uncapped and draws freely; the module rid's cap stays
    {
      const lbl = `${label} plain growth after`;
      // the module growth's build is done on the steward's side first (its "is built" notice), so the library is a growth of its own
      // (its history entry, written once built: the log restarted with the client, so the entry is read, not the log)
      if (!(await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === `revision:${region}:${rid}`, 300))) return fail(lbl, `the module growth (revision ${rid}) was never logged built`);
      await sleep(5000);
      await cmd(`/steward dev sim_answer talk ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'talk', 'library.json'), 'utf8')).answer)}`);
      await cmd(`/steward talk ${id} we need a library for the scholars`);
      let lib = null;
      for (let i = 0; i < 60 && !lib; i++) {
        await sleep(1000);
        lib = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key.startsWith('asked_') && !p.module) ?? null;
      }
      if (!lib) return fail(lbl, 'no library proposal');
      await clearAnimals();
      from = logSize();
      feeding = true;
      await cmd(`/steward proposals ${id} accept ${lib.key}`);
      const grew = await buildThrough(id, from, lbl, false, null, 1_200_000);
      if (!grew) return;
      for (let i = 0; i < 300; i++) {
        const sp = await ledger();
        if (Object.keys(sp?.need ?? {}).length === 0 && Object.keys(sp?.outstanding ?? {}).length === 0) break;
        await sleep(3000);
      }
      feeding = false;
      const g2 = await growthOf(id);
      const rid2 = String(Math.max(...((await regionView(region)).revisions ?? []).map((r) => Number(r.rid))));
      const capped = new RegExp(`realise \\S+ under \\S+: maxBill`).test(logSince(from));
      const c2 = rid2 ? await capOf(rid2) : null;
      const c1b = await capOf(rid);
      const drawn2 = c2?.drawn ?? {};
      const uncapped = c2 && !c2.refused && !c2.maxBill && !Object.keys(c2.caps ?? {}).includes(String(rid2));
      const spP = await ledger();
      const doneP = !Object.keys(spP?.need ?? {}).length && !Object.keys(spP?.outstanding ?? {}).length && sum(drawn2) > 0 && !(c2?.targets ?? []).some((t) => t.blocked === 'bill_cap');
      if (rid2 !== rid && !capped && uncapped && doneP && same(c1b?.maxBill, capSent) && Object.keys(c1b?.caps ?? {}).includes(String(rid)))
        ok(lbl, `revision ${rid2} sent with no maxBill and uncapped (caps by rid ${Object.keys(c2.caps ?? {}).join(',') || 'none'}); drew ${sum(drawn2)} freely; revision ${rid}'s cap kept`);
      else fail(lbl, `revision ${rid2} (module ${rid}); a cap logged ${capped}; its state ${JSON.stringify(c2).slice(0, 300)}; module rid ${JSON.stringify(c1b?.caps ?? null).slice(0, 200)}`);
    }
  } finally {
    stop = true;
    if (feeder) await feeder.catch(() => null);
    await cmd('/steward dev modules {}').catch(() => null);
    await cmd('/architect survival off').catch(() => null);
    await cmd('/defaultgamemode creative').catch(() => null);
  }
}

// ------------------------------------------------------------------ (slice DG) a district region grows by revision

/**
 * (slice SST) A Supplied street town in a world that builds from materials (Steward's own street, its two buildings construction sites fed from the
 * stockpile), set up for {@link adoptSurvivalFlow} and {@link moduleSurvivalStreetFlow}: its feeder, its ledger, its founding entry. The caller turns
 * the world's mode back (`survivalStreetDone`).
 */
async function survivalStreetTown(label, name, z, st) {
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} ${z} 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/clear @p');
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward expand ${id}`);
  // Steward's own street for the founding build (a street town: no composed plan, no region), then the plan layout for the addition, as adopt
  await cmd(`/steward dev layout ${id} legacy`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = name;
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} an old street town built from the stockpile`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) { fail(label, 'no card'); return null; }
  await closeScreens();
  await clearAnimals();
  const diff = settlements().find((x) => x.id === id)?.difficulty;
  if (diff !== 'SUPPLIED') { fail(label, `difficulty ${diff} in a survival world`); return null; }
  const claim = settlements().find((x) => x.id === id).claim;
  const owner = `steward_mc:settlement/${id}`;
  const ledger = async () => {
    const r = await cmd(`/steward dev stockpile ${id}`);
    const m = r.match(/stockpile \S+ (\{.*\})/);
    return m ? unweathered(JSON.parse(m[1])) : null;
  };
  const feed = async (items) => { if (Object.keys(items ?? {}).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items }).catch(() => null); };
  // the feeder: everything the stockpile's targets need while st.feeding; half of it every 30 s while st.nudge's head revision is still placed
  st.feeder = (async () => {
    let nudgedAt = 0;
    while (!st.stop) {
      await sleep(3000);
      if (st.paused) continue;
      if (st.nudge && Date.now() - nudgedAt > 30_000) {
        const head = ((await regionView(st.nudge).catch(() => ({}))).revisions ?? []).sort((x, y) => y.rid - x.rid)[0];
        if (head && /^(ACCEPTED|PLACING)$/.test(head.state)) {
          const sp = await ledger().catch(() => null);
          await feed(Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, Math.max(1, Math.floor(c / 2))])));
          nudgedAt = Date.now();
        }
      }
      if (!st.feeding) continue;
      const sp = await ledger().catch(() => null);
      await feed(sp?.need);
    }
  })();
  await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ + 60}`);
  from = logSize();
  await cmd(`/steward start ${id} 2 30`);
  const town = await buildThrough(id, from, `${label} town`);
  if (!town) return null;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  if (!founding || /^(region|revision):/.test(founding.siteGroup ?? '')) { fail(`${label} town`, `not a street town: ${founding?.siteGroup}`); return null; }
  await cmd(`/steward dev layout ${id} plan`);
  const box = [claim.centerX - claim.radius - 48, 40, claim.centerZ - claim.radius - 48, claim.centerX + claim.radius + 48, 160, claim.centerZ + claim.radius + 48];
  const away = async () => cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ - claim.radius - 40}`);
  const crates = () => (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
  // cells off a snapshot: the stockpile's crates (whose contents feeding and refunds change) excluded by Architect's diff, growing plants aside; judged
  // by the whole mismatch count (the list is a capped sample), with a sample of what differs
  const offFrom = async (snap) => {
    const area = crates();
    const exclude = area ? [[area.x0, box[1], area.z0, area.x1, box[4], area.z1]] : [];
    const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap, exclude }, { timeoutMs: 1_800_000 });
    const benign = Object.entries(d.classes ?? {}).filter(([c]) => /^(growth|grazed)$/.test(c)).reduce((a, [, n]) => a + n, 0);
    const n = typeof d.mismatches === 'number' ? d.mismatches - benign : NaN;
    const sample = (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class)));
    return { length: Number.isNaN(n) ? sample.length || 1 : n, slice: (a, b) => sample.slice(a, b), crates: !!area };
  };
  // (GPT review 4) each founding site's or road's Architect record (its membership), by id: undefined when the read failed
  const members = async (ids) => {
    const r = await dev.request('dev.sites.state').catch(() => null);
    if (!r) return undefined;
    const all = [...(Array.isArray(r.sites) ? r.sites : Object.values(r.sites ?? {})), ...(Array.isArray(r.infra) ? r.infra : Object.values(r.infra ?? {}))];
    return Object.fromEntries(ids.map((sid) => [sid, (() => { const x = all.find((y) => y.id === sid); return x ? JSON.stringify(x.member ?? null) : undefined; })()]));
  };
  return { id, claim, owner, ledger, feed, founding, box, away, offFrom, members, town };
}

async function survivalStreetDone(st) {
  st.stop = true;
  if (st.feeder) await st.feeder.catch(() => null);
  await cmd('/defaultgamemode creative');
  await cmd('/architect survival off');
}

const itemDelta = (a, b) => { const o = {}; for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) { const n = (a?.[k] ?? 0) - (b?.[k] ?? 0); if (n) o[k] = n; } return o; };
const backOfLedger = (x) => plusItems(x?.returned, x?.refundOverflow);

/**
 * (slice SST, Architect SAD) A Supplied street town adopted at its growth as a survival region, then grown from materials. Run alone for SST's risks
 * (deferred verification, 2026-11-15): billing, the growth's refund on undo, a restart mid-growth.
 * - the founding build's lots fed in part, so one still builds: the addition adopts the town (survival) and says the town is still being built,
 *   nothing planned; fed, the steward says once that it is built;
 * - grown by one plain lot from materials (the bill said, half fed while placed), the client restarted while its targets wait, then fed: built said once;
 * - the growth undone: what came back = what it drew, into the crates, once (nothing more 20 s on), its revision UNDONE, the ground as before;
 * - the adoption undone (un-adopt): the founding sites standing in no region, the ledger and the ground unchanged by it.
 */
async function adoptSurvivalFlow() {
  const label = 'adopt survival';
  const name = 'Supplied Street';
  const st = { feeding: false, stop: false, nudge: null, paused: false, feeder: null };
  try {
    const t = await survivalStreetTown(label, name, 81000, st);
    if (!t) return;
    const { id, claim, ledger, feed, founding, box, away, offFrom, members } = t;
    const builtRe = new RegExp(`${name} is built: everything its plan laid out stands`, 'g');
    // fed a twelfth of what is still needed at a time until a lot stands while another still builds (the feed goes in placement order; run 1: a third
    // a time built both lots between two reads); none standing after 40 rounds: asked with every lot still building (SAD adopts that too)
    const lotIds = new Set(founding.siteIds ?? []);
    let held = false, sp = null;
    for (let i = 0; i < 150 && !held; i++) {
      sp = await ledger();
      const lots = (sp?.sites ?? []).filter((x) => lotIds.has(x.id) && x.kind !== 'road');
      if (lots.some((x) => x.state === 'BUILT') && lots.some((x) => x.state !== 'BUILT')) { held = true; break; }
      if (lots.length && lots.every((x) => x.state === 'BUILT')) break;
      if (i >= 40 && lots.some((x) => x.state !== 'BUILT')) { held = true; break; }
      await feed(Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, c]) => [k, Math.max(1, Math.ceil(c / 12))])));
      await sleep(2000);
    }
    const lotStates = (sp?.sites ?? []).filter((x) => lotIds.has(x.id) && x.kind !== 'road').map((x) => `${x.id} ${x.state}`).join(', ');
    if (!held) fail(`${label} wait`, `no lot held building while another stood: ${lotStates}`);
    await away();
    const members0 = await members(founding.siteIds ?? []);
    // the addition: the town taken on (survival), then the wait said, nothing planned
    let from = logSize();
    const lib = await askBuilding(id, 'library');
    if (!lib) return fail(label, 'no library proposal');
    await clearAnimals();
    from = logSize();
    await cmd(`/steward proposals ${id} accept ${lib.key}`);
    const waitSaid = await waitLog(from, /is still being built from the stockpile \(\d+%\): it can grow once it's built/, 240_000);
    const adoptLine = new RegExp(`adopt ${id}: region (\\S+) \\(survival\\)`).exec(logSince(from));
    const receipt = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1);
    const region = receipt?.siteGroup?.slice('region:'.length);
    const planned = /The town grows: Architect finds room/.test(logSince(from));
    const inRegion = (founding.siteIds ?? []).filter((x) => (receipt?.siteIds ?? []).includes(x)).length;
    if (adoptLine && region && adoptLine[1] === region && inRegion > 0) ok(label, `the Supplied street town taken on as survival region ${region} (${receipt.siteIds.length} sites, ${inRegion} of the founding build's) with ${lotStates}`);
    else return fail(label, `adopt line ${adoptLine?.[0]}; receipt ${receipt?.siteGroup}; ${chatTail(from)}`);
    if (held && waitSaid && !planned) ok(`${label} wait`, `${waitSaid[0]}; nothing planned`);
    else if (held) fail(`${label} wait`, `said ${!!waitSaid}; planned ${planned}; ${chatTail(from)}`);
    // every lot stood by the time it was asked: the growth went ahead, so the wait below has nothing to say
    if (!waitSaid) return fail(`${label} finished`, `no wait said (planned ${planned}): the rest of the flow needs a town still building`);
    // (GPT review 1) a restart while the adopted lot still builds: the watch seeded from the adoption's receipt, so fed, the town is still said built
    st.paused = true;
    await restartClient();
    st.paused = false;
    await away();
    // fed: the steward says once that the town is built
    from = logSize();
    st.feeding = true;
    const builtSaid = await waitLog(from, builtRe, 900_000);
    st.feeding = false;
    if (builtSaid) ok(`${label} finished`, `${builtSaid[0]} (the adopted lot fed to built under the region, said after a restart)`);
    else return fail(`${label} finished`, `not said built in 15 min; ${chatTail(from)}`);
    await sleep(5000);
    // the growth: one plain lot from materials, half fed while placed
    const snapPre = path.join(ROOT, 'artifacts', 'e2e', `adopt-survival-pre-${id}.snap.gz`);
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snapPre }, { timeoutMs: 1_800_000 });
    const spPre = await ledger();
    const q = await askBuilding(id, 'reading room');
    if (!q) return fail(`${label} growth`, 'no reading room proposal');
    await clearAnimals();
    await away();
    from = logSize();
    st.nudge = region;
    await cmd(`/steward proposals ${id} accept ${q.key}`);
    const grew = await buildThrough(id, from, `${label} growth`, false, null, 1_200_000);
    st.nudge = null;
    if (!grew) return;
    const g = await growthOf(id);
    const tag = g.op?.siteGroup;
    const bill = logSince(from).match(/The addition's construction sites stand and are built from the stockpile[^\n]*/);
    const builtAtOnce = new RegExp(`${name} is built: everything`).test(logSince(from));
    if (g.m && g.m[1] === region && g.rev && (bill || builtAtOnce)) ok(`${label} growth`, `revision ${g.m[2]} of ${region} (${g.rev.state}) from materials; ${(bill?.[0] ?? 'built at once').slice(0, 160)}`);
    else return fail(`${label} growth`, `entry ${tag}; revision ${JSON.stringify(g.rev)?.slice(0, 120)}; bill said ${!!bill}`);
    // a restart while the growth's targets wait (when they still do): watched again, said built once, once fed
    if (!builtAtOnce) {
      st.paused = true;
      await restartClient();
      st.paused = false;
      await away();
      from = logSize();
      st.feeding = true;
      const said = await waitLog(from, builtRe, 900_000);
      await sleep(20_000);
      st.feeding = false;
      const times = (logSince(from).match(builtRe) ?? []).length;
      if (said && times === 1) ok(`${label} restart`, `restarted while the growth's targets waited; fed, said built once (${said[0].slice(0, 80)})`);
      else fail(`${label} restart`, `said ${times} time(s); ${chatTail(from)}`);
    } else fail(`${label} restart`, 'the growth was built at once: no targets waited to restart over');
    // billed: what the growth drew since before it was accepted
    const spGrown = await ledger();
    const paid = itemDelta(spGrown?.consumed, spPre?.consumed);
    if (Object.keys(paid).length) ok(`${label} billed`, `the growth drew ${JSON.stringify(paid).slice(0, 200)} from the stockpile`);
    else fail(`${label} billed`, 'nothing drawn for the growth');
    // the growth undone: paid == returned, into the crates, once
    const last = await undoOnce(id, claim);
    const spAfter = await ledger();
    await sleep(20_000);
    const spLater = await ledger();
    const back = itemDelta(backOfLedger(spLater), backOfLedger(spGrown));
    const over = itemDelta(spLater?.refundOverflow, spGrown?.refundOverflow);
    const gain = itemDelta(spLater?.stock, spGrown?.stock);
    const again = plusItems(plusItems(itemDelta(backOfLedger(spLater), backOfLedger(spAfter)), itemDelta(spLater?.consumed, spAfter?.consumed)), itemDelta(spLater?.stock, spAfter?.stock));
    const log = settlements().find((x) => x.id === id)?.log ?? [];
    const removedN = log.filter((e) => e.kind === 'PROJECT_REMOVED' && e.siteGroup === tag).length;
    const r = ((await regionView(region)).revisions ?? []).find((x) => String(x.rid) === g.m[2]);
    const off = await offFrom(snapPre);
    const good = last && r?.state === 'UNDONE' && Object.keys(paid).length && sameItems(back, paid) && sameItems(gain, back) && !Object.keys(over).length
      && !Object.keys(again).length && removedN === 1 && off.length === 0;
    const said = `${tag} ${r?.state}; paid ${JSON.stringify(paid).slice(0, 120)}; back ${JSON.stringify(back).slice(0, 120)}; stock +${JSON.stringify(gain).slice(0, 100)}`;
    if (good) ok(`${label} growth undo`, `${said}; once (nothing more 20 s on); the ground as before the growth`);
    else fail(`${label} growth undo`, `${said}; overflow ${JSON.stringify(over)}; more ${JSON.stringify(again)}; removals ${removedN}; ${off.length} cell(s) differ ${JSON.stringify(off.slice(0, 3))}`);
    // the adoption undone: every founding site standing, in no region; the ledger and the land as they were
    const spR0 = await ledger();
    await cmd(`/steward undo ${id}`);
    const rel = await entryUntil(id, (e) => e.kind === 'TOWN_RELEASED' && e.siteGroup === `region:${region}`, 120);
    await sleep(5000);
    const spR1 = await ledger();
    const members1 = await members(founding.siteIds ?? []);
    const moved = members0 && members1 ? (founding.siteIds ?? []).filter((sid) => members0[sid] === undefined || members1[sid] !== members0[sid]) : null;
    const standing = [];
    for (const sid of founding.siteIds ?? []) if (/stands/.test(await cmd(`/steward dev site ${sid}`))) standing.push(sid);
    // un-adopt deletes the region record (AD §3): its view reads no standing state
    const regionState = await dev.request('dev.region.state', { region }).then((v) => (v?.view ?? v)?.state ?? null).catch(() => null);
    const gone = !/^(PLACED|PARTIAL|PLACING|ACCEPTED)$/.test(String(regionState ?? ''));
    const ledgerSame = sameItems(spR1?.consumed, spR0?.consumed) && sameItems(backOfLedger(spR1), backOfLedger(spR0)) && sameItems(spR1?.stock, spR0?.stock);
    const off2 = await offFrom(snapPre);
    if (rel && standing.length === founding.siteIds.length && moved && moved.length === 0 && gone && ledgerSame && off2.length === 0)
      ok(`${label} release`, `${rel.text}; ${standing.length} sites standing, each back in its old group (as read before the adoption); the region gone; the ledger and the ground unchanged`);
    else fail(`${label} release`, `released ${!!rel}; ${standing.length} of ${founding.siteIds.length} standing; memberships changed ${moved ? moved.join(',') : 'not read'}; region gone ${gone}; ledger same ${ledgerSame}; ${off2.length} cell(s) differ ${JSON.stringify(off2.slice(0, 3))}`);
  } finally {
    await survivalStreetDone(st);
  }
}

/**
 * (slice SST, IG-b in survival) The watered crop_farm offered in a Supplied street town (ADOPT_MATERIALS: billed from the stockpile, a bound to
 * approve), accepted: the town adopted as a survival region and grown by it, fed; billed, the water free (no bucket in the quote), its irrigation
 * settled; undone: what it drew comes back, its revision UNDONE. Left to the batch's gate (deferred verification).
 */
async function moduleSurvivalStreetFlow() {
  const label = 'module survival street';
  const st = { feeding: false, stop: false, nudge: null, paused: false, feeder: null };
  try {
    const t = await survivalStreetTown(label, 'Watered Street', 84000, st);
    if (!t) return;
    const { id, claim, ledger, feed, owner, away, offFrom, box } = t;
    // the seeds before the town stands: the first proposal pass once it's built offers the module (modules come first), so a tier proposal
    // opened then (and its 20 min cooldown) never takes the slot
    await cmd('/give @p minecraft:wheat_seeds 16');
    // the founding build fed until every site stands
    st.feeding = true;
    for (let i = 0; i < 200; i++) {
      const sp = await ledger();
      if ((sp?.sites ?? []).length && sp.sites.every((x) => x.state === 'BUILT')) break;
      await sleep(3000);
    }
    st.feeding = false;
    const snap = path.join(ROOT, 'artifacts', 'e2e', `module-survival-street-${id}.snap.gz`);
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
    // a generous bound (each measured item, 4 times over), so the approved bound holds the quote in any Style the bound names
    const measured = JSON.parse(fs.readFileSync(path.join(MODULE_DIR, 'measured.json'), 'utf8')).bounds ?? [];
    ok(`${label} source`, await moduleSource(measured.map((b) => ({ params: b.params, bom: Object.fromEntries(Object.entries(b.bom).map(([k, n]) => [k, n * 4 + 64])) }))));
    await cmd(`/tp @p ${claim.centerX} ~ ${claim.centerZ}`);
    const offer = await moduleOffer(id);
    if (offer?.module?.moduleId === MODULE && offer.module?.bound && /from the stockpile/.test(offer.why ?? '')) ok(`${label} offer`, offer.why.slice(0, 200));
    else return fail(`${label} offer`, `no billed module.${MODULE} proposal: ${JSON.stringify(offer)?.slice(0, 200)}; ${chatTail(0)}`);
    const sp0 = await ledger();
    await clearAnimals();
    await away();
    let from = logSize();
    st.feeding = true;
    await cmd(`/steward proposals ${id} accept module.${MODULE}`);
    // past the bound (a Style the bound doesn't name): stocked with the quote and approved, as module-survival
    // the quote, once logged (before the realise: held over the bound, or within it and realised)
    const quoteRe = new RegExp(`module ${id} quote \\S+: (\\{[^}]*\\})`);
    const quotedAt = await waitLog(from, quoteRe, 600_000);
    const quoted = quotedAt ? JSON.parse(quoteRe.exec(quotedAt[0])[1]) : null;
    if (!quoted) return fail(label, `no quote logged in 10 min; ${chatTail(from)}`);
    // or held as inexact (a paid cell of natural terrain may already stand in the land where the lanes go; seen on batch 077's runs, not on 076's): the
    // player's word builds it with that bill, as module-survival's inexact-only hold
    const heldOver = await waitLog(from, /The bill came to more than you approved[^\n]*|Architect can't quote the bill exactly[^\n]*|is built(?: in part)?: \d+ buildings? placed|construction sites stand and are built/, 240_000);
    if (heldOver && /more than you approved|can't quote the bill exactly/.test(heldOver[0])) {
      await feed(Object.fromEntries(Object.entries(quoted).map(([k, n]) => [k, n * 2 + 16])));
      const word = await cmd(`/steward approve ${id}`);
      ok(`${label} held`, `${heldOver[0].slice(0, 120)}; approved: ${word.slice(0, 80)}`);
    }
    const grew = await buildThrough(id, from, label, false, null, 1_200_000);
    if (!grew) return;
    for (let i = 0; i < 200; i++) {
      const sp = await ledger();
      if (!Object.keys(sp?.outstanding ?? {}).length) break;
      await sleep(3000);
    }
    st.feeding = false;
    const log1 = settlements().find((x) => x.id === id)?.log ?? [];
    const region = log1.filter((e) => e.kind === 'TOWN_ADOPTED' && /^region:/.test(e.siteGroup ?? '')).at(-1)?.siteGroup?.slice('region:'.length);
    const g = await growthOf(id);
    const mods = await moduleSites(g.op);
    const irr = region ? [...logSince(from).matchAll(new RegExp(`Region ${region}: fluid body (\\S+_irr_\\d+_\\d+) (settled)`, 'g'))] : [];
    const spG = await ledger();
    const paid = itemDelta(spG?.consumed, sp0?.consumed);
    const water = [...Object.keys(quoted), ...Object.keys(paid)].filter((k) => /water/.test(k));
    const survival = new RegExp(`adopt ${id}: region \\S+ \\(survival\\)`).test(logSince(from));
    if (survival && g.m && g.m[1] === region && mods.length === 1 && irr.length > 0 && Object.keys(paid).length && !water.length)
      ok(label, `adopted as survival region ${region}; revision ${g.m[2]} holds ${mods[0].sid} (${mods[0].key}); ${irr.length} irrigation source(s); billed ${JSON.stringify(paid).slice(0, 140)}; no water billed`);
    else return fail(label, `survival ${survival}; region ${region}; entry ${g.op?.siteGroup}; module sites ${mods.length}; irrigation ${irr.length}; paid ${JSON.stringify(paid).slice(0, 100)}; water ${water.join(',')}`);
    const last = await undoOnce(id, claim);
    const spU = await ledger();
    await sleep(20_000);
    const spU2 = await ledger();
    const back = itemDelta(backOfLedger(spU2), backOfLedger(spG));
    const gain = itemDelta(spU2?.stock, spG?.stock);
    const again = plusItems(plusItems(itemDelta(backOfLedger(spU2), backOfLedger(spU)), itemDelta(spU2?.consumed, spU?.consumed)), itemDelta(spU2?.stock, spU?.stock));
    const removedN = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_REMOVED' && e.siteGroup === g.op?.siteGroup).length;
    const undone = ((await regionView(region)).revisions ?? []).find((r) => String(r.rid) === g.m[2]);
    const off = await offFrom(snap);
    if (last && undone?.state === 'UNDONE' && sameItems(back, paid) && sameItems(gain, back) && !Object.keys(again).length && removedN === 1 && off.length === 0)
      ok(`${label} undo`, `${last.text}; paid == returned (${JSON.stringify(back).slice(0, 120)}), into the crates, once; the ground as before`);
    else fail(`${label} undo`, `removed ${removedN}; revision ${undone?.state}; back ${JSON.stringify(back).slice(0, 120)} vs paid ${JSON.stringify(paid).slice(0, 120)}; stock +${JSON.stringify(gain).slice(0, 80)}; more ${JSON.stringify(again)}; ${off.length} cell(s) differ`);
  } finally {
    // (HARNESS-T) the overridden bounds (moduleSource above) put back to the live catalog on every exit, early returns included
    await cmd('/steward dev modules {}').catch(() => null);
    await survivalStreetDone(st);
  }
}

/** (DG) A building asked in talk for district {@code d} (the sim's answer names it) and proposed there: its open proposal, or null. */
async function dgAsk(id, d, role) {
  const seen = new Set((settlements().find((x) => x.id === id)?.proposals?.open ?? []).map((q) => q.key));
  const answer = { reply: `A ${role} in ${d.name}: it is in the inbox.`, intent: 'building', district: d.name,
    building: { role, type: 'library', footprint: 'S', landmark: false, notes: 'A plain hall with tall windows.' } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(answer)}`);
  await cmd(`/steward talk ${id} put a ${role} in ${d.name}`);
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const q = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).find((x) => x.key.startsWith('asked_') && !seen.has(x.key) && x.district === d.id);
    if (q) return q;
  }
  return null;
}

/** (DG) A land's columns as a set of "x,z" (saved runs {z,x0,x1}). */
const dgCols = (l) => { const o = new Set(); for (const r of l?.runs ?? []) for (let x = r.x0; x <= r.x1; x++) o.add(`${x},${r.z}`); return o; };
/** (DG) What a beside district owns by Steward's rule: its reservation (its claim's square) and its region's land.outside. */
async function dgExpected(d, region) {
  const o = new Set();
  for (let z = d.claim.centerZ - d.claim.radius; z <= d.claim.centerZ + d.claim.radius; z++) for (let x = d.claim.centerX - d.claim.radius; x <= d.claim.centerX + d.claim.radius; x++) o.add(`${x},${z}`);
  for (const [x0, z, x1] of (await regionView(region)).ext?.['architect_mc:land']?.outside?.runs ?? []) for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) o.add(`${x},${z}`);
  return o;
}
const dgSame = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));

/** (DG) The district's saved land, in columns. */
const dgCells = (l) => (l?.runs ?? []).reduce((a, r) => a + (r.x1 - r.x0 + 1), 0);
const dgDistrict = (id, did) => settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.id === did) ?? null;

/**
 * (DG) A district grown through Steward only: beside a flat-village town, a district reserved and built at its first building (its own region); a
 * second building asked for it in talk grows the district's region by a revision under the build's keys (grow.district), logged revision:<region>:<rid>,
 * the district's land grown with Architect's land.outside, the town's ground unchanged; undone by its revision (the land back); a growth whose realise a
 * restart cut off (from the save) found by its keys and logged once; the world turned to building from materials: refused by the mode gate before
 * anything is spent; then the district and the town undone.
 */
async function districtGrowthFlow() {
  const label = 'district growth';
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} 60000 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = 'Ward Town';
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  if (!(await buildThrough(id, from, 'district growth town'))) return;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const town = (founding?.siteGroup ?? '').replace(/^region:/, '');
  if (!/^rg/.test(town)) return fail(label, `the town is not a region: ${founding?.siteGroup}`);
  const c = settlements().find((x) => x.id === id).claim;
  await cmd(`/tp @p ${c.centerX + c.radius + 20} 100 ${c.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  from = logSize();
  await cmd(`/steward district ${id} found E e2e ward`);
  await waitLog(from, /(Reserved e2e ward\.[^\n]*|Could not reserve[^\n]*)/, 300_000);
  let d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'e2e ward') ?? null;
  if (d?.state !== 'reserved') return fail(label, `not reserved: ${JSON.stringify(d)?.slice(0, 200)}`);
  // its first building builds its region (planDistrict, unchanged)
  const first = await dgAsk(id, d, 'ward hall');
  if (!first) return fail(label, 'no first proposal in the district');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${first.key}`);
  if (!(await buildThrough(id, from, 'district growth first building'))) return;
  d = dgDistrict(id, d.id);
  const region = d?.region;
  if (d?.state !== 'standing' || !region) return fail(label, `the district does not stand: ${JSON.stringify(d)?.slice(0, 200)}`);
  const townBox = [c.centerX - c.radius, 40, c.centerZ - c.radius, c.centerX + c.radius, 140, c.centerZ + c.radius];
  const snap = path.join(ROOT, 'artifacts', 'e2e', `dgrow-town-${id}.snap.gz`);
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  await dev.call('dev.region.hash', { box: townBox, mode: 'snap', file: snap }, { timeoutMs: 600_000 });
  const land0 = dgCells(d.land), out0 = (await regionView(region)).ext?.['architect_mc:land']?.outside?.cells ?? -1;
  // a second building asked for the standing district: it grows the district's region by a revision (once "adding to it waits for Architect's growth")
  const second = await dgAsk(id, d, 'ward archive');
  if (!second) return fail(label, 'no second proposal in the standing district (it takes no building)');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${second.key}`);
  const planned = await waitLog(from, /e2e ward grows: Architect finds room[^\n]*/, 120_000);
  const grew = await buildThrough(id, from, label);
  if (!grew) return;
  const op = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? ''), 30);
  const rid = op ? Number(op.siteGroup.split(':').at(-1)) : null;
  const rv = await regionView(region);
  const rev = (rv.revisions ?? []).find((r) => r.rid === rid);
  const d1 = dgDistrict(id, d.id);
  const out1 = rv.ext?.['architect_mc:land']?.outside?.cells ?? -1;
  const diff = await dev.call('dev.region.hash', { box: townBox, mode: 'diff', file: snap }, { timeoutMs: 600_000 });
  const off = (diff.list ?? []).filter((m) => !/^(growth|grazed)$/.test(String(m.class)));
  const grewLand = out1 > out0 && dgSame(dgCols(d1?.land), await dgExpected(d1 ?? d, region));
  if (planned && op && rev && /^(PLACED|PARTIAL)$/.test(rev.state) && (op.siteIds ?? []).every((x) => (rev.sites ?? []).includes(x)) && d1?.state === 'standing'
    && d1?.region === region && grewLand && off.length === 0 && !/waits for Architect's growth/.test(logSince(from))) {
    ok(label, `${grew.placed} placed as revision ${rid} of ${region} (${rev.state}, lots ${(rev.lotsAdded ?? []).join(', ')}); land ${land0} -> ${dgCells(d1.land)} columns, outside ${out0} -> ${out1}; the town's ground unchanged`);
  } else return fail(label, `planned ${!!planned}; entry ${op?.siteGroup}; revision ${JSON.stringify(rev)?.slice(0, 160)}; district ${JSON.stringify(d1)?.slice(0, 120)}; land ${land0} -> ${dgCells(d1?.land)}, outside ${out0} -> ${out1}; ${off.length} town cell(s) differ; ${chatTail(from)}`);
  // undone by its revision: the district's land back with Architect's outside, the district still standing
  const gone = await undoOnce(id, c);
  const r2 = ((await regionView(region)).revisions ?? []).find((r) => r.rid === rid);
  const d2 = dgDistrict(id, d.id);
  const out2 = (await regionView(region)).ext?.['architect_mc:land']?.outside?.cells ?? -1;
  if (gone && r2?.state === 'UNDONE' && d2?.state === 'standing' && out2 === out0 && dgCells(d2.land) === land0) ok(`${label} undo`, `${gone.text}; revision ${rid} UNDONE, land back to ${land0} columns (outside ${out2})`);
  else fail(`${label} undo`, `undo ${gone ? gone.text : 'not logged'}; revision ${r2?.state}; district ${d2?.state}, land ${dgCells(d2?.land)} (was ${land0}), outside ${out2} (was ${out0})`);
  // a restart between the realise and its saved answer (from the save): found by its keys after the restart, logged once, no second revision
  let standing = null;
  {
    const rl = `${label} restart mid-realise`;
    const bf = path.join(WORLD, 'steward-builds.json');
    let saved = null;
    const q = await dgAsk(id, d, 'ward chapel');
    if (!q) return fail(rl, 'no proposal');
    await clearAnimals();
    from = logSize();
    await cmd(`/steward proposals ${id} accept ${q.key}`);
    const placed = await driveUntil(id, from, /is built(?: in part)?: (\d+) buildings? placed/, 900_000, async (step) => {
      if (step !== 'Approve to place') return;
      await sleep(2000);
      const b = JSON.parse(fs.readFileSync(bf, 'utf8'));
      if (b.builds.some((x) => x.settlementId === id)) saved = b;
    });
    const e1 = placed ? await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? ''), 30) : null;
    if (!e1 || !saved) return fail(rl, `not placed and logged (saved ${!!saved}): ${chatTail(from)}`);
    const revs0 = ((await regionView(region)).revisions ?? []).length;
    await quit();
    fs.writeFileSync(bf, JSON.stringify(saved));
    // and the district's land as a crash before its save would leave it: a row of its reservation cut away (the sweep reads it again at the start)
    editSettlement(id, (st) => {
      st.log = st.log.filter((e) => e.siteGroup !== e1.siteGroup);
      const dd = st.lands.districts.find((x) => x.id === d.id);
      dd.land = { ...dd.land, runs: (dd.land?.runs ?? []).filter((r) => r.z !== d.claim.centerZ) };
    });
    launch();
    await connect();
    const resumed = await waitLog(0, new RegExp(`resume ${id}: [^\\n]*`), 60_000);
    if (resumed) await cmd(`/steward approve ${id}`);
    const again = resumed ? await driveUntil(id, 0, /is built(?: in part)?: (\d+) buildings? placed/, 600_000) : null;
    const logged = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === e1.siteGroup, 30);
    const once = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.siteGroup === e1.siteGroup && e.kind === 'PROJECT_PLACED').length === 1;
    const revs1 = ((await regionView(region)).revisions ?? []).length;
    if (resumed && again && logged && once && revs1 === revs0) ok(rl, `${e1.siteGroup} found by its keys after the restart (between its realise and its entry), logged once, no second revision`);
    else fail(rl, `resumed ${!!resumed}; placed ${!!again}; logged ${!!logged} (once ${once}); revisions ${revs0} -> ${revs1}; ${chatTail(0)}`);
    // the land cut away before the restart is read again from the region by the sweep, exactly
    let fixed = false;
    for (let i = 0; i < 60 && !fixed; i++) { fixed = dgSame(dgCols(dgDistrict(id, d.id)?.land), await dgExpected(d, region)); if (!fixed) await sleep(1000); }
    if (fixed) ok(`${label} land put right`, `the district's land, cut by a row before the restart, read again from ${region}: ${dgCells(dgDistrict(id, d.id).land)} columns, exactly its reservation and land.outside`);
    else fail(`${label} land put right`, `land ${dgCells(dgDistrict(id, d.id)?.land)} columns, expected ${(await dgExpected(d, region)).size}`);
    standing = e1;
  }
  // a second standing growth above it (two growths of the district stand; undone head first later)
  let second2 = null;
  {
    const q = await dgAsk(id, d, 'ward forge');
    if (!q) return fail(`${label} second standing`, 'no proposal');
    await clearAnimals();
    from = logSize();
    await cmd(`/steward proposals ${id} accept ${q.key}`);
    const placed = await driveUntil(id, from, /is built(?: in part)?: (\d+) buildings? placed/, 900_000);
    second2 = placed ? await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? '') && e.siteGroup !== standing?.siteGroup, 30) : null;
    const tags = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:`).test(e.siteGroup ?? '')).map((e) => e.siteGroup);
    if (second2 && standing) ok(`${label} second standing`, `${standing.siteGroup} and ${second2.siteGroup} stand (${tags.length} growth entries in all)`);
    else fail(`${label} second standing`, `placed ${!!placed}; ${chatTail(from)}`);
  }
  // the world turned to building from materials: a district built at once is refused by the mode gate before anything is spent
  {
    const ml = `${label} mode gate`;
    const revs0 = ((await regionView(region)).revisions ?? []).length;
    const q = await dgAsk(id, d, 'ward school');
    if (!q) return fail(ml, 'no proposal');
    await cmd('/architect survival on');
    await cmd('/defaultgamemode survival');
    from = logSize();
    await cmd(`/steward proposals ${id} accept ${q.key}`);
    const said = await waitLog(from, /e2e ward was built at once and this world builds from materials now[^\n]*/, 120_000);
    await cmd('/architect survival off');
    await cmd('/defaultgamemode creative');
    const revs1 = ((await regionView(region)).revisions ?? []).length;
    if (said && revs1 === revs0) ok(ml, `${said[0].slice(0, 140)}; no revision planned`);
    else fail(ml, `said ${!!said}; revisions ${revs0} -> ${revs1}; ${chatTail(from)}`);
  }
  // the town removed first (outside Steward's undo) while a district growth stands: the district, its region and its growth stay; the growth is
  // undone by its revision (the district's land back), then the district, then the town's entry is retired (its region gone)
  {
    const tl = `${label} town removed first`;
    await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
    const rm = await dev.request('dev.region.remove', { region: town, force: true }, { timeoutMs: 600_000 }).catch((e) => ({ refused: String(e) }));
    const tgone = await regionUntil(town, ['REMOVED'], 120_000);
    const dv = await regionView(region);
    const dd = dgDistrict(id, d.id);
    const srid = standing ? Number(standing.siteGroup.split(':').at(-1)) : null;
    const srev = (dv.revisions ?? []).find((r) => r.rid === srid);
    if ((rm?.removed === true || (tgone?.view?.state ?? tgone?.state) === 'REMOVED') && dd?.state === 'standing' && dd?.region === region && dv.state === 'PLACED' && srev && srev.state !== 'UNDONE') {
      ok(tl, `${town} removed; ${d.name} stands with ${region} and its growth ${srid}`);
    } else fail(tl, `remove ${JSON.stringify(rm).slice(0, 120)}; district ${JSON.stringify(dd)?.slice(0, 120)}; region ${dv.state}; growth ${srev?.state}`);
    // a restart with the town gone: the district, its region and its growths read as before (never taken for the town)
    await restartClient();
    const after = dgDistrict(id, d.id);
    if (after?.state === 'standing' && after?.region === region && (await regionView(region)).state === 'PLACED') ok(`${tl}, restarted`, `${d.name} still stands with ${region} after the restart`);
    else fail(`${tl}, restarted`, `district ${JSON.stringify(after)?.slice(0, 160)}`);
    // undone head first: the newer growth, then the older one, each once; the land back to its reservation and outside
    const n0 = removedCount(id);
    const ga = await undoOnce(id, c);
    const gb = await undoOnce(id, c);
    const revs = (await regionView(region)).revisions ?? [];
    const rid2 = second2 ? Number(second2.siteGroup.split(':').at(-1)) : null;
    const undoneBoth = [srid, rid2].every((x) => revs.find((r) => r.rid === x)?.state === 'UNDONE');
    let back = null;
    for (let i = 0; i < 30 && !back; i++) { const x = dgDistrict(id, d.id); if (x && dgSame(dgCols(x.land), await dgExpected(d, region))) back = x; else await sleep(1000); }
    const order = ga && gb && ga.text.includes('op_') && removedCount(id) === n0 + 2;
    if (ga && gb && undoneBoth && back && order && (await regionView(region)).position === 0) {
      ok(`${tl}, the growths undone`, `${ga.text}; ${gb.text}; revisions ${rid2} and ${srid} UNDONE (position 0), the land exactly its reservation and outside (${dgCells(back.land)} columns)`);
    } else fail(`${tl}, the growths undone`, `undo ${ga?.text ?? 'none'} / ${gb?.text ?? 'none'}; revisions ${JSON.stringify(revs.map((r) => [r.rid, r.state]))}; land ok ${!!back}; removals ${removedCount(id) - n0}`);
  }
  // then the district (its founding build) and the town's entry (its region gone already: retired)
  const dg = await undoOnce(id, c);
  let given = null;
  for (let i = 0; i < 120 && !given; i++) {
    await sleep(1000);
    if (!dgDistrict(id, d.id)) given = true;
  }
  const tg = await undoOnce(id, c);
  if (dg && given && tg) ok(`${label} then the district and the town`, `${dg.text}; ${tg.text}`);
  else fail(`${label} then the district and the town`, `district ${dg ? dg.text : 'not undone'} (given up ${!!given}); town ${tg ? tg.text : 'not undone'}`);
}

// ------------------------------------------------------------------ (slice SD) a survival district founded from materials

/**
 * (slice SD) A district founded in a survival world and built from the settlement's one stockpile, through Steward only: a Supplied town (a composed
 * plan) fed until built; a district reserved east of it; its first building's bill said before it is approved; left partly fed and cancelled while it
 * builds (what its targets drew comes back exactly, the ground as before); built from the stockpile across a restart between its realise and its answer
 * (found by its keys, no second approval, logged once, one region), what it consumed = its exact quote; grown by an addition (DG over A2) with a
 * restart at its massings, undone while it waits (Architect's RU, slice A2L: what it drew back once); then the district undone (every unit it still
 * had consumed back, the ground as before, given up).
 */
async function survivalDistrictFlow() {
  const label = 'survival district';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, nudge = null, nudgedAt = 0, feeder = null, owner = null, ledgerId = null;
  const ledger = async () => {
    const r = await cmd(`/steward dev stockpile ${ledgerId}`);
    const m = r.match(/stockpile \S+ (\{.*\})/);
    return m ? unweathered(JSON.parse(m[1])) : null;
  };
  const back = (a, b) => minusItems(plusItems(b?.returned, b?.refundOverflow), plusItems(a?.returned, a?.refundOverflow));
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 78000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    ledgerId = id;
    owner = `steward_mc:settlement/${id}`;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Supply Ward';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town with a ward beside it`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    if (settlements().find((x) => x.id === id)?.difficulty !== 'SUPPLIED') return fail(label, 'not Supplied in a survival world');
    await closeScreens();
    await clearAnimals();
    const c = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
    await away();
    // (a restart in a flow leaves no client for a moment: a pass that meets it is skipped)
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        try {
        if (!dev) continue;
        if (nudge && Date.now() - nudgedAt > 30_000) {
          const v = await dev.request('dev.region.state', { region: nudge }).catch(() => null);
          const head = ((v?.view ?? v ?? {}).revisions ?? []).sort((x, y) => y.rid - x.rid)[0];
          if (head && /^(ACCEPTED|PLACING)$/.test(head.state)) {
            const sp = await ledger().catch(() => null);
            const half = Object.fromEntries(Object.entries(sp?.need ?? {}).map(([k, q]) => [k, Math.max(1, Math.floor(q / 2))]));
            if (Object.keys(half).length) { await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half }).catch(() => null); nudgedAt = Date.now(); }
          }
        }
        if (!feeding) continue;
        const sp = await ledger().catch(() => null);
        if (sp && Object.keys(sp.need ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
        } catch {
          // the client is restarting
        }
      }
    })();
    // the town, from materials
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    if (!(await buildThrough(id, from, `${label} town`, false, null, 1_200_000))) return;
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const town = /^region:(.+)$/.exec(founding?.siteGroup ?? '')?.[1];
    if (!town) return fail(label, `the town is not a region: ${founding?.siteGroup}`);
    ok(`${label} town`, `${town} built from the stockpile`);
    // the district's side: its ground snapshotted before anything of it is built (the crates and the town's own ground aside, it must come back so)
    const box = [c.centerX + c.radius - 24, 40, c.centerZ - 90, c.centerX + c.radius + 150, 170, c.centerZ + 90];
    const snap = path.join(ROOT, 'artifacts', 'e2e', `sd-ward-${id}.snap.gz`);
    fs.mkdirSync(path.dirname(snap), { recursive: true });
    await cmd(`/tp @p ${c.centerX + c.radius + 20} 100 ${c.centerZ}`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
    // every changed cell counted (the diff lists at most 2000; its class counts are whole), the stockpile's crates (their contents change) left out
    const groundBack = async () => {
      const area = (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
      const exclude = area ? [[area.x0, box[1], area.z0, area.x1, box[4], area.z1]] : [];
      const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap, exclude }, { timeoutMs: 1_800_000 });
      const counted = Object.entries(d.classes ?? {}).filter(([k]) => !/^(growth|grazed)$/.test(k)).reduce((a, [, v]) => a + v, 0);
      return { count: d.classes ? counted : -1, sample: (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class))).slice(0, 3) };
    };
    const reserve = async () => {
      const f = logSize();
      await cmd(`/steward district ${id} found E sd ward`);
      const said = await waitLog(f, /(Reserved sd ward\.[^\n]*|Could not reserve[^\n]*|[^\n]*district[^\n]*refused[^\n]*)/, 300_000);
      const d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'sd ward') ?? null;
      return d?.state === 'reserved' && d?.kind === 'beside' ? d : (fail(`${label} reserved`, `${said ? said[0] : 'nothing said'}; ${JSON.stringify(d)?.slice(0, 160)}`), null);
    };
    const billRe = /From materials, sd ward needs [^\n]*/;
    // (1) its first building, left partly fed while it builds, then cancelled: what its targets drew comes back exactly, the ground as before
    // (a region from materials is placed only once its targets stand, so a build left unfed is still placing: a cancel, not an undo, takes it up)
    {
      const ul = `${label} cancelled while building`;
      let d = await reserve();
      if (!d) return;
      ok(`${label} reserved`, `${d.id} reserved east of ${town} in a survival world (a beside district, not a square)`);
      const sp0 = await ledger();
      const q = await dgAsk(id, d, 'ward hall');
      if (!q) return fail(ul, 'no first proposal in the district');
      await clearAnimals();
      from = logSize();
      await cmd(`/steward proposals ${id} accept ${q.key}`);
      let billBefore = null;
      const placing = await driveUntil(id, from, /Placing (?:the village|sd ward)[^\n]*/, 900_000, async (step) => {
        if (step === 'Approve to place' && !billBefore) billBefore = logSince(from).match(billRe);
      });
      let mine = null;
      for (let i = 0; i < 60 && placing && !(mine?.length); i++) {
        await sleep(1000);
        mine = (await dev.request('dev.region.list', {}).catch(() => null))?.regions?.filter((v) => v.owner === owner && v.state !== 'REMOVED' && v.ext?.['steward_mc:district'] === d.id) ?? null;
      }
      const region = mine?.[0]?.id;
      if (placing && billBefore && region) ok(`${label} first building`, `${billBefore[0].slice(0, 160)} (said before the approval); ${region} realised from materials`);
      else return fail(`${label} first building`, `placing ${!!placing}; bill before approval ${!!billBefore}; region ${JSON.stringify(mine)?.slice(0, 120)}; ${chatTail(from)}`);
      // half of what it needs, every 30 s until something is drawn (at most 4 min): some of its targets draw, the rest wait
      let sp1 = null;
      for (let i = 0; i < 120; i++) {
        if (i % 15 === 0) {
          const need = (await ledger())?.need ?? {};
          const half = Object.fromEntries(Object.entries(need).map(([k, v]) => [k, Math.max(1, Math.floor(v / 2))]));
          if (Object.keys(half).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half }).catch(() => null);
        }
        await sleep(2000);
        sp1 = await ledger();
        if (Object.keys(minusItems(sp1?.consumed, sp0?.consumed)).length) break;
      }
      await sleep(10_000);
      const still = (await regionView(region)).build;
      sp1 = await ledger();
      const drew = minusItems(sp1?.consumed, sp0?.consumed);
      await away();
      const n0 = removedCount(id);
      from = logSize();
      await cmd(`/steward cancel ${id}`);
      const cancelled = await waitLog(from, /Cancelled [^\n]*/, 600_000);
      let gone = null;
      for (let i = 0; i < 120 && !gone; i++) { if (removedCount(id) > n0) gone = settlements().find((x) => x.id === id).log.filter((e) => e.kind === 'PROJECT_REMOVED').at(-1); else await sleep(1000); }
      await sleep(20_000);
      const sp2 = await ledger();
      const got = back(sp1, sp2);
      // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows over the refund
      const ovGrew = overflowGrew(sp1, sp2);
      const off = await groundBack();
      const dd = dgDistrict(id, d.id);
      const regionNow = (await regionView(region)).state;
      if (!ovGrew && cancelled && gone && Object.keys(drew).length && still && !still.built && sameItems(got, drew) && (!dd || dd.state === 'reserved') && off.count === 0) {
        ok(ul, `${cancelled[0].slice(0, 80)}; ${gone.text}; ${Math.round(still.percent ?? 0)}% built; ${JSON.stringify(drew).slice(0, 120)} drawn and returned exactly; the ground as before; the district ${dd ? 'reserved again' : 'given up'}`);
      } else fail(ul, `cancelled ${!!cancelled}; removal ${gone ? gone.text : 'not logged'}; region ${regionNow}; built ${JSON.stringify(still)?.slice(0, 60)}; drew ${JSON.stringify(drew).slice(0, 120)}, back ${JSON.stringify(got).slice(0, 120)}; district ${JSON.stringify(dd)?.slice(0, 100)}; ${off.count} cell(s) differ ${JSON.stringify(off.sample)}; ${chatTail(from)}${ovGrew ? `; ${ovGrew}` : ''}`);
    }
    // (2) founded again and built from the stockpile, across a restart between its realise and its answer: Architect holds the realise's answer once its
    // region record is saved (dev.region.holdRealise), the client stops (the answer fails WORLD_STOPPED), and the build, saved PLACING, finds it by its keys
    let d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'sd ward' && x.state === 'reserved') ?? await reserve();
    if (!d) return;
    let region = null, quoted = null, exact = null;
    const spA = await ledger();
    {
      const rl = `${label} restart mid-realise`;
      const q = await dgAsk(id, d, 'ward hall');
      if (!q) return fail(rl, 'no first proposal in the district');
      await clearAnimals();
      feeding = true;
      from = logSize();
      await cmd(`/steward proposals ${id} accept ${q.key}`);
      // (batch-076 review P2-6) holdAsked marks the hold owed before its request: a lost reply is released below too
      let held = false, holdAsked = false;
      const approved = await driveUntil(id, from, /Placing (?:the village|sd ward)[^\n]*/, 900_000, async (step) => {
        if (step === 'Approve to place' && !holdAsked) {
          holdAsked = true;
          held = !!(await dev.request('dev.region.holdRealise', { on: true }).catch(() => null))?.holding;
        }
      });
      const qm = logSince(from).match(new RegExp(`district bill ${id} \\S+: (\\{[^\\n]*?\\}) \\(exact (true|false)`));
      quoted = qm ? JSON.parse(qm[1]) : null;
      exact = qm ? qm[2] === 'true' : null;
      const listed = async () => (await dev.request('dev.region.list', {}).catch(() => null))?.regions?.filter((v) => v.owner === owner && v.state !== 'REMOVED'
        && v.ext?.['steward_mc:district'] === d.id) ?? null;
      let mine = null;
      for (let i = 0; i < 120 && approved && held && !(mine?.length); i++) { await sleep(1000); mine = await listed(); }
      // (E2E-STUB-ORDER) the hold released before this early return (only the restart below drops it otherwise): later flows' keyed realises not held
      if ((!approved || !held || !mine?.length) && holdAsked) await dev.request('dev.region.holdRealise', { on: false }).catch(() => null);
      if (!approved || !held || !mine?.length) return fail(rl, `approved ${!!approved}; held ${held}; region ${JSON.stringify(mine)?.slice(0, 120)}; ${chatTail(from)}`);
      region = mine[0].id;
      const savedPhase = JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-builds.json'), 'utf8')).builds.find((x) => x.settlementId === id)?.state?.phase;
      feeding = false;
      await restartClient();
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      const resumed = await waitLog(0, new RegExp(`resume ${id}: [^\\n]*`), 60_000);
      feeding = true;
      // no second approval: nothing is approved here, so a placement or a bill asked again stalls it (and is named)
      const again = resumed ? await waitLog(0, /is built(?: in part)?: (\d+) buildings? placed/, 600_000) : null;
      const asked = /Approve to place|Approve to build it/.test(logSince(0));
      const e1 = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === `region:${region}`, 30);
      const once = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.siteGroup === `region:${region}` && e.kind === 'PROJECT_PLACED').length === 1;
      mine = await listed();
      d = dgDistrict(id, d.id);
      if (savedPhase === 'PLACING' && resumed && again && !asked && e1 && once && d?.state === 'standing' && d?.region === region && mine?.length === 1) {
        ok(rl, `saved ${savedPhase}; ${region} found by its keys after the restart (its answer held until the stop), no second approval, logged once, one region`);
      } else return fail(rl, `saved ${savedPhase}; resumed ${!!resumed}; placed ${!!again}; asked again ${asked}; logged ${!!e1} (once ${once}); district ${JSON.stringify(d)?.slice(0, 120)}; regions ${JSON.stringify(mine)?.slice(0, 120)}; ${chatTail(0)}`);
      const built = await waitLog(0, /sd ward is built: everything its plan laid out stands[^\n]*/, 900_000);
      feeding = false;
      const spB = await ledger();
      const paid = minusItems(spB?.consumed, spA?.consumed);
      if (!built || !quoted || !Object.keys(paid).length) return fail(`${label} built`, `said ${!!built}; consumed ${JSON.stringify(paid).slice(0, 120)}; quote ${quoted ? JSON.stringify(quoted).slice(0, 120) : 'not read'}`);
      // exact: consumed == the quote; inexact (natural terrain the quote counted may already stand): every item consumed is in the quote, at most its count
      const over = Object.entries(paid).filter(([k, v]) => v > (quoted[k] ?? 0)).map(([k, v]) => `${k} ${v}/${quoted[k] ?? 0}`);
      const under = Object.entries(quoted).filter(([k, v]) => v > (paid[k] ?? 0)).map(([k, v]) => `${k} ${paid[k] ?? 0}/${v}`);
      if (sameItems(paid, quoted)) ok(`${label} built`, `sd ward built from the stockpile and said so; consumed ${JSON.stringify(paid).slice(0, 140)} = its ${exact ? 'exact' : 'inexact'} quote`);
      else if (!exact && over.length === 0) ok(`${label} built`, `sd ward built; consumed within its inexact quote, nothing past it (under it: ${under.slice(0, 4).join(', ')})`);
      else return fail(`${label} built`, `consumed past its ${exact ? 'exact' : 'inexact'} quote: ${over.slice(0, 6).join(', ') || 'none'}; under: ${under.slice(0, 6).join(', ')}`);
    }
    // (3) grown by an addition (DG over A2, A2L): a restart at its massings; placed from materials, fed in part, it waits; /steward undo takes it up while it
    // waits (Architect's RU): what it drew back exactly once, nothing more 20 s on, its revision UNDONE, the ground and the district's land as before it
    const landBefore = dgCols(dgDistrict(id, d.id)?.land);
    {
      const gl = `${label} growth`;
      const q = await dgAsk(id, d, 'ward archive');
      if (!q) return fail(gl, 'no proposal in the standing district');
      await clearAnimals();
      const snapG = path.join(ROOT, 'artifacts', 'e2e', `sd-ward-grow-${id}.snap.gz`);
      await dev.call('dev.region.hash', { box, mode: 'snap', file: snapG }, { timeoutMs: 1_800_000 });
      const sp0 = await ledger();
      from = logSize();
      nudge = region;
      await cmd(`/steward proposals ${id} accept ${q.key}`);
      const planned = await waitLog(from, /sd ward grows: Architect finds room[^\n]*/, 120_000);
      const grew = await buildThrough(id, from, gl, true, async (step) => {
        if (step === 'restart-after') { await cmd('/architect survival on'); await cmd('/gamemode creative @p'); }
      }, 1_200_000);
      nudge = null;
      if (!grew) return;
      const op = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? ''), 30);
      const rid = op ? Number(op.siteGroup.split(':').at(-1)) : null;
      // (the restart at its massings began a new log: what came after it is read from its start)
      const stand = logSince(0).match(/The addition's construction sites stand and are built from the stockpile[^\n]*/);
      if (planned && op && stand) ok(gl, `planned and realised from materials as revision ${rid} of ${region} across a restart at its massings; ${stand[0].slice(0, 120)}`);
      else return fail(gl, `planned ${!!planned}; entry ${op?.siteGroup}; said ${!!stand}; ${chatTail(from)}`);
      // fed in part, so it has drawn something and still waits
      let spW = await ledger();
      if (!Object.keys(minusItems(spW?.consumed, sp0?.consumed)).length) {
        const half = Object.fromEntries(Object.entries(spW?.need ?? {}).map(([k, v]) => [k, Math.max(1, Math.floor(v / 2))]));
        if (Object.keys(half).length) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: half }).catch(() => null);
        for (let i = 0; i < 30 && !Object.keys(minusItems(spW?.consumed, sp0?.consumed)).length; i++) { await sleep(2000); spW = await ledger(); }
      }
      await sleep(5000);
      spW = await ledger();
      const drew = minusItems(spW?.consumed, sp0?.consumed);
      const waiting = Object.keys(spW?.need ?? {}).length > 0;
      await away();
      const n0 = removedCount(id);
      const f = logSize();
      await cmd(`/steward undo ${id}`);
      let gone = null;
      for (let i = 0; i < 300 && !gone; i++) { if (removedCount(id) > n0) gone = settlements().find((x) => x.id === id).log.filter((e) => e.kind === 'PROJECT_REMOVED').at(-1); else await sleep(1000); }
      const sp1 = await ledger();
      await sleep(20_000);
      const sp2 = await ledger();
      const got = back(spW, sp1), more = back(sp1, sp2);
      // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows over the refund
      const ovGrew = overflowGrew(spW, sp2);
      const rev = ((await regionView(region)).revisions ?? []).find((r) => r.rid === rid);
      let land = null;
      for (let i = 0; i < 30 && !land; i++) { const x = dgDistrict(id, d.id); if (x && dgSame(dgCols(x.land), landBefore)) land = x; else await sleep(1000); }
      const area = (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
      const dG = await dev.call('dev.region.hash', { box, mode: 'diff', file: snapG, exclude: area ? [[area.x0, box[1], area.z0, area.x1, box[4], area.z1]] : [] }, { timeoutMs: 1_800_000 });
      const offG = dG.classes ? Object.entries(dG.classes).filter(([k]) => !/^(growth|grazed)$/.test(k)).reduce((a, [, v]) => a + v, 0) : -1;
      const refused = /can be undone once it's built|survival_building/.test(logSince(f));
      if (!ovGrew && waiting && Object.keys(drew).length && gone && !refused && rev?.state === 'UNDONE' && sameItems(got, drew) && !Object.keys(more).length && land && offG === 0) {
        ok(`${gl} undone while waiting`, `${gone.text}; revision ${rid} UNDONE while it waited; drew ${JSON.stringify(drew).slice(0, 120)}, the same back once, nothing more 20 s on; the ground and the district's land as before`);
      } else fail(`${gl} undone while waiting`, `waiting ${waiting}; drew ${JSON.stringify(drew).slice(0, 100)}; undo ${gone ? gone.text : 'not logged'}${refused ? ' (refused)' : ''}; revision ${rev?.state}; back ${JSON.stringify(got).slice(0, 100)}, more ${JSON.stringify(more).slice(0, 60)}; land back ${!!land}; ${offG} cell(s) differ; ${chatTail(f)}${ovGrew ? `; ${ovGrew}` : ''}`);
    }
    // (4) the district undone: every unit its targets still had consumed back, the ground as before, the district given up
    {
      const dl = `${label} undone`;
      await away();
      const before = await ledger();
      const gone = await undoOnce(id, c);
      await sleep(20_000);
      const after = await ledger();
      const used = minusItems(minusItems(before?.consumed, spA?.consumed), minusItems(plusItems(before?.returned, before?.refundOverflow), plusItems(spA?.returned, spA?.refundOverflow)));
      const got = back(before, after);
      // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows over the refund
      const ovGrew = overflowGrew(before, after);
      let given = false;
      for (let i = 0; i < 60 && !given; i++) { given = !dgDistrict(id, d.id); if (!given) await sleep(1000); }
      const off = await groundBack();
      const removed = (await regionView(region)).state;
      if (!ovGrew && gone && sameItems(got, used) && given && off.count === 0) ok(dl, `${gone.text}; ${JSON.stringify(got).slice(0, 140)} back (all it still had consumed); the ground as before; given up (${region} ${removed ?? 'gone'})`);
      else fail(dl, `undo ${gone ? gone.text : 'not logged'}; back ${JSON.stringify(got).slice(0, 120)} of ${JSON.stringify(used).slice(0, 120)}; given up ${given}; ${off.count} cell(s) differ ${JSON.stringify(off.sample)}${ovGrew ? `; ${ovGrew}` : ''}`);
    }
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

// ------------------------------------------------------------------ (slice PD) a plan's unbuilt district, proposed in the inbox

/**
 * (slice PD, Noah 11-15 "Propose in inbox") A district the town's approved plan names and its founding didn't build: a Supplied town from no_wood's plan
 * in a survival world, composed with an optional districts zone whose one D1 district has no room in the claim (PD-2: its 256 by 256 has no candidate,
 * so Architect's check refuses the zone NO_ROOM and Start leaves it out; the kept plan still names it, not as a waiting part). Not proposed while the town
 * isn't built; once it is, proposed once in the inbox, its words naming the district and its lots; accepted: reserved beside the town, its bill said
 * before the one approval, built from the stockpile with the plan's own lot ids and consumed within its quote; undone: everything it consumed back once,
 * given up, and not proposed again.
 */
async function planDistrictFlow() {
  const label = 'plan district';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, feeder = null, owner = null, ledgerId = null;
  const ledger = async () => {
    const r = await cmd(`/steward dev stockpile ${ledgerId}`);
    const m = r.match(/stockpile \S+ (\{.*\})/);
    return m ? unweathered(JSON.parse(m[1])) : null;
  };
  const back = (a, b) => minusItems(plusItems(b?.returned, b?.refundOverflow), plusItems(a?.returned, a?.refundOverflow));
  const ward = {
    // (PD-2) bigger than the claim (a side is 24..256): no candidate area, so the founding can't build it; beside the town its lots take their own ground
    id: 'mill_ward', label: 'Mill Ward', size: { w: 256, d: 256 }, prefer: ['open', 'flat'],
    lots: [
      // cottages at no_wood's 13 by 14 (the sim's kit massing fits those; a smaller lot or another type fails its checker)
      { id: 'mill_hall_1', type: 'cottage', role: 'mill hall', label: 'a mill hall', size: [13, 14] },
      { id: 'workshop_1', type: 'cottage', role: 'workshop', label: 'a workshop', size: [13, 14] },
      { id: 'workshop_2', type: 'cottage', role: 'workshop', label: 'a workshop', size: [13, 14] },
    ],
  };
  const key = `plan_district_${ward.id}`;
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 82000 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    ledgerId = id;
    owner = `steward_mc:settlement/${id}`;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Mill Town';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    // (PD-2) a composed plan that really leaves a district out: an optional districts zone the claim has no room for
    answer.plan.zones.push({ id: 'wards', kind: 'standard', label: 'the wards', program: { districts: [ward] } });
    answer.summary = 'A small town of stone cottages, and a mill ward beside it.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town with a mill ward beside it`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    if (settlements().find((x) => x.id === id)?.difficulty !== 'SUPPLIED') return fail(label, 'not Supplied in a survival world');
    // (PD-2) the kept plan names the ward, and not as a part that waits (a waiting part is never proposed)
    {
      const read = () => { try { return JSON.parse(fs.readFileSync(path.join(WORLD, 'steward-plans.json'), 'utf8')).plans?.[id] ?? null; } catch { return null; } };
      const wards = (k) => { try { return JSON.parse(k?.plan ?? '{}').zones?.find((z) => z.id === 'wards'); } catch { return null; } };
      let kept = read();
      for (let i = 0; i < 10 && !wards(kept); i++) { await sleep(1000); kept = read(); }
      const zone = wards(kept);
      const named = zone?.program?.districts?.some((x) => x.id === ward.id);
      const waits = (kept?.pending ?? []).filter((x) => x.part === 'wards' || x.part === ward.id).map((x) => x.part);
      if (named && !waits.length) ok(`${label} plan keeps it`, `the kept plan names ${ward.id} in zone wards; pending ${JSON.stringify((kept?.pending ?? []).map((x) => x.part))}`);
      else return fail(`${label} plan keeps it`, `zone ${JSON.stringify(zone)?.slice(0, 120)}; waits ${waits.join(', ')}; ${chatTail(from)}`);
    }
    // nothing is proposed before the town stands
    const early = await cmd(`/steward dev propose_district ${id} plan`);
    await closeScreens();
    await clearAnimals();
    const c = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
    await away();
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        try {
          if (!dev || !feeding) continue;
          const sp = await ledger().catch(() => null);
          if (sp && Object.keys(sp.need ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
        } catch {
          // the client is restarting
        }
      }
    })();
    // the town, from materials
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    if (!(await buildThrough(id, from, `${label} town`, false, null, 1_200_000))) return;
    const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
    const town = /^region:(.+)$/.exec(founding?.siteGroup ?? '')?.[1];
    if (!town) return fail(label, `the town is not a region: ${founding?.siteGroup}`);
    // the kept plan names a district the founding didn't build (PD-2: composed so, the zone left out at Start); while the town is still being built
    // from materials, nothing is proposed
    const building = (await regionView(town)).build;
    const mid = await cmd(`/steward dev propose_district ${id} plan`);
    const midNone = /no plan district proposed/.test(mid);
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    const townLots = ((await regionView(town)).lots ?? []).map((l) => l.id);
    if (/no plan district proposed/.test(early) && (building?.built || midNone) && !townLots.some((l) => ward.lots.some((w) => w.id === l))) {
      ok(`${label} not before the town`, `before it stood: "${early.trim().slice(0, 70)}"; ${building?.built ? 'built at once' : `while ${Math.round(building?.percent ?? 0)}% built: "${mid.trim().slice(0, 70)}"`}; ${town} built (${townLots.join(', ')})`);
    } else return fail(`${label} not before the town`, `early: ${early}; mid (${JSON.stringify(building)?.slice(0, 80)}): ${mid}; town lots ${townLots.join(', ')}`);
    // (1) proposed once the town is built: in the inbox, in words naming the district and its lots
    await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ}`);
    from = logSize();
    const asked = await cmd(`/steward dev propose_district ${id} plan`);
    const said = await waitLog(from, new RegExp(`${id}: proposed the plan's district mill_ward \\(3 lots\\) to the ([EW])`), 120_000);
    const prop = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key === key);
    const voiced = logSince(from).match(/I have an idea: the plan's mill ward[^\n]*/i);
    const words = prop?.why ?? '';
    if (said && prop && /Mill Ward \(a mill hall and 2 workshops\), which its founding didn't build/.test(words) && /costs about \$\d+, and from materials its bill is said/.test(words)) {
      ok(`${label} proposed`, `${prop.title}: ${words.slice(0, 200)}${voiced ? ' (said)' : ''}`);
    } else return fail(`${label} proposed`, `asked "${asked.trim()}"; logged ${!!said}; proposal ${JSON.stringify(prop)?.slice(0, 200)}; ${chatTail(from)}`);
    const again = await cmd(`/steward dev propose_district ${id} plan`);
    const twice = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).filter((p) => p.key === key).length;
    if (/no plan district proposed/.test(again) && twice === 1) ok(`${label} once`, `asked again: "${again.trim().slice(0, 100)}"; one proposal open`);
    else fail(`${label} once`, `again "${again}"; ${twice} open`);
    // (2) accepted: reserved beside the town, its bill said before the one approval, built from the stockpile with the plan's lot ids
    await away();
    await clearAnimals();
    const spA = await ledger();
    feeding = true;
    from = logSize();
    const acc = await cmd(`/steward proposals ${id} accept ${key}`);
    const billRe = /From materials, Mill Ward needs [^\n]*/;
    let billBefore = null, approvals = 0;
    const placing = await driveUntil(id, from, /Placing (?:the village|Mill Ward)[^\n]*/, 900_000, async (step) => {
      if (step === 'Approve to place') { approvals++; if (!billBefore) billBefore = logSince(from).match(billRe); }
    });
    const reserved = logSince(from).match(/Reserved Mill Ward\.[^\n]*/);
    const d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'Mill Ward') ?? null;
    const qm = logSince(from).match(new RegExp(`district bill ${id} \\S+: (\\{[^\\n]*?\\}) \\(exact (true|false)`));
    const quoted = qm ? JSON.parse(qm[1]) : null;
    const exact = qm ? qm[2] === 'true' : null;
    if (!placing || !reserved || !billBefore || !d || d.kind !== 'beside' || !quoted) {
      return fail(`${label} accepted`, `accept "${acc.trim().slice(0, 100)}"; reserved ${!!reserved}; placing ${!!placing}; bill before approval ${!!billBefore}; district ${JSON.stringify(d)?.slice(0, 160)}; quote ${!!quoted}; ${chatTail(from)}`);
    }
    ok(`${label} accepted`, `${reserved[0].slice(0, 80)}; ${billBefore[0].slice(0, 140)} (said before the approval, ${approvals} approval)`);
    const built = await waitLog(from, /Mill Ward is built: everything its plan laid out stands[^\n]*/, 900_000);
    feeding = false;
    await sleep(5000);
    const spB = await ledger();
    const paid = minusItems(spB?.consumed, spA?.consumed);
    const dd = dgDistrict(id, d.id);
    const region = dd?.region;
    const rlots = region ? ((await regionView(region)).lots ?? []).map((l) => l.id) : [];
    const accepted = (settlements().find((x) => x.id === id)?.proposals?.accepted ?? []).includes(key);
    const over = quoted ? Object.entries(paid).filter(([k, v]) => v > (quoted[k] ?? 0)).map(([k, v]) => `${k} ${v}/${quoted[k] ?? 0}`) : ['no quote'];
    const lotsOk = ward.lots.every((w) => rlots.includes(w.id));
    if (built && dd?.state === 'standing' && region && lotsOk && accepted && Object.keys(paid).length && over.length === 0 && (!exact || sameItems(paid, quoted))) {
      ok(`${label} built`, `${region} built from the stockpile with the plan's lots (${rlots.join(', ')}); consumed ${JSON.stringify(paid).slice(0, 120)} within its ${exact ? 'exact' : 'inexact'} quote; accepted`);
    } else return fail(`${label} built`, `said ${!!built}; district ${JSON.stringify(dd)?.slice(0, 120)}; lots ${rlots.join(', ')}; accepted ${accepted}; consumed ${JSON.stringify(paid).slice(0, 120)}; past the quote ${over.join(', ')}; ${chatTail(from)}`);
    // (3) undone: everything it consumed back once, given up, and not proposed again
    {
      const before = await ledger();
      const gone = await undoOnce(id, c);
      await sleep(20_000);
      const after = await ledger();
      const used = minusItems(minusItems(before?.consumed, spA?.consumed), minusItems(plusItems(before?.returned, before?.refundOverflow), plusItems(spA?.returned, spA?.refundOverflow)));
      const got = back(before, after);
      // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows over the refund
      const ovGrew = overflowGrew(before, after);
      let given = false;
      for (let i = 0; i < 60 && !given; i++) { given = !dgDistrict(id, d.id); if (!given) await sleep(1000); }
      await sleep(10_000);
      const more = back(after, await ledger());
      const after2 = await cmd(`/steward dev propose_district ${id} plan`);
      const reoffered = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).some((p) => p.key === key);
      if (!ovGrew && gone && Object.keys(used).length && sameItems(got, used) && !Object.keys(more).length && given && !reoffered && /no plan district proposed/.test(after2)) {
        ok(`${label} undone`, `${gone.text}; ${JSON.stringify(got).slice(0, 140)} back (all it consumed), nothing more 10 s on; given up; not proposed again ("${after2.trim().slice(0, 80)}")`);
      } else fail(`${label} undone`, `undo ${gone ? gone.text : 'not logged'}; back ${JSON.stringify(got).slice(0, 120)} of ${JSON.stringify(used).slice(0, 120)}; more ${JSON.stringify(more).slice(0, 60)}; given up ${given}; re-offered ${reoffered} (${after2.trim().slice(0, 80)})${ovGrew ? `; ${ovGrew}` : ''}`);
    }
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

// ------------------------------------------------------------------ (slice SD2) quarters from materials, and SD's e2e gaps

/** (SD2) A regexp source matching {@code s} as written. */
const sd2Re = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** (SD2) The columns of a region's Architect land.outside, as "x,z". */
async function sd2Outside(region) {
  const o = new Set();
  for (const [x0, z, x1] of (await regionView(region)).ext?.['architect_mc:land']?.outside?.runs ?? []) for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) o.add(`${x},${z}`);
  return o;
}
/** (SD2) A V town built at once on a fresh lane (stilt_village's card renamed): { id, c, town } or null (failed under {@code label}). */
async function sd2Town(label, lane, name, expand = false) {
  const n = settlements().length;
  await cmd(`/spreadplayers ${(n + 1) * 900} ${lane} 0 1 false @p`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  await clearAnimals();
  await cmd('/steward claim');
  const id = settlements().at(-1).id;
  await closeScreens();
  if (expand) await cmd(`/steward expand ${id}`);
  await cmd(`/steward dev layout ${id} village`);
  const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
  card.name = name;
  await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
  let from = logSize();
  await cmd(`/steward describe ${id} a little town`);
  if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return (fail(label, 'no card'), null);
  await closeScreens();
  await clearAnimals();
  from = logSize();
  await cmd(`/steward start ${id} 5 30`);
  if (!(await buildThrough(id, from, `${label} town`))) return null;
  const founding = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED').at(-1);
  const town = (founding?.siteGroup ?? '').replace(/^region:/, '');
  if (!/^rg/.test(town)) return (fail(label, `the town is not a region: ${founding?.siteGroup}`), null);
  return { id, c: settlements().find((x) => x.id === id).claim, town };
}
/** (SD2) An outpost east of the town, offered and accepted ({@code build} drives it): { prop, d } or null. */
async function sd2Outpost(label, id, c, build) {
  await cmd(`/tp @p ${c.centerX + c.radius + 30} 100 ${c.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  const offered = await cmd(`/steward district ${id} quarter E outpost`);
  let prop = null;
  for (let i = 0; i < 20 && !prop; i++) {
    await sleep(500);
    prop = settlements().find((x) => x.id === id)?.proposals?.open?.find((p) => p.key === 'quarter_outpost_E') ?? null;
  }
  if (!prop || prop.quarter?.kind !== 'outpost') return (fail(`${label} offered`, `${offered}; ${JSON.stringify(settlements().find((x) => x.id === id)?.proposals?.open)?.slice(0, 200)}`), null);
  await clearAnimals();
  const from = logSize();
  await cmd(`/steward proposals ${id} accept ${prop.key}`);
  const built = await build(from, prop);
  if (!built) return null;
  const d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.kind === 'outpost') ?? null;
  if (d?.state !== 'standing' || !d?.region) return (fail(`${label} built`, `district ${JSON.stringify(d)?.slice(0, 200)}; ${chatTail(from)}`), null);
  return { prop, d, built };
}

/**
 * (slice SD2) An outpost built from materials in a survival world, through Steward only: a Supplied town (a composed plan) fed until built; an outpost
 * offered and accepted, its bill said before its placement is approved; fed and built, what it consumed within its quote; it owns exactly the land its
 * region took. Then undone with the client stopped mid-removal (the player standing in one of its buildings holds it): after the restart no undo is asked,
 * the player steps out, and the removal Architect
 * resumes is logged once by itself, every unit its targets drew back, the ground as before, the outpost given up.
 */
async function survivalQuarterFlow() {
  const label = 'survival quarter';
  await cmd('/architect survival on');
  await cmd('/defaultgamemode survival');
  await cmd('/gamemode creative @p');
  let feeding = false, stop = false, feeder = null, owner = null, ledgerId = null;
  const ledger = async () => {
    const r = await cmd(`/steward dev stockpile ${ledgerId}`);
    const m = r.match(/stockpile \S+ (\{.*\})/);
    return m ? unweathered(JSON.parse(m[1])) : null;
  };
  const back = (a, b) => minusItems(plusItems(b?.returned, b?.refundOverflow), plusItems(a?.returned, a?.refundOverflow));
  try {
    const n = settlements().length;
    await cmd(`/spreadplayers ${(n + 1) * 900} 91500 0 1 false @p`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await clearAnimals();
    await cmd('/steward claim');
    const id = settlements().at(-1).id;
    ledgerId = id;
    owner = `steward_mc:settlement/${id}`;
    await closeScreens();
    await cmd(`/steward expand ${id}`);
    const name = 'Quarter Supply';
    const card = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'stilt_village.json'), 'utf8')).card;
    card.name = name;
    await cmd(`/steward dev sim_answer card ${JSON.stringify(card)}`);
    const answer = JSON.parse(fs.readFileSync(path.join(ROOT, 'fixtures', 'plans', 'no_wood.json'), 'utf8')).answer;
    delete answer.plan.rules;
    answer.summary = 'A small town of stone cottages.';
    await cmd(`/steward dev sim_answer plan ${JSON.stringify(answer)}`);
    let from = logSize();
    await cmd(`/steward describe ${id} a little stone town with an outpost`);
    if (!(await waitLog(from, /Saved\. Start building/, 120_000))) return fail(label, 'no card');
    if (!(await waitLog(from, new RegExp(`plan for ${id}: [A-Z_]+ after`), 240_000))) return fail(label, 'no plan composed');
    if (settlements().find((x) => x.id === id)?.difficulty !== 'SUPPLIED') return fail(label, 'not Supplied in a survival world');
    await closeScreens();
    await clearAnimals();
    const c = settlements().find((x) => x.id === id).claim;
    const away = async () => cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
    await away();
    // (a restart in a flow leaves no client for a moment: a pass that meets it is skipped)
    feeder = (async () => {
      while (!stop) {
        await sleep(3000);
        try {
          if (!dev || !feeding) continue;
          const sp = await ledger().catch(() => null);
          if (sp && Object.keys(sp.need ?? {}).length && dev) await dev.request('dev.crate.insert', { site: `stockpile:${owner}`, items: sp.need }).catch(() => null);
        } catch {
          // the client is restarting
        }
      }
    })();
    feeding = true;
    from = logSize();
    await cmd(`/steward start ${id} 2 30`);
    if (!(await buildThrough(id, from, `${label} town`, false, null, 1_200_000))) return;
    if (!(await waitLog(from, new RegExp(`${name} is built: everything its plan laid out stands`), 900_000))) return fail(label, 'the town was not built from the stockpile in 15 min');
    feeding = false;
    ok(`${label} town`, `${name} built from the stockpile`);
    // the outpost's side, snapshotted before anything of it is built (the stockpile's crates left out of the comparison)
    const box = [c.centerX + c.radius - 24, 40, c.centerZ - c.radius - 24, c.centerX + c.radius + 124, 170, c.centerZ + c.radius + 24];
    const snap = path.join(ROOT, 'artifacts', 'e2e', `sq-outpost-${id}.snap.gz`);
    fs.mkdirSync(path.dirname(snap), { recursive: true });
    await cmd(`/tp @p ${c.centerX + c.radius + 30} 100 ${c.centerZ}`);
    await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
    await dev.call('dev.region.hash', { box, mode: 'snap', file: snap }, { timeoutMs: 1_800_000 });
    const groundBack = async () => {
      const area = (settlements().find((x) => x.id === id)?.lands?.protect ?? []).find((a) => a.label === 'the stockpile (kept clear for plans)');
      const exclude = area ? [[area.x0, box[1], area.z0, area.x1, box[4], area.z1]] : [];
      const d = await dev.call('dev.region.hash', { box, mode: 'diff', file: snap, exclude }, { timeoutMs: 1_800_000 });
      const counted = Object.entries(d.classes ?? {}).filter(([k]) => !/^(growth|grazed)$/.test(k)).reduce((a, [, v]) => a + v, 0);
      return { count: d.classes ? counted : -1, sample: (d.list ?? []).filter((x) => !/^(growth|grazed)$/.test(String(x.class))).slice(0, 3) };
    };
    // (1) offered, accepted, its bill said before the placement approval, fed and built within its quote
    const spA = await ledger();
    let bill = null, quoted = null, exact = null;
    const o = await sd2Outpost(label, id, c, async (f, prop) => {
      feeding = true;
      const billRe = new RegExp(`From materials, ${sd2Re(prop.title)} needs [^\\n]*`, 'i');
      const placed = await driveUntil(id, f, /is built(?: in part)?: (\d+) buildings? placed/, 1_200_000, async (step) => {
        if (step === 'Approve to place' && !bill) bill = logSince(f).match(billRe);
      });
      const qm = logSince(f).match(new RegExp(`district bill ${id} \\S+: (\\{[^\\n]*?\\}) \\(exact (true|false)`));
      quoted = qm ? JSON.parse(qm[1]) : null;
      exact = qm ? qm[2] === 'true' : null;
      if (!placed || !bill || !quoted) return (fail(`${label} placed`, `placed ${!!placed}; bill before approval ${!!bill}; quote ${!!quoted}; ${chatTail(f)}`), null);
      const done = await waitLog(f, new RegExp(`${sd2Re(prop.title)} is built: everything its plan laid out stands`, 'i'), 900_000);
      feeding = false;
      if (!done) return (fail(`${label} placed`, `not built from the stockpile in 15 min; ${chatTail(f)}`), null);
      return placed;
    });
    if (!o) return;
    const { d, prop } = o;
    const region = d.region;
    const spB = await ledger();
    const paid = minusItems(spB?.consumed, spA?.consumed);
    const over = Object.entries(paid).filter(([k, v]) => v > (quoted[k] ?? 0)).map(([k, v]) => `${k} ${v}/${quoted[k] ?? 0}`);
    const same = dgSame(dgCols(d.land), await sd2Outside(region));
    if (Object.keys(paid).length && (sameItems(paid, quoted) || (!exact && over.length === 0)) && same) {
      ok(`${label} built`, `${bill[0].slice(0, 140)} (said before the approval); ${region} built from the stockpile, consumed ${sameItems(paid, quoted) ? '=' : 'within'} its ${exact ? 'exact' : 'inexact'} quote; it owns exactly its region's land (${dgCells(d.land)} columns)`);
    } else return fail(`${label} built`, `consumed ${JSON.stringify(paid).slice(0, 140)}; past its quote ${over.slice(0, 6).join(', ') || 'none'}; land same ${same}`);
    // (2) undone, the client stopped mid-removal; after the restart nothing is asked, and the resumed removal is logged by itself, once
    {
      const ul = `${label} restart mid-undo`;
      await away();
      const before = await ledger();
      const used = minusItems(minusItems(before?.consumed, spA?.consumed), minusItems(plusItems(before?.returned, before?.refundOverflow), plusItems(spA?.returned, spA?.refundOverflow)));
      const n0 = removedCount(id);
      // the player stands in one of its buildings: Architect's removal waits for them (up to 10 min), so the client is stopped mid-removal
      const placedEntry = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === `region:${region}`).at(-1);
      let inBox = null;
      for (const sid of placedEntry?.siteIds ?? []) {
        const m = /stands \(building\) box (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)/.exec(await cmd(`/steward dev site ${sid}`));
        if (m) { inBox = m.slice(1).map(Number); break; }
      }
      if (!inBox) return fail(ul, `no building of ${region} to stand in: ${JSON.stringify(placedEntry?.siteIds)?.slice(0, 120)}`);
      await cmd(`/tp @p ${Math.floor((inBox[0] + inBox[3]) / 2)} ${inBox[1] + 1} ${Math.floor((inBox[2] + inBox[5]) / 2)}`);
      from = logSize();
      await cmd(`/steward undo ${id}`);
      let mid = null;
      for (let i = 0; i < 120 && mid !== 'REMOVING'; i++) { mid = (await regionView(region)).state; if (mid === 'REMOVED') break; await sleep(500); }
      await sleep(5000);
      const midState = (await regionView(region)).state;
      const logged0 = removedCount(id) > n0;
      if (midState !== 'REMOVING' || logged0) { await away(); return fail(ul, `not caught mid-removal: ${midState}, logged ${logged0}; ${chatTail(from)}`); }
      // (E2E-QUIT-GRACE) cut on purpose: no grace before this quit
      await restartClient({ cut: true });
      await cmd('/architect survival on');
      await cmd('/gamemode creative @p');
      // the player steps out after the restart: Architect's resumed removal goes on; nothing is asked of Steward
      await away();
      let gone = null;
      for (let i = 0; i < 600 && !gone; i++) { if (removedCount(id) > n0) gone = settlements().find((x) => x.id === id).log.filter((e) => e.kind === 'PROJECT_REMOVED').at(-1); else await sleep(1000); }
      await sleep(20_000);
      const after = await ledger();
      const got = back(before, after);
      // (CHECK-079) Architect 0.79.0: every give-back enters the stock, so refundOverflow never grows over the refund
      const ovGrew = overflowGrew(before, after);
      const once = removedCount(id) === n0 + 1;
      const given = !dgDistrict(id, d.id);
      const rs = (await regionUntil(region, ['REMOVED'], 30_000))?.state;
      const said = logSince(0).match(/Undone: "[^"\n]*" was taken up while the world was closed[^\n]*/);
      const asked = /\/steward undo|Undone: the village/.test(logSince(0).split('\n').filter((l) => /CHAT/.test(l)).join('\n'));
      const off = await groundBack();
      // (a removed region may no longer be in the state reader: gone reads as removed, as the town's undo does)
      if (!ovGrew && gone && once && given && (rs === 'REMOVED' || rs === undefined) && sameItems(got, used) && off.count === 0 && !asked) {
        ok(ul, `${midState} at the stop; after the restart, with no undo asked: ${gone.text} (logged once${said ? `, said "${said[0].slice(0, 80)}"` : ''}); ${JSON.stringify(got).slice(0, 120)} back = all it drew; the ground as before; ${prop.title} given up`);
      } else fail(ul, `logged ${gone ? gone.text : 'no'} (once ${once}); region ${rs}; given up ${given}; back short ${JSON.stringify(minusItems(used, got))}, over ${JSON.stringify(minusItems(got, used))}; ${off.count} cell(s) differ ${JSON.stringify(off.sample)}; asked again ${asked}; ${chatTail(0)}${ovGrew ? `; ${ovGrew}` : ''}`);
    }
  } finally {
    stop = true;
    if (feeder) await feeder;
    await cmd('/defaultgamemode creative');
    await cmd('/architect survival off');
  }
}

/**
 * (slice SD2, DG's e2e gaps) A quarter's growth, in a creative world: an outpost beside a V town, grown by an addition (its land grows with exactly the
 * land its region took); that growth undone and the client stopped before the land's save (the grown land written back to the save): the sweep reads it
 * again from the region after the restart; two growths, the older one's entry lost across a restart (logged late by the sweep, above the newer one):
 * undo goes head first, the newer then the older, with no loop; then the outpost undone and given up.
 */
async function quarterGrowthFlow() {
  const label = 'quarter growth';
  const t = await sd2Town(label, 94500, 'Grown Camp');
  if (!t) return;
  const { id, c } = t;
  const o = await sd2Outpost(label, id, c, (f) => buildThrough(id, f, `${label} outpost`));
  if (!o) return;
  const { d } = o;
  const region = d.region;
  const grow = async (role) => {
    const q = await dgAsk(id, dgDistrict(id, d.id), role);
    if (!q) return (fail(`${label} ${role}`, 'no proposal in the standing outpost'), null);
    await clearAnimals();
    const known = new Set((settlements().find((x) => x.id === id)?.log ?? []).map((e) => e.siteGroup));
    const f = logSize();
    await cmd(`/steward proposals ${id} accept ${q.key}`);
    const planned = await waitLog(f, new RegExp(`${sd2Re(d.name)} grows: Architect finds room[^\\n]*`, 'i'), 120_000);
    if (!(await buildThrough(id, f, `${label} ${role}`))) return null;
    const op = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && new RegExp(`^revision:${region}:\\d+$`).test(e.siteGroup ?? '') && !known.has(e.siteGroup), 30);
    if (!planned || !op) return (fail(`${label} ${role}`, `planned ${!!planned}; entry ${op?.siteGroup}; ${chatTail(f)}`), null);
    return { op, rid: Number(op.siteGroup.split(':').at(-1)) };
  };
  // (1) a quarter's grown land
  const land0 = dgCols(d.land);
  const out0 = await sd2Outside(region);
  const g = await grow('outpost store');
  if (!g) return;
  let d1 = dgDistrict(id, d.id);
  let out1 = await sd2Outside(region);
  for (let i = 0; i < 30 && !dgSame(dgCols(d1?.land), out1); i++) { await sleep(1000); d1 = dgDistrict(id, d.id); out1 = await sd2Outside(region); }
  if (dgSame(land0, out0) && out1.size > out0.size && dgSame(dgCols(d1?.land), out1)) ok(`${label} land`, `revision ${g.rid} of ${region}: the outpost's land ${land0.size} -> ${dgCells(d1.land)} columns, exactly its region's land.outside`);
  else return fail(`${label} land`, `before ${land0.size} (outside ${out0.size}, same ${dgSame(land0, out0)}); after ${dgCells(d1?.land)} (outside ${out1.size})`);
  // (2) a crash after an undo, before the land's save: the grown land written back to the save, read again after the restart
  {
    const cl = `${label} crash after an undo`;
    const grown = d1.land;
    const gone = await undoOnce(id, c);
    const rv = ((await regionView(region)).revisions ?? []).find((r) => r.rid === g.rid);
    if (!gone || rv?.state !== 'UNDONE') return fail(cl, `undo ${gone ? gone.text : 'not logged'}; revision ${rv?.state}`);
    await quit();
    editSettlement(id, (st) => { st.lands.districts.find((x) => x.id === d.id).land = grown; });
    launch();
    await connect();
    let fixed = false;
    for (let i = 0; i < 90 && !fixed; i++) { fixed = dgSame(dgCols(dgDistrict(id, d.id)?.land), out0) && dgSame(await sd2Outside(region), out0); if (!fixed) await sleep(1000); }
    const once = (settlements().find((x) => x.id === id)?.log ?? []).filter((e) => e.kind === 'PROJECT_REMOVED' && e.siteGroup === g.op.siteGroup).length <= 1;
    if (fixed && once) ok(cl, `${gone.text}; the grown land (${dgCells(grown)} columns) left in the save by a stop read again from ${region} after the restart: ${out0.size} columns`);
    else fail(cl, `land ${dgCells(dgDistrict(id, d.id)?.land)} columns, expected ${out0.size}; removal logged once ${once}`);
  }
  // (3) a late orphan: two growths; the older one's entry lost across a restart, logged late by the sweep above the newer; undo head first, no loop
  {
    const ol = `${label} late orphan`;
    const a1 = await grow('outpost forge');
    if (!a1) return;
    const a2 = await grow('outpost kiln');
    if (!a2) return;
    await quit();
    editSettlement(id, (st) => { st.log = st.log.filter((e) => e.siteGroup !== a1.op.siteGroup); });
    launch();
    await connect();
    const swept = await waitLog(0, new RegExp(`growth ${sd2Re(a1.op.siteGroup)} of ${id} is held by no build and no history entry`), 180_000);
    const late = await entryUntil(id, (e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === a1.op.siteGroup, 120);
    const log = settlements().find((x) => x.id === id)?.log ?? [];
    const above = late && log.findIndex((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === a1.op.siteGroup) > log.findIndex((e) => e.kind === 'PROJECT_PLACED' && e.siteGroup === a2.op.siteGroup);
    if (!swept || !late || !above) return fail(ol, `swept ${!!swept}; logged late ${!!late} (above the newer ${!!above}); ${chatTail(0)}`);
    const first = await undoOnce(id, c);
    const r2 = ((await regionView(region)).revisions ?? []).find((r) => r.rid === a2.rid);
    const r1a = ((await regionView(region)).revisions ?? []).find((r) => r.rid === a1.rid);
    const second = await undoOnce(id, c);
    const r1 = ((await regionView(region)).revisions ?? []).find((r) => r.rid === a1.rid);
    const headFirst = first && (a2.op.siteIds ?? []).every((x) => (first.siteIds ?? []).includes(x)) && r2?.state === 'UNDONE' && r1a?.state !== 'UNDONE';
    if (headFirst && second && r1?.state === 'UNDONE') ok(ol, `${a1.op.siteGroup} logged late above ${a2.op.siteGroup}; undone head first: ${first.text}, then ${second.text}`);
    else fail(ol, `first ${first ? first.text : 'not logged'} (revision ${a2.rid} ${r2?.state}, ${a1.rid} ${r1a?.state}); second ${second ? second.text : 'not logged'} (revision ${a1.rid} ${r1?.state})`);
  }
  // (4) the outpost undone: given up with its region
  const gone = await undoOnce(id, c);
  let given = false;
  for (let i = 0; i < 120 && !given; i++) { given = !dgDistrict(id, d.id); if (!given) await sleep(1000); }
  if (gone && given) ok(`${label} undone`, `${gone.text}; ${d.name} given up`);
  else fail(`${label} undone`, `undo ${gone ? gone.text : 'not logged'}; given up ${given}`);
}

/**
 * (slice SD2, DG's e2e gap) A working module offered in a district, in a creative world: a beside district built at its first building; a crop_farm asked
 * for in talk for that district (the proposal carries the district); accepted, it grows the district's region by a revision whose lot is the catalog's
 * variant ($0, no design); undone by its revision, the district standing.
 */
async function districtModuleFlow() {
  const label = 'district module';
  const t = await sd2Town(label, 97500, 'Module Ward Town', true);
  if (!t) return;
  const { id, c } = t;
  await cmd(`/tp @p ${c.centerX + c.radius + 20} 100 ${c.centerZ}`);
  await dev.request('dev.waitChunks', { timeoutMs: 60_000 });
  let from = logSize();
  await cmd(`/steward district ${id} found E module ward`);
  await waitLog(from, /(Reserved module ward\.[^\n]*|Could not reserve[^\n]*)/, 300_000);
  let d = settlements().find((x) => x.id === id)?.lands?.districts?.find((x) => x.name === 'module ward') ?? null;
  if (d?.state !== 'reserved') return fail(label, `not reserved: ${JSON.stringify(d)?.slice(0, 200)}`);
  const first = await dgAsk(id, d, 'ward hall');
  if (!first) return fail(label, 'no first proposal in the district');
  await clearAnimals();
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${first.key}`);
  if (!(await buildThrough(id, from, `${label} first building`))) return;
  d = dgDistrict(id, d.id);
  if (d?.state !== 'standing' || !d.region) return fail(label, `the district does not stand: ${JSON.stringify(d)?.slice(0, 200)}`);
  // the live catalog (the player's own gate); seeds carried (the farm's crop); the farm asked for in the district in talk (a seeds' offer for the town
  // that came first is declined, one in the district taken as it is)
  const catalog = await cmd('/steward dev modules {}');
  await cmd('/clear @p');
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ}`);
  await cmd('/give @p minecraft:wheat_seeds 16');
  await sleep(5000);
  const auto = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).find((x) => x.module?.moduleId === MODULE) ?? null;
  if (auto && auto.district !== d.id) await cmd(`/steward proposals ${id} decline ${auto.key}`);
  const seen = new Set((settlements().find((x) => x.id === id)?.proposals?.open ?? []).map((q) => q.key));
  const ask = { reply: `A working field in ${d.name}: it is in the inbox.`, intent: 'building', district: d.name,
    building: { role: 'farm', type: 'farm', footprint: 'L', landmark: false }, module: { id: MODULE, params: { crop: 'wheat' } } };
  await cmd(`/steward dev sim_answer talk ${JSON.stringify(ask)}`);
  from = logSize();
  await cmd(`/steward talk ${id} put a working farm in ${d.name}`);
  let q = auto?.district === d.id ? auto : null;
  for (let i = 0; i < 60 && !q; i++) {
    await sleep(1000);
    q = (settlements().find((x) => x.id === id)?.proposals?.open ?? []).find((x) => !seen.has(x.key) && x.module?.moduleId === MODULE) ?? null;
  }
  if (!q || q.district !== d.id) return fail(`${label} offered`, `proposal ${JSON.stringify(q)?.slice(0, 200)}; catalog: ${String(catalog).slice(0, 120)}; open ${JSON.stringify((settlements().find((x) => x.id === id)?.proposals?.open ?? []).map((p) => [p.key, p.district]))}; ${chatTail(from)}`);
  ok(`${label} offered`, `${q.title} in ${d.name} (${q.key}, district ${q.district})`);
  await clearAnimals();
  await cmd(`/tp @p ${c.centerX} ~ ${c.centerZ - c.radius - 40}`);
  from = logSize();
  await cmd(`/steward proposals ${id} accept ${q.key}`);
  const planned = await waitLog(from, new RegExp(`${sd2Re(d.name)} grows: Architect finds room[^\\n]*`, 'i'), 120_000);
  if (!(await buildThrough(id, from, label))) return;
  const gr = await growthOf(id);
  const mods = await moduleSites(gr.op);
  const noDesign = !/Designing|massings|Style bible/.test(logSince(from));
  if (planned && gr.m && gr.m[1] === d.region && gr.rev && mods.length === 1 && mods[0].key === `${MODULE}@1` && noDesign) {
    ok(label, `revision ${gr.m[2]} of ${d.region} (${gr.rev.state}); lot ${mods[0].sid} = ${mods[0].blueprint} (${mods[0].key}, ${JSON.stringify(mods[0].params)}); no design`);
  } else return fail(label, `planned ${!!planned}; entry ${gr.op?.siteGroup} (district region ${d.region}); revision ${JSON.stringify(gr.rev)?.slice(0, 120)}; module sites ${JSON.stringify(mods)}; no design ${noDesign}; ${chatTail(from)}`);
  const gone = await undoOnce(id, c);
  const rv = ((await regionView(d.region)).revisions ?? []).find((r) => String(r.rid) === gr.m[2]);
  const dd = dgDistrict(id, d.id);
  if (gone && rv?.state === 'UNDONE' && dd?.state === 'standing') ok(`${label} undone`, `${gone.text}; revision ${gr.m[2]} UNDONE, ${d.name} still stands`);
  else fail(`${label} undone`, `undo ${gone ? gone.text : 'not logged'}; revision ${rv?.state}; district ${dd?.state}`);
}

/** A matched pipeline step under one name: "1 massing is ready" and "3 massings are ready" are both 'massings are ready'. */
function stepOf(text) {
  return /^massings? (?:are|is) ready$/.test(text) ? 'massings are ready' : text;
}

const flows = [];
let flowsRan = false;
/** Per flow, for summary.json (Architect GX's first step toward EF): its seconds, the 1-minute load at its start, its checks and failures. */
const flowTimes = [];
let flowsAt = 0;
/** (E2E-SPEED) the running flow's start: each check's row in summary.json carries `t`, its seconds into the flow, so a later sweep can see the phases. */
let flowT0 = 0;
/** The running flow's name (E2E-QUIT-GRACE's warnings name it), or null between flows. */
let flowNow = null;
function flowT() { return flowT0 ? { t: Math.round((Date.now() - flowT0) / 1000) } : {}; }
/**
 * Names a flow; runFlows runs them in this order. `needs`: the earlier flows whose world this one builds on (districts needs the settlement proposals
 * describes), pulled into an --only run that picks this flow.
 */
function flow(name, tags, fn, needs = [], { nightlyOnly = null, full = null } = {}) {
  if (flowsRan) throw new Error(`flow ${name} is named after runFlows (or inside a flow): it would never run`);
  for (const n of needs) if (!flows.some((f) => f.name === n)) throw new Error(`flow ${name} needs ${n}, which is not named before it`);
  flows.push({ name, tags, fn, needs, nightlyOnly, full });
}
/**
 * Runs the named flows (`flow` lines name each, for a rerun of what failed; a pulled-in one says which flow needs it). A --clients child (--queue)
 * runs the units its lead hands out instead (queueFlows); `claimed` false (the claim failed, no flows named): it asks for none.
 */
async function runFlows(claimed = true) {
  flowsRan = true;
  flowsAt = Date.now();
  if (QUEUE) return queueFlows(claimed);
  const { why } = planFlows();
  const order = exact ? exact.map((n) => flows.find((f) => f.name === n)).filter(Boolean) : [...flows];
  for (const f of flows) if (!why.has(f.name)) skipped.push(f.name);
  flows.splice(0);
  for (const f of order) {
    if (!why.has(f.name)) continue;
    await runOneFlow(f, why.get(f.name) ? ` (needed by ${why.get(f.name)})` : '');
  }
}

/** One flow: its `flow` line, its checks timed (`t`), its row in summary.json's flows. */
async function runOneFlow(f, note = '') {
  console.log(`flow ${f.name}${note}`);
  const t0 = Date.now();
  flowT0 = t0;
  flowNow = f.name;
  const load = Math.round(os.loadavg()[0] * 10) / 10;
  const before = results.length;
  try {
    await clearAnimals();
    await f.fn();
  } finally {
    const mine = results.slice(before);
    flowT0 = 0;
    flowNow = null;
    flowTimes.push({ name: f.name, seconds: Math.round((Date.now() - t0) / 1000), load, checks: mine.length, failed: mine.filter((r) => !r.ok).length });
  }
}

/** (E2E-QUEUE) How long a --queue child waits for its lead's answer to an ask (it answers at once; a lead that doesn't is gone or stuck). */
const QUEUE_ASK_MS = 120_000;
/** The lead's answer to one ask, {type: 'unit', unit} or {type: 'end'}; null (and a FAIL) when the channel closed or no answer came in time. */
function askLead(msg) {
  return new Promise((resolve) => {
    let timer = null;
    const done = (m, why) => {
      clearTimeout(timer);
      process.off('message', onMsg);
      process.off('disconnect', onGone);
      if (why) fail('queue', why);
      resolve(m);
    };
    const onMsg = (m) => { if (m?.type === 'unit' || m?.type === 'end') done(m); };
    const onGone = () => done(null, 'the lead closed the queue channel (it is gone): no more units');
    process.on('message', onMsg);
    process.on('disconnect', onGone);
    timer = setTimeout(() => done(null, `no answer from the lead within ${QUEUE_ASK_MS / 1000}s: no more units`), QUEUE_ASK_MS);
    try { process.send(msg); } catch (e) { done(null, `could not ask the lead (${e.message}): no more units`); }
  });
}

/**
 * (E2E-QUEUE) A --clients child's flows: asks its lead for a unit, runs its flows in order, says it is done (with its rows, in case this
 * driver's summary never gets written) and asks again, until the lead says there are none left. A flow it doesn't register fails (never a
 * silent skip); a flow that throws ends the child as before (the lead fails that unit and the others go on to the other clients).
 */
async function queueFlows(claimed) {
  const reg = new Map(flows.map((f) => [f.name, f]));
  flows.splice(0);
  if (!claimed) { console.log('queue: the claim failed: no units asked for (the other clients take them)'); return; }
  let done = null;
  for (;;) {
    const m = await askLead({ type: 'next', ...(done ? { done: done.id, rows: done.rows } : {}) });
    if (!m || m.type !== 'unit') break;
    const r0 = results.length, f0 = flowTimes.length;
    for (const n of m.unit.flows) {
      const f = reg.get(n);
      if (!f) { fail('queue', `unit ${m.unit.id} names ${n}, which this run doesn't register`); continue; }
      await runOneFlow(f, ` (unit ${m.unit.id})`);
    }
    done = { id: m.unit.id, rows: { results: results.slice(r0), flows: flowTimes.slice(f0) } };
  }
  // the channel no longer keeps this driver alive: the restart check and the quit follow, then the exit
  try { process.channel?.unref(); } catch {}
}

// ------------------------------------------------------------------ slice EF: faster runs (mod/DEV.md "Faster runs")

const PASSES = path.join(BASE, 'passes.json');
const TIMES = path.join(BASE, 'flow-times.json');
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
/** Flows skipped as unchanged (--skip-unchanged): [{ name, why }]. */
const unchanged = [];
let blocksMemo = null;

/** e2e.mjs's top-level code blocks, with each identifier imported from tools/lib standing for its whole module. */
function e2eBlocks() {
  if (blocksMemo) return blocksMemo;
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  blocksMemo = codeBlocks(src);
  for (const m of src.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'(\.\/lib\/[^']+)'/gm)) {
    const text = fs.readFileSync(path.join(ROOT, 'tools', m[2]), 'utf8');
    for (const id of m[1].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean)) blocksMemo[id] = text;
  }
  return blocksMemo;
}

/** A flow's code: the blocks its body reaches, and those of the flows it needs. */
function flowCode(f) {
  const blocks = e2eBlocks();
  const roots = [f, ...(f.needs ?? []).map((n) => flows.find((x) => x.name === n)).filter(Boolean)];
  const text = roots.map((r) => r.fn.toString()).join('\n');
  const names = closureOf(blocks, text);
  return { names, text: text + '\n' + names.map((n) => `// ${n}\n${blocks[n]}`).join('\n') };
}

/** The run's inputs that are not one flow's: the jar's sha, the Architect pin, the mod's sources, the harness lib (tools/lib/*.mjs). */
let commonMemo = null;
function commonInputs() {
  if (commonMemo) return commonMemo;
  const libs = path.join(ROOT, 'mod', 'build', 'libs');
  let jar = null;
  try {
    const jars = fs.readdirSync(libs).filter((n) => n.endsWith('.jar') && !/-(sources|dev)\.jar$/.test(n)).map((n) => path.join(libs, n));
    jars.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (jars.length) jar = hashText(fs.readFileSync(jars[0]));
  } catch {}
  const props = fs.readFileSync(path.join(ROOT, 'mod', 'gradle.properties'), 'utf8');
  const pinOf = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(props)?.[1]?.trim() ?? '';
  let rcJar = '';
  try { if (process.env.ARCHITECT_JAR) rcJar = hashText(fs.readFileSync(process.env.ARCHITECT_JAR)); } catch { rcJar = 'unreadable'; }
  const pin = `architect ${pinOf('architect_version')}${rcJar ? ` jar ${rcJar}` : ''}; lab-ui ${pinOf('lab_ui_version')}`;
  const src = hashPaths(ROOT, ['mod/src/main', 'mod/src/client', 'mod/build.gradle', 'mod/settings.gradle', 'mod/gradle.properties']);
  return (commonMemo = { jar, pin, src, lib: hashLib(ROOT) });
}

/** A flow's key parts for passes.json: its code block, its fixtures, the mod sources, the harness lib, the jar, the pin. */
function flowKey(f) {
  const code = flowCode(f);
  const c = commonInputs();
  return { block: hashText(code.text), fixtures: hashPaths(ROOT, fixtureRefs(code.text)), src: c.src, lib: c.lib, jar: c.jar, pin: c.pin };
}

/**
 * What runs: pickFlows' choice (--only) or a --clients run's exact list, less the unchanged flows with --skip-unchanged (printed with why; a
 * flow a running one needs still runs). The sanity set is not a flow: it always runs.
 */
let planMemo = null;
function planFlows() {
  if (planMemo) return planMemo;
  let why = exact ? new Map(exact.map((n) => [n, ''])) : fastTier ? fastPick(flows, only) : pickFlows(flows, only);
  if (fastTier && !exact) {
    for (const [n, w] of fastTouched()) {
      if (!why.has(n)) { why.set(n, ''); console.log(`--fast: ${n} touched (${w})`); }
    }
    for (const f of flows) if (why.has(f.name)) for (const n of f.needs ?? []) if (!why.has(n)) why.set(n, f.name);
    why = new Map(flows.filter((f) => why.has(f.name)).map((f) => [f.name, why.get(f.name)]));
    const missing = fastNames().filter((n) => !flows.some((f) => f.name === n));
    if (missing.length) throw new Error(`--fast: the fast set names flows e2e.mjs doesn't: ${missing.join(', ')}`);
    console.log(`--fast (light-only batches; never a strict batch): ${[...why.keys()].join(', ')}${only ? ` (with --only ${only.join(',')})` : ''}, plus the sanity set`);
  }
  // (B092-LEFT, Noah via parent 11-21) a nightly-only flow (a known upstream fault makes it fail at random) runs in the nightly (E2E_NIGHTLY=1) or
  // when --only names it exactly; otherwise it is skipped with its reason, so a batch or slice run isn't failed by it
  // (E2E-SPEED, Noah 11-21) a full-tier flow runs with --full or in the nightly; otherwise skipped the same way (tierSkips, docs/SPEED-CUTS.md)
  if (!exact) {
    for (const sk of tierSkips(flows, why, { nightly: process.env.E2E_NIGHTLY === '1', full: fullTier, only })) {
      why.delete(sk.name);
      console.log(`skip ${sk.name}: ${sk.why}`);
    }
  }
  if (skipUnchanged && !exact) {
    const last = readJson(PASSES, {})[mode] ?? {};
    const skips = {};
    const reasons = {};
    for (const f of flows) {
      if (!why.has(f.name)) continue;
      const d = skipDecision(f, flowKey(f), last[f.name]);
      reasons[f.name] = d.why;
      if (d.skip) skips[f.name] = true;
      else console.log(`runs ${f.name}: ${d.why}`);
    }
    const r = applySkips(flows, why, skips);
    for (const n of Object.keys(skips)) if (r.run.has(n)) console.log(`runs ${n}: unchanged, but ${r.run.get(n)} needs it`);
    for (const n of r.skipped) { unchanged.push({ name: n, why: reasons[n] }); console.log(`skip ${n}: ${reasons[n]}`); }
    console.log(`--skip-unchanged: ${r.skipped.length} flow(s) skipped, ${r.run.size} run (the sanity set always runs)`);
    why = r.run;
  }
  return (planMemo = { why });
}

/**
 * (E2E-SPEED-2) The flows this batch touched by file since --touched-base (default: the merge base with main): a block of e2e.mjs or a tools/lib
 * module its code reaches changed, or one of its fixtures (touchedByFiles). Mod sources map to no flow: the batch names those with --only words.
 * A base git can't read fails the run (never a silent "nothing touched"). -> Map name -> why.
 */
function fastTouched() {
  if (touchedBase === 'none') return new Map();
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let base;
  try {
    base = touchedBase || git('merge-base', 'HEAD', 'main').trim();
    git('rev-parse', '--verify', `${base}^{commit}`);
  } catch (e) {
    throw new Error(`--fast: the touched base ${touchedBase || 'merge-base HEAD main'} can't be read (${String(e.stderr ?? e.message).trim().split('\n')[0]}); pass --touched-base <ref>, or none`);
  }
  const changed = git('diff', '--name-only', base).split('\n').filter(Boolean);
  const show = (rel) => { try { return git('show', `${base}:${rel}`); } catch { return null; } };
  const baseSrc = show('tools/e2e.mjs') ?? '';
  const baseBlocks = blocksWithLibs(baseSrc, (r) => show(path.posix.join('tools', r)));
  const closures = {};
  for (const f of flows) { const c = flowCode(f); closures[f.name] = { names: c.names, fixtures: fixtureRefs(c.text) }; }
  const { touched, harness } = touchedByFiles({ list: flows, closures, base: baseBlocks, head: e2eBlocks(), changed });
  console.log(`--fast: ${changed.length} file(s) changed since ${base.slice(0, 12)}; ${touched.size} flow(s) touched by file${harness.length ? `; harness code changed (every flow runs it, the sanity and fast sets cover it): ${harness.slice(0, 8).join(', ')}${harness.length > 8 ? ` +${harness.length - 8}` : ''}` : ''}`);
  return touched;
}

/** The last seconds of each flow: ET's last summary, then flow-times.json (every run's, newest kept); E2E_TIMES names another summary or times file. */
function flowSeconds() {
  // (E2E-SPEED) the committed baseline first: a fresh worktree (every batch) had none, so its lanes were packed blind (b093: c1 7073 s, c2 4388 s)
  const files = [path.join(ROOT, 'tools', 'flow-times-baseline.json'), path.join(BASE, 'summary.json'), TIMES, process.env.E2E_TIMES].filter(Boolean);
  return mergeFlowSeconds(files.map((f) => readJson(f, null)));
}

/** After a run (not a client of a --clients run): each flow's seconds into flow-times.json, each passed flow's key into passes.json. */
function recordRun(flowRows) {
  const times = readJson(TIMES, {});
  const passes = readJson(PASSES, {});
  passes[mode] ??= {};
  const at = new Date().toISOString();
  const byName = new Map(flowKeys.map((k) => [k.name, k.key]));
  for (const r of flowRows) {
    // (E2E-QUEUE) a queue FAIL row has no time (null): the flow's last real time stays
    if (Number.isFinite(r.seconds)) times[r.name] = { seconds: r.seconds, at, mode, ...(r.client ? { client: r.client } : {}) };
    if (r.failed === 0 && r.checks > 0 && byName.has(r.name)) passes[mode][r.name] = { at, ...byName.get(r.name) };
    else if (r.failed > 0) delete passes[mode][r.name];
  }
  fs.mkdirSync(BASE, { recursive: true });
  fs.writeFileSync(TIMES, JSON.stringify(times, null, 2));
  fs.writeFileSync(PASSES, JSON.stringify(passes, null, 2));
}
/** The keys of the flows this run ran, worked out before they ran (the jar, the sources and the fixtures as they were at the start). */
const flowKeys = [];
const keyFlows = (names) => { for (const n of names) { const f = flows.find((x) => x.name === n); if (f) flowKeys.push({ name: n, key: flowKey(f) }); } };

/**
 * A --clients run: the flows in groups (a flow with what it needs, and flows sharing a block that writes fixed names under artifacts/e2e), packed
 * longest first onto the clients, each a child e2e.mjs with its own run dir (client 1: mod/run, client k: mod/run-c<k>), ports and evidence dir
 * (artifacts/e2e/c<k>). Their lines come prefixed [c<k>]; their summaries merge into artifacts/e2e/summary.json, each result naming its client.
 */
async function lead() {
  flowsRan = true;
  const { why } = planFlows();
  const blocks = e2eBlocks();
  const writers = Object.keys(blocks).filter((n) => n !== 'OUT' && n !== 'BASE' && /'artifacts',\s*'e2e'/.test(blocks[n]));
  const touch = new Map(flows.filter((f) => why.has(f.name)).map((f) => [f.name, new Set(flowCode(f).names.filter((n) => writers.includes(n)))]));
  const together = [];
  const names = [...touch.keys()];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) if ([...touch.get(names[i])].some((w) => touch.get(names[j]).has(w))) together.push([names[i], names[j]]);
  const groups = groupFlows(flows, new Set(why.keys()), together);
  const secs = flowSeconds();
  // (E2E-QUEUE) the groups are the queue's units, longest first; each client takes the next one when it is free (per-flow times swing about 40%
  // with load and order, so lanes packed up front came out lopsided: b096 c1 6563 s, c2 3183 s)
  const units = orderUnits(groups, secs);
  const sim = simulateQueue(units, clients, { overhead: LANE_OVERHEAD_S, stagger: stagger || 120 });
  if (sim.lanes.length < clients) console.log(`clients: only ${units.length} unit(s) of flows to share: ${sim.lanes.length} client(s)`);
  for (const f of flows) if (!why.has(f.name) && !unchanged.some((u) => u.name === f.name)) skipped.push(f.name);
  keyFlows([...why.keys()]);
  console.log(`queue: ${units.length} unit(s), longest first (recorded seconds; a unit runs whole, in order, on one client):`);
  for (const u of units) console.log(`  unit ${u.id}: ~${u.seconds}s${u.untimed ? ` (${u.untimed} untimed)` : ''} ${u.flows.join(', ')}`);
  const base = ports ?? null;
  const plan = sim.lanes.map((l, i) => {
    const k = i + 1;
    const sp = base ? base[i] : Number(process.env.STEWARD_PORT ?? 8590) + 2 * i;
    return { k, flows: [], simulated: l, sidecarPort: sp, devPort: sp + 1, gameDir: k === 1 ? path.join(ROOT, 'mod', 'run') : path.join(ROOT, 'mod', laneDirName(k, RUN_TAG)), out: path.join(BASE, `c${k}`) };
  });
  // the nightly's --dry reads these lines (tools/nightly.mjs dryFit): each client's simulated seconds of flows
  for (const c of plan) console.log(`client c${c.k} (${c.sidecarPort}/${c.devPort}, ${path.relative(ROOT, c.gameDir)}): ~${c.simulated.seconds}s recorded${c.simulated.untimed ? `, ${c.simulated.untimed} untimed` : ''}, simulated: units ${c.simulated.units.join(', ') || 'none (the sanity set only)'}`);
  // the projected wall: the queue run greedily against the recorded seconds (each client's start: the stagger, else the queue's 120 s settle, then
  // about 4 min of launch, sanity set and restart)
  console.log(`projected wall ~${Math.round(sim.wall / 60)} min for ${units.reduce((a, u) => a + u.seconds, 0)}s of flows on ${sim.lanes.length} client(s) (clients end ~${sim.lanes.map((l) => Math.round(l.end / 60)).join('/')} min)`);
  if (PLAN) process.exit(0);
  const queue = unitQueue(units, { boundOf: (u) => unitBoundS(u) });
  // slice SQ: one slot per client, held by this lead (its pid) and handed to the client's run (E2E_SLOT_TICKET); a lane whose slot doesn't come
  // runs after c1 on c1's slot, run dir and ports (runLanes), if units are left by then
  const t00 = Date.now();
  // (batch-074 review) the child drivers this lead started, and the client pids each said: a signal stops them (forwarded, bounded, then SIGKILL
  // and their clients by those pids) before the lead's slots go back
  const procs = new Map();
  const stopLane = async (k, p, sig, log) => {
    const out = [`driver ${p.child.pid}: ${await stopPid(p.child.pid, { sig, graceMs: LANE_STOP_MS, exited: childExited(p.child), log })}`];
    if (p.jvm && pidRuns(p.jvm)) out.push(`jvm ${p.jvm}: ${await stopPid(p.jvm, { graceMs: CLIENT_STOP_MS.jvm, same: () => isClientJvm(p.jvm), log })}`);
    if (p.launcher && pidRuns(p.launcher)) out.push(`launcher ${p.launcher}: ${await stopPid(p.launcher, { graceMs: CLIENT_STOP_MS.launcher, same: () => /gradle/i.test(commandOf(p.launcher) ?? ''), log })}`);
    return out;
  };
  onStop(async (sig) => {
    const log = (m) => console.error(m);
    await Promise.all([...procs].map(async ([k, p]) => {
      for (const line of await stopLane(k, p, sig, log)) console.error(`shutdown: client c${k}'s ${line}`);
    }));
  });
  const startLane = async (c, s, host) => {
    const i = c.k - 1;
    if (stagger && i && !host) { const lag = stagger * 1000 * i - (Date.now() - t00); if (lag > 0) await sleep(lag); }
    if (shuttingDownNow()) return { ...c, slot: s.slot ?? null, code: 130, seconds: 0, summary: null };
    // (E2E-QUEUE) a further client with no unit left to take isn't started (a launch, sanity set and restart for nothing)
    if (c.k > 1 && queue.size() === 0) {
      console.log(`client c${c.k}: no units left in the queue: not started`);
      return { ...c, slot: s.slot ?? null, idle: true, code: 0, seconds: 0, summary: null };
    }
    const at = host ?? c;
    if (host) console.log(`client c${c.k}: on c${host.k}'s slot ${s.slot ?? '-'}, run dir and ports, after it`);
    // slice E2E-DISK (batch 091 review P1) and E2E-DISK-2: a lane's run-c<k>-<tag> is named for this run and made now, at its use (mkdir without
    // -p, an owner marker). One already there is not this run's: the lane doesn't run on it (and nothing of it is deleted)
    if (DELETE_LANE_DIRS && !host && c.k > 1) {
      const cl = claimRunDir(at.gameDir, runOwner);
      if (cl.claimed) leadMadeDirs.push(at.gameDir);
      else {
        console.log(`disk: ${path.relative(ROOT, at.gameDir)} isn't this run's: ${cl.why}; client c${c.k} not run`);
        return { ...c, slot: s.slot ?? null, code: 1, seconds: 0, summary: null, refused: `its run dir ${path.relative(ROOT, at.gameDir)} isn't this run's (${cl.why})` };
      }
    }
    fs.mkdirSync(c.out, { recursive: true });
    const args = [fileURLToPath(import.meta.url), mode, '--queue', ...(keepWorld ? ['--keep-world'] : []), ...(fullTier ? ['--full'] : [])];
    const env = { ...process.env, E2E_CLIENT: `c${c.k}`, E2E_LANE_OWNER: JSON.stringify(runOwner), E2E_GAME_DIR: at.gameDir, E2E_OUT: c.out, STEWARD_PORT: String(at.sidecarPort), STEWARD_DEV_PORT: String(at.devPort),
      ...(s.ticket ? { E2E_SLOT_TICKET: s.ticket, E2E_SLOT: String(s.slot ?? '') } : {}) };
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const proc = { child, jvm: null, launcher: null };
    procs.set(c.k, proc);
    child.on('close', () => { if (procs.get(c.k) === proc) procs.delete(c.k); });
    // (E2E-QUEUE) this client's side of the queue: its asks answered, each wait bounded (its start, each unit, its end); past a bound the client
    // is stopped by pid, its unit FAILs and the rest go on to the other clients
    const client = `c${c.k}`;
    const session = laneSession(queue, client, {
      send: (m) => { try { child.send(m); } catch (e) { console.log(`queue: ${client}: could not answer (${e.message})`); } },
      stop: (why) => {
        console.log(`queue: ${client}: stopping it: ${why}`);
        stopLane(c.k, proc, 'SIGTERM', (m) => console.log(m)).then((lines) => { for (const line of lines) console.log(`queue: ${client}'s ${line}`); });
      },
      log: (m) => console.log(m),
    });
    child.on('message', (m) => session.message(m));
    const ticker = setInterval(() => session.tick(), 5000);
    const said = (line) => {
      const m = /^e2e-client: jvm (\d+|-) launcher (\d+|-)/.exec(line);
      if (m) { proc.jvm = m[1] === '-' ? null : Number(m[1]); proc.launcher = m[2] === '-' ? null : Number(m[2]); }
    };
    const prefix = (stream, to) => {
      let buf = '';
      stream.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\n')) >= 0) { said(buf.slice(0, n)); to.write(`[c${c.k}] ${buf.slice(0, n)}\n`); buf = buf.slice(n + 1); } });
      stream.on('end', () => { if (buf) to.write(`[c${c.k}] ${buf}\n`); });
    };
    prefix(child.stdout, process.stdout);
    prefix(child.stderr, process.stderr);
    const t0 = Date.now();
    const code = await new Promise((r) => child.on('close', (x) => r(x ?? 1)));
    clearInterval(ticker);
    session.close(code);
    // (E2E-SPEED-2 item 5) a child that ended without emptying its RAM-disk sidecar dir (SIGKILLed past its stop bound): emptied here, proven its
    // (this lane's game dir in the marker, the child's pid, gone, no JVM on the dir); a failed lane's evidence into its kept world first
    // this child's summary only (one SIGKILLed leaves the last run's in place): written after its spawn
    const sumNow = ((x) => (Date.parse(x?.at ?? '') >= t0 ? x : null))(readJson(path.join(c.out, 'summary.json'), null));
    const keptWorld = sumNow?.cleanup?.kept?.find((k) => k.what === 'the e2e world' && path.resolve(path.dirname(k.path)) === path.resolve(at.gameDir, 'saves'))?.path;
    const reap = reapSidecar(at.gameDir, { pid: child.pid, ...(keptWorld && !fs.existsSync(path.join(keptWorld, 'steward-sidecar-evidence')) ? { evidenceTo: path.join(keptWorld, 'steward-sidecar-evidence') } : {}) });
    if (reap.outcome === 'emptied' || reap.outcome === 'live' || reap.outcome === 'failed') console.log(`tmp: client c${c.k}'s sidecar dir ${reap.dir ?? '?'}: ${reap.outcome}${reap.why ? ` (${reap.why})` : ''}`);
    const taken = queue.taken(client);
    const streamed = { results: [], flows: [] };
    for (const u of taken) { const r = session.rows.get(u.id); if (r) { streamed.results.push(...(r.results ?? [])); streamed.flows.push(...(r.flows ?? [])); } }
    const queueRows = queueFailRows({ client, fails: session.fails, taken, summaryFlows: sumNow ? sumNow.flows ?? [] : null });
    // a lane the lead failed a unit on holds its run dir and world, whatever its own exit (laneRunDirs reads the code)
    const exit = code === 0 && queueRows.results.length ? 1 : code;
    return { ...c, ...(host ? { gameDir: at.gameDir, sidecarPort: at.sidecarPort, devPort: at.devPort, borrowed: `c${host.k}` } : {}), slot: s.slot ?? null, code: exit,
      seconds: Math.round((Date.now() - t0) / 1000), summary: sumNow, flows: taken.flatMap((u) => u.flows), units: taken.map((u) => ({ id: u.id, status: u.status, ranS: u.ranS })),
      packed: taken.reduce((a, u) => a + u.seconds, 0), streamed, queueRows };
  };
  // a Ctrl-C or kill of the lead stops its clients' runs (each quits its own client); its slots are released on the way out (slot-queue)
  const rows = await runLanes(plan, {
    acquire: async (c, i) => (i === 0 && inheritedSlot()) || acquireSlot(`e2e ${mode} c${c.k}`, { root: ROOT }),
    start: startLane,
    release: (t) => releaseSlot(t),
  });
  // (E2E-QUEUE) units no client took (every client gone first) FAIL, each flow named: never a silent skip
  queueLeft = queue.drain('never run: no client was left to take it');
  for (const u of queueLeft) console.log(`queue: unit ${u.id} (${u.flows.join(', ')}) never run: no client was left to take it`);
  return rows.map((r) => ({ ...r.result, ...(r.waited ? { waited: r.waited } : {}) }));
}
/** (E2E-QUEUE) The units a --clients lead's queue still held when every client was gone. */
let queueLeft = [];
let laneRuns = null;
/** The run-c<k>-<tag> dirs a --clients lead claimed this run (slice E2E-DISK; batch 091 review P1: claimed at their use, with runOwner's marker). */
let leadMadeDirs = [];
// (batch-074 review) the signals are the shutdown coordinator's: this driver's client (or a lead's child drivers) stops first, then the slots, then
// the sidecar data
installShutdown();
if (!LEAD) onStop(() => stopClient());
try {
  // a --clients lead only names the flows (no game of its own): its clients run the sanity set and the flows
  if (!LEAD) {
    // (fix round, GPT P1 #1) a lead's lane dir only for the child that lead started (its owner marker), before anything is made or removed
    const lane = laneUse({ gameDir: GAME, modDir: path.join(ROOT, 'mod'), laneOwner: process.env.E2E_LANE_OWNER });
    if (lane) throw new Error(lane);
    await preflight();
    freshWorld();
    ensureStubEntry();
    await takeSlot();
    await ramFloor();
    launch();
    await connect();
    const r = await cmd('/steward status');
    if (/ok/.test(r)) ok('status', r.split(' | ')[0]);
    else fail('status', r);
  }
  // the sanity set, always run: status (above), the claim and its steward, Expand, the restart
  const id = LEAD ? 'lead' : await claimAndSteward();
  if (id) {
    if (!LEAD) await expand(id);
    await flow('stone-recipe', 'screens', () => stoneRecipe());
    await flow('inbox', 'screens', () => inboxScreen());
    await flow('shared-hud', 'screens inbox hud jobs', () => sharedHud());
    await flow('tour-talk', 'keys tour', () => tourTalk(id));
    if (mode === 'free') {
      await flow('place', 'update revert undo screens', () => placeUpdateUndo(id));
      await flow('ui-actions', 'screens place undo revert', () => uiActions(id));
      await flow('steward-life', 'sit sleep walk', () => stewardLife(id));
      await flow('proposals', 'farm', () => proposals(id));
      // districts builds on the settlement proposals describes (its own run alone says "Describe set_1 first")
      await flow('districts', 'protect road layout', () => districts(id), ['proposals']);
      await flow('player-builds', 'protect', () => playerBuilds(id));
      await flow('talk', 'screens', () => talk(id));
      await flow('ui-pr', 'screens text palette', () => uiPr(id), ['ui-actions']);
      await flow('repair', 'repair dr', () => repairLook(id));
    }
    else {
      // stub: the first settlement's whole paid flow; the flows after it build their own
      await flow('stub', 'paid card plan wall revision undo', () => stubFlow(id));
      await flow('village', 'plan realise', () => villageFlow());
      await flow('village-orphan', 'village orphan restart sweep', () => villageOrphanFlow());
      await flow('growth', 'growth region realise undo replan orphan', () => growthFlow());
      await flow('adopt', 'adopt growth region undo', () => adoptFlow());
      await flow('adopt-ns', 'adopt growth region undo street north-south', () => adoptNorthSouthFlow(), ['adopt']);
      await flow('plan-ns', 'north-south adopt plan region undo', () => planNorthSouthFlow());
      await flow('addition-ns', 'north-south adopt street legacy undo', () => additionNorthSouthFlow());
      await flow('module-ns', 'north-south adopt module growth farm water undo', () => moduleNorthSouthFlow());
      await flow('follow', 'copies source update revert version', () => followFlow());
      await flow('land', 'land check perception inbox talk', () => landFlow());
      await flow('plan-build', 'plan', () => planBuildFlow());
      await flow('street-hint', 'plan grid wall nofit', () => streetHintFlow());
      await flow('compose-words', 'plan card', () => composeWordsFlow());
      await flow('wall-offer', 'wall plan', () => wallOfferFlow());
      await flow('farm-pond', 'water', () => farmPondFlow());
      await flow('ditch', 'water', () => ditchFlow());
      await flow('irrigation', 'water farm', () => irrigationFlow());
      await flow('palette', 'material plan', () => paletteFlow());
      await flow('grove', 'plan', () => groveFlow());
      await flow('grove-coral', 'plan survival stockpile bill', () => groveCoralFlow());
      await flow('districts-plan', 'district plan', () => districtsPlanFlow());
      await flow('plan-check', 'plan', () => planCheckFlow());
      await flow('survival', 'stockpile bill refund growth wall', () => survivalFlow());
      await flow('supplied-plan', 'survival stockpile bill', () => suppliedPlanFlow());
      await flow('supplied-growth', 'survival stockpile bill refund growth', () => suppliedGrowthFlow());
      await flow('plan-growth', 'planlot', () => suppliedGrowthFlow('plan'));
      await flow('module', 'module growth farm talk undo', () => moduleFlow());
      await flow('module-adopt', 'module adopt growth farm water undo', () => moduleAdoptFlow());
      await flow('module-survival', 'module survival stockpile bill refund', () => moduleSurvivalFlow());
      await flow('module-cap', 'module survival stockpile bill cap crash growth', () => moduleCapFlow());
      await flow('module-hall', 'module hall growth undo', () => moduleHallFlow());
      await flow('module-hall-sort', 'module hall sort growth undo', () => moduleHallSortFlow());
      await flow('adopt-survival', 'adopt survival stockpile bill refund growth restart undo', () => adoptSurvivalFlow());
      await flow('module-survival-street', 'module adopt survival stockpile bill refund water farm', () => moduleSurvivalStreetFlow());
      await flow('module-hall-survival', 'module hall survival stockpile bill refund', () => moduleHallSurvivalFlow());
      await flow('composed-modules', 'composed module farm hall plan water undo', () => composedModulesFlow());
      await flow('composed-modules-survival', 'composed module farm survival stockpile bill refund', () => composedModulesSurvivalFlow());
      // (CHECK-079) Architect LIFT-S-1: a composed sorting hall halted uncleanly with its fill half stocked, restarted, then finished
      await flow('composed-hall-fill-restart', 'composed module hall survival stockpile bill refund restart crash fill', () => composedModulesSurvivalFlow({ fillHalt: true }));
      await flow('composed-modules-street', 'composed module farm hall uneven street', () => composedModulesStreetFlow());
      // (slice M5-SCULPT-2) a sculpt card whose kept plan carries the shaping (fixture 1's carved river) takes the plan, keeping the hall and the river
      await flow('composed-sculpt', 'composed module hall sculpt plan water undo', () => composedSculptFlow());
      await flow('composed-sculpt-survival', 'composed module hall sculpt survival stockpile bill refund water', () => composedSculptSurvivalFlow());
      // (B092-FIX, batch 092 GPT review P2) the same town halted uncleanly part way through the river's paid lining, restarted, finished and undone
      // (E2E-SPEED-2, Noah 11-22: "Nightly-only until PLR") the lining-halt crash hit B092L-1 too; back in batch runs at the 0.91.0 pin, which carries PLR
      await flow('composed-sculpt-survival-crash', 'composed module hall sculpt survival stockpile bill refund water restart crash', () => composedSculptSurvivalFlow({ crash: true }));
      // (B092-LEFT) a stale artifact on a sculpt site: stopped before any re-check, pin, quote, realise or spend; a new Start plans it anew
      // (B092-LEFT, batch 092 GPT review P2) the crash points left: during the free carve, the free water, and the undo's refund crediting
      // (ARCHITECT-ASKS 11-21) was nightly-only for the orphaned 'placing' terrain site after a mid-carve halt; back in batch runs at the 0.91.0 pin (PLR)
      await flow('composed-sculpt-crash-carve', 'composed module hall sculpt survival stockpile bill refund water restart crash', () => composedSculptSurvivalFlow({ crash: 'carve' }));
      await flow('composed-sculpt-crash-water', 'composed module hall sculpt survival stockpile bill refund water restart crash', () => composedSculptSurvivalFlow({ crash: 'water' }));
      await flow('composed-sculpt-crash-refund', 'composed module hall sculpt survival stockpile bill refund undo restart crash', () => composedSculptSurvivalFlow({ crash: 'refund' }));
      await flow('composed-sculpt-stale', 'composed module hall sculpt survival stockpile bill stale', () => composedSculptStaleFlow());
      // (slice MODULE-TYPE-2) a bare module-type plan lot the catalog doesn't offer: left out of the first build, said, the rest built
      await flow('composed-unoffered', 'composed module farm plan first-build left out', () => composedUnofferedFlow());
      // (slice M5a; LIFT-S) a composed farm's bill from materials held, kept across a restart, re-checked stale and realised under its lot cap
      await flow('composed-modules-restart', 'composed module farm survival stockpile bill restart', () => composedModulesRestartFlow());
      await flow('copper-lots', 'plan material', () => copperLotsFlow());
      await flow('discard', 'plan undo', () => discardFlow());
      await flow('beside', 'plan', () => besideFlow());
      await flow('revision', 'plan version revert', () => revisionFlow());
      await flow('district-region', 'district region', () => districtRegionFlow());
      await flow('district-growth', 'district districts growth region undo restart', () => districtGrowthFlow());
      await flow('survival-district', 'survival districts district growth stockpile bill refund undo restart', () => survivalDistrictFlow());
      await flow('plan-district', 'plan districts district survival stockpile bill refund undo', () => planDistrictFlow());
      await flow('quarter', 'district wall', () => quarterFlow());
      await flow('survival-quarter', 'quarter survival district stockpile bill refund undo restart', () => survivalQuarterFlow());
      await flow('quarter-growth', 'quarter district districts growth undo restart orphan', () => quarterGrowthFlow());
      await flow('district-module', 'district districts module farm growth undo', () => districtModuleFlow());
      await flow('wall-lots', 'wall gatehouse gate', () => wallLotsFlow());
      await flow('gate-mech', 'gate wall mechanism portcullis undo', () => gateMechFlow());
      await flow('gate-mech-lots', 'gate wall mechanism portcullis undo', () => gateMechFlow('lots'));
      await flow('gate-mech-swing', 'gate wall mechanism swing undo', () => gateMechFlow('swing'));
      await flow('survival-mech', 'survival gate wall mechanism portcullis bill refund', () => survivalMechFlow());
      await flow('survival-mech-swing', 'survival gate wall mechanism swing bill refund', () => survivalMechFlow('swing'));
      await flow('survival-mech-wall', 'survival gate wall mechanism swing gatemech bill refund', () => survivalMechFlow('wall'));
      await flow('drawbridge', 'bridge drawbridge gate moat water mechanism undo catalogue', () => gateMechFlow('drawbridge'));
      await flow('survival-drawbridge', 'survival bridge drawbridge gate moat water mechanism bill refund', () => survivalMechFlow('drawbridge'));
      await flow('stock-save', 'stockpile supplied save', () => stockSaveFlow(), ['supplied-plan']);
    }
  }
  await flow('migrated-steward', 'save migration', () => migratedSteward());
  if (LEAD) laneRuns = await lead();
  else {
    if (!CLIENT) keyFlows([...planFlows().why.keys()]);
    await runFlows(!!id);
    await restartRestore();
  }
} catch (e) {
  // a slot that never came: the run didn't start, which is a wait and not a FAIL
  if (e.code === 'SLOT_TIMEOUT') slotWait = e.record;
  else fail(e.check ?? 'run', e.message);
} finally {
  // a signal's shutdown owns the way out (its stop, release and cleanup, in that order, then the exit): nothing here may release or remove first,
  // checked again after each await (fix-check P2: a signal during the quit)
  const park = async () => { if (shuttingDownNow()) await new Promise(() => setInterval(() => {}, 1000)); };
  await park();
  try {
    await quit();
  } catch {
    // already gone
  }
  await park();
  if (client && client.exitCode === null) client.kill();
  // the client is done for good: its slot goes back (an owner's slot is the owner's to release)
  if (slot?.ticket && !slot.inherited) releaseSlot(slot.ticket);
  // (E2E-SPEED-2 item 5) a failed run's small sidecar evidence (logs, job JSON) goes into its kept world first, on the main disk
  if (!LEAD && sidecarDir?.mode === 'ram' && results.some((r) => !r.ok) && fs.existsSync(WORLD) && !E2E_WORLD.protect) {
    const ev = copyEvidence(sidecarDir.dir, path.join(WORLD, 'steward-sidecar-evidence'));
    console.log(`tmp: ${ev.files} evidence file(s) (${Math.round(ev.bytes / 1024)} KiB) copied to ${ev.dest}${ev.skipped ? `, ${ev.skipped} too large or unreadable` : ''}`);
  }
  // the client is gone: this run's sidecar dir goes (slice TMPSWEEP; the exit hook covers the ways out that skip this), retried while a straggler writes
  for (const [dir, how] of await cleanupOwnedSettled()) console.log(`tmp: ${how} ${dir}`);
}
const clientRows = [];
if (laneRuns) {
  // the clients' summaries merged: every result and flow names its client; a client that wrote none failed as a whole
  for (const c of laneRuns) {
    if (c.idle) { clientRows.push({ client: `c${c.k}`, slot: c.slot ?? null, idle: 'no units left when its turn came: not started', ports: [c.sidecarPort, c.devPort], flows: [], units: [], seconds: 0, exit: 0 }); continue; }
    const s = c.summary;
    // (E2E-QUEUE) a child with no summary (killed): the rows it sent with each unit it finished stand in for it
    for (const r of s?.results ?? c.streamed?.results ?? []) results.push({ ...r, client: `c${c.k}` });
    for (const f of s?.flows ?? c.streamed?.flows ?? []) flowTimes.push({ ...f, client: `c${c.k}` });
    for (const w of s?.warnings ?? c.streamed?.warnings ?? []) warnings.push({ ...w, client: `c${c.k}` });
    results.push(...(c.queueRows?.results ?? []));
    flowTimes.push(...(c.queueRows?.flows ?? []));
    if (!s) results.push({ check: 'run', ok: false, why: c.refused ? `client c${c.k} not run: ${c.refused}` : `client c${c.k} wrote no summary (exit ${c.code})`, client: `c${c.k}` });
    else if (c.code !== 0 && !(s.failed > 0)) results.push({ check: 'run', ok: false, why: `client c${c.k} exited ${c.code}`, client: `c${c.k}` });
    clientRows.push({ client: `c${c.k}`, slot: c.slot ?? null, ...(c.borrowed ? { borrowed: c.borrowed } : {}), ...(c.waited ? { waited: c.waited } : {}), ports: [c.sidecarPort, c.devPort], gameDir: c.gameDir, flows: c.flows ?? [], units: c.units ?? [], packedSeconds: c.packed ?? 0, seconds: c.seconds, sanitySeconds: s?.sanitySeconds ?? null, exit: c.code, failed: s?.failed ?? null });
  }
}
for (const u of queueLeft) {
  for (const n of u.flows) {
    results.push({ check: `queue ${n}`, ok: false, why: `unit ${u.id} never run: no client was left to take it`, client: 'lead' });
    flowTimes.push({ name: n, seconds: null, load: null, checks: 1, failed: 1, client: 'lead' });
  }
}
const failed = results.filter((r) => !r.ok).length;
const seconds = Math.round((Date.now() - started) / 1000);
// slice E2E-DISK (mod/DEV.md "Disk"): what this run made goes once it passed, its world kept (and named) when it didn't. Each driver cleans its
// own game dir (a --clients lead has none: it merges its clients' records). Only this run's world (kept and said with --keep-world, never the dev world,
// never the game dir's architect/, config or logs) and its temp blueprints; the sidecar data is TMPSWEEP's (removed above, always).
let cleanup = null;
if (!LEAD) {
  const keep = keepReason({ failed, checks: results.length, slotWait: !!slotWait, shuttingDown: shuttingDownNow() });
  const jvm = jvmOnPort();
  // (batch 091 review P2) with --keep-world the world is reported kept ('keep-world'), so a lead never deletes the lane holding it. (E2E-DISK-2)
  // a per-run world goes only while its marker still names this run (read just before the delete); a named one is protected
  const items = runItems({ world: WORLD, saves: path.join(GAME, 'saves'), protect: E2E_WORLD.protect, owner: runOwner, slotWait: !!slotWait, tempInputs, tmp: os.tmpdir() });
  cleanup = cleanupRun(items, { keep, hold: jvm ? `a client JVM (${jvm}) still runs on ${GAME}` : null });
} else if (laneRuns) {
  cleanup = mergeCleanups(laneRuns.map((c) => ({ client: `c${c.k}`, cleanup: c.summary?.cleanup })));
  if (DELETE_LANE_DIRS) addCleanup(cleanup, cleanupRun(laneRunDirs({ modDir: path.join(ROOT, 'mod'), created: leadMadeDirs, lanes: laneRuns, owner: runOwner, tag: RUN_TAG, keepWorld })));
}
if (cleanup) {
  for (const p of cleanup.deleted) console.log(`disk: deleted ${p}`);
  for (const k of cleanup.kept) console.log(`disk: kept ${k.path}${k.client ? ` [${k.client}]` : ''} (${k.why})`);
  for (const f of cleanup.failed) console.log(`disk: not deleted ${f.path ?? '?'}${f.client ? ` [${f.client}]` : ''}: ${f.why}`);
  if (cleanup.note) console.log(`disk: ${cleanup.note}`);
}
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ mode, only, ...(fastTier ? { tier: 'fast' } : {}), skipped, ...(skipUnchanged ? { unchanged } : {}), ...(CLIENT ? { client: CLIENT } : {}), ...(laneRuns ? { clients: clientRows } : {}), ...(slotWait ? { slot: slotWait } : slot ? { slot: { slot: slot.slot ?? null, ticket: slot.ticket ?? null, ...(slot.off ? { off: true } : {}), ...(slot.inherited ? { inherited: true } : {}) } } : {}), at: new Date().toISOString(), seconds, failed, ...(cleanup ? { cleanup } : {}), sanitySeconds: laneRuns ? null : flowsAt ? Math.round((flowsAt - started) / 1000) : null, flows: flowTimes, results, warnings: [...warnings] }, null, 2));
if (!CLIENT) recordRun(flowTimes);
if (laneRuns) {
  const sum = flowTimes.reduce((a, f) => a + (f.seconds ?? 0), 0);
  console.log(`clients: ${clientRows.map((c) => `${c.client} ${c.seconds}s (${c.flows.length} flows)`).join(', ')}; wall ${seconds}s for ${sum}s of flows`);
  for (const r of results.filter((x) => !x.ok)) console.log(`FAIL [${r.client}] ${r.check}: ${r.why}`);
}
if (only) console.log(`only ${only.join(',')}: ${skipped.length} flows skipped`);
for (const w of warnings) console.log(`warning${w.client ? ` [${w.client}]` : ''}${w.flow ? ` (${w.flow})` : ''}: ${w.message}`);
if (slotWait) {
  console.log(`NOT RUN: ${waitLine(slotWait)}; a wait, not a FAIL (summary.json "slot")`);
  process.exit(3);
}
console.log(failed === 0 ? `PASS ${results.length} checks` : `${failed} FAIL of ${results.length}`);
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
