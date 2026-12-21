import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash, stringify } from '../calculator/journal.js';
import { normalize } from '../calculator/core.js';

/**
 * Keeper-owned state: the reviewed period policy, the checkpoint of independently verified periods,
 * closed-round results and per-recipient payment failures.
 *
 * Everything here lives in a directory the keeper host controls. It must never be part of a journal
 * sync from the proposer host: a checkpoint copied from the proposer would re-introduce exactly the
 * trust the independent replay removes.
 */

export const PERIOD_SECONDS = 6 * 3600; // operations/schedule.js calculates every six hours.

export const FAILURE_POLICY = Object.freeze({
  alertAfter: 5,          // consecutive failed payments before a recipient is quarantined and alerted
  baseBackoffSeconds: 60, // first retry delay; doubles per consecutive failure
  maxBackoffSeconds: 6 * 3600,
});

const POLICY_KEYS = ['version', 'chainId', 'distributor', 'periodSeconds', 'toleranceSeconds', 'bootstrapBlock', 'firstPeriodBlock'];

/** Load and validate the keeper's reviewed period policy. Fails closed when absent or malformed. */
export function loadPeriodPolicy(file, config) {
  if (!file) throw Error('keeper period policy is required: pass --period-policy <file> (reviewed cadence, tolerance and bootstrap block)');
  let policy;
  try { policy = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw Error(`keeper period policy unreadable: ${error.message}`); }
  return validatePeriodPolicy(policy, config);
}

export function validatePeriodPolicy(policy, config) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw Error('keeper period policy must be a JSON object');
  const keys = Object.keys(policy);
  const unknown = keys.filter(key => !POLICY_KEYS.includes(key) && !key.startsWith('_'));
  if (unknown.length) throw Error(`keeper period policy has unknown fields: ${unknown.join(', ')}`);
  if (policy.version !== 1) throw Error('keeper period policy version must be 1');
  if (String(policy.chainId) !== String(config.chainId)) throw Error('keeper period policy chainId does not match calculator config');
  if (typeof policy.distributor !== 'string' || normalize(policy.distributor) !== normalize(config.distributor)) {
    throw Error('keeper period policy distributor does not match calculator config');
  }
  const periodSeconds = policy.periodSeconds ?? PERIOD_SECONDS;
  if (!Number.isSafeInteger(periodSeconds) || periodSeconds < 60) throw Error('keeper period policy periodSeconds must be an integer >= 60');
  const toleranceSeconds = policy.toleranceSeconds;
  if (!Number.isSafeInteger(toleranceSeconds) || toleranceSeconds < 0 || toleranceSeconds * 2 >= periodSeconds) {
    throw Error('keeper period policy toleranceSeconds must be an integer >= 0 and less than half periodSeconds');
  }
  const block = (value, name) => {
    if (value === null || value === undefined) return null;
    if (!Number.isSafeInteger(value) || value < 1) throw Error(`keeper period policy ${name} must be a positive block number or null`);
    return value;
  };
  const bootstrapBlock = block(policy.bootstrapBlock, 'bootstrapBlock');
  const firstPeriodBlock = block(policy.firstPeriodBlock, 'firstPeriodBlock');
  if ((bootstrapBlock === null) === (firstPeriodBlock === null)) {
    throw Error('keeper period policy must pin exactly one of bootstrapBlock (bootstrap used) or firstPeriodBlock (no bootstrap)');
  }
  return { version: 1, chainId: String(policy.chainId), distributor: normalize(policy.distributor),
    periodSeconds, toleranceSeconds, bootstrapBlock, firstPeriodBlock };
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  const dirFd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

/**
 * Open the keeper state directory. Each file is hash-sealed so accidental edits or truncation are
 * detected; a corrupt keeper state stops the run rather than silently falling back to trusting the
 * proposer journal.
 */
export function openKeeperState(dir) {
  const root = path.resolve(dir);
  const file = name => path.join(root, name);
  const read = name => {
    const target = file(name);
    if (!fs.existsSync(target)) return null;
    let sealed;
    try { sealed = JSON.parse(fs.readFileSync(target, 'utf8')); }
    catch { throw Error(`keeper state ${target} is unreadable; inspect it before rerunning`); }
    if (!sealed || typeof sealed !== 'object' || hash(sealed.data) !== sealed.hash) {
      throw Error(`keeper state ${target} failed its integrity check; inspect it before rerunning`);
    }
    return sealed.data;
  };
  const write = (name, data) => atomicWrite(file(name), stringify({ data, hash: hash(data) }));
  return { root, read, write };
}

/** Decide whether a previously failing recipient may be retried now. */
export function failureDecision(entry, nowSeconds, policy = FAILURE_POLICY) {
  if (!entry) return { retry: true };
  if (entry.count >= policy.alertAfter) return { retry: false, quarantined: true };
  if (nowSeconds < entry.nextAttemptAt) return { retry: false, backoff: true };
  return { retry: true };
}

export function recordPaymentFailures(failures, roundId, accounts, nowSeconds, policy = FAILURE_POLICY) {
  const alerts = [];
  for (const account of accounts) {
    const key = `${roundId}:${normalize(account)}`;
    const count = (failures[key]?.count ?? 0) + 1;
    const delay = Math.min(policy.baseBackoffSeconds * 2 ** (count - 1), policy.maxBackoffSeconds);
    failures[key] = { count, lastFailedAt: nowSeconds, nextAttemptAt: nowSeconds + delay };
    if (count >= policy.alertAfter) alerts.push({ roundId, account: normalize(account), failures: count });
  }
  return alerts;
}

export function clearPaymentFailures(failures, roundId, accounts) {
  for (const account of accounts) delete failures[`${roundId}:${normalize(account)}`];
}
