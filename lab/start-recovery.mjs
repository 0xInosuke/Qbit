// Reuse the pinned offline launcher and its process supervision. exec keeps
// the daemon at the same PID so killForTest still interrupts Core directly.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { start } from '../core/test-core.mjs';

export { interruptForRecovery } from './interrupt-recovery.mjs';

export async function startPaused(binary, dir) {
  const root = mkdtempSync(join(tmpdir(), 'qbit-recovery-'));
  try {
    const launcher = join(root, 'start');
    symlinkSync(resolve(binary), join(root, 'qbitd-review'));
    const script = '#!/bin/sh\nexec "${0%/*}/qbitd-review" -walletbroadcast=0 "$@"\n';
    writeFileSync(launcher, script, { flag: 'wx', mode: 0o700 });
    return await start(launcher, dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
