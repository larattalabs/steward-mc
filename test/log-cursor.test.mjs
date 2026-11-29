// (T4R-PIN second round, the final review's P2) tools/lib/region-wait.mjs logCursor/readFrom: a relaunch's window is the new log, whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logCursor, readFrom } from '../tools/lib/region-wait.mjs';

test('a relaunch\'s new log is read whole, even once it grew past the old length', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-cursor-'));
  try {
    const log = path.join(dir, 'latest.log');
    fs.writeFileSync(log, 'old 1\nold 2\n');
    const at = logCursor(log);
    // the game renames latest.log at a relaunch and writes a new one, which grows past the old length before it is read
    fs.renameSync(log, path.join(dir, '2026-11-28-1.log'));
    fs.writeFileSync(log, '[said set_2] Undo stopped: x\n' + 'y'.repeat(200) + '\n');
    const t = readFrom(log, at);
    assert.ok(t.startsWith('[said set_2] Undo stopped'), 'the new log\'s start is read');
    assert.doesNotMatch(t, /old 1/);
    // the same file: from the cursor on
    const at2 = logCursor(log);
    fs.appendFileSync(log, 'after\n');
    assert.equal(readFrom(log, at2), 'after\n');
    // no cursor taken (no file then): read whole; no file now: ''
    assert.match(readFrom(log, logCursor(path.join(dir, 'none.log'))), /Undo stopped/);
    assert.equal(readFrom(path.join(dir, 'none.log'), at2), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
