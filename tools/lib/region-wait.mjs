// (E2E-SPEED) reading dev.region.state while waiting on a region (tools/e2e.mjs regionUntil), kept apart for its unit tests.
import fs from 'node:fs';

/**
 * The state a dev.region.state answer stands for. A removed region leaves Architect's live table and is answered {ok: true, missing: true}
 * (RegionsImpl.devState): that reads as REMOVED. Before E2E-SPEED it read as nothing, so every wait for REMOVED ran to its bound (gate-mech:
 * 600 s each) and then passed on `undefined`. A failed call or no answer also reads as REMOVED when that is what is waited for (as before).
 */
export function regionStateOf(v, states) {
  if (v?.view?.state) return v.view.state;
  if (v?.state) return v.state;
  if (v?.missing === true) return 'REMOVED';
  if (states.includes('REMOVED') && (!v || v.ok === false || v.error)) return 'REMOVED';
  return undefined;
}

/**
 * Polls `read()` every `everyMs` until its state is one of `states`, at most `ms`. Returns the answer with `state`; past the bound
 * `{ ..., state: <last state or 'TIMEOUT'>, timedOut: true }`, so a caller that accepted an unknown state no longer passes on a timeout (C14).
 */
export async function regionUntilBy(read, states, ms, { everyMs = 2000, sleep = (t) => new Promise((r) => setTimeout(r, t)), now = Date.now } = {}) {
  let v = null, st;
  for (const end = now() + ms; now() < end;) {
    v = await read().catch(() => null);
    st = regionStateOf(v, states);
    if (states.includes(st)) return { ...(v ?? {}), state: st };
    await sleep(everyMs);
  }
  return { ...(v ?? {}), state: st ?? 'TIMEOUT', timedOut: true };
}

/**
 * A log file after byte `from` (logSize's count), as text. A file shorter than `from` was rolled over since (the game's daily rollover at
 * midnight, or a restart), so all of it is newer: before E2E-SPEED the slice past its end read as nothing (run 2's supplied-growth mode change,
 * at 00:00), and a char slice by a byte offset skipped a little after each non-ASCII char. No file reads as ''.
 */
export function readSince(file, from) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return ''; }
  return (buf.length < from ? buf : buf.subarray(from)).toString('utf8');
}

/**
 * (T4R-PIN second round, the final review's P2) A cursor into a log that survives its rollover: the file's identity (inode) and its length when taken.
 * A relaunch writes a new latest.log, which can grow past the old length before it is read: `readFrom` then reads the new file whole, never from
 * the old length (which skipped its start). No file: a cursor that reads any later file whole.
 */
export function logCursor(file) {
  try { const st = fs.statSync(file); return { ino: st.ino, at: st.size }; } catch { return { ino: null, at: 0 }; }
}

/** The log after `cursor` (logCursor's): the same file from its length on, or a newer file (another inode, or shorter) whole. No file: ''. */
export function readFrom(file, cursor) {
  let st;
  try { st = fs.statSync(file); } catch { return ''; }
  if (!cursor || cursor.ino == null || st.ino !== cursor.ino) return readSince(file, 0);
  return readSince(file, cursor.at ?? 0);
}
