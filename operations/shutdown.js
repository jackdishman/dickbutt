import fs from 'node:fs';

/**
 * Graceful termination for signing CLIs.
 *
 * The console's Stop button and run management send SIGTERM. Node's default action ends the process
 * immediately, which skips every `finally` block: signer lock directories stay behind and block later
 * runs, and a process killed between a broadcast and its recovery-marker write leaves no marker.
 *
 * A CLI registers its lock releases here. While a critical section (broadcast -> durable marker) is
 * open, termination is deferred until the section closes. Outside one, registered locks are removed
 * and the process exits with the conventional 128+signal status.
 */
const releases = new Set();
let installed = false;
let depth = 0;
let pendingSignal = null;

export function installSignalCleanup() {
  if (installed) return;
  installed = true;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (depth > 0) { pendingSignal = signal; return; }
      terminate(signal);
    });
  }
  // Last-resort synchronous cleanup for any other exit path.
  process.on('exit', () => {
    for (const release of releases) {
      try { release(); } catch { /* ignore */ }
    }
  });
}

function terminate(signal) {
  releaseRegisteredLocks();
  process.exit(signal === 'SIGINT' ? 130 : 143);
}

export function registerLockRelease(release) {
  installSignalCleanup();
  releases.add(release);
  return () => { releases.delete(release); release(); };
}

export function releaseRegisteredLocks() {
  for (const release of [...releases].reverse()) {
    releases.delete(release);
    try { release(); } catch { /* best effort during termination */ }
  }
}

/** Run a broadcast and its durable bookkeeping without letting a signal interrupt between them. */
export async function criticalSection(fn) {
  installSignalCleanup();
  depth++;
  try { return await fn(); }
  finally {
    depth--;
    if (depth === 0 && pendingSignal) terminate(pendingSignal);
  }
}

/** Remove a lock directory synchronously; safe to call twice. */
export function removeLock(location) {
  try { fs.rmSync(location, { recursive: true, force: true }); } catch { /* ignore */ }
}
