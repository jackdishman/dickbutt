import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Contract } from 'ethers';
import { runCalculator } from '../calculator/engine.js';
import { ERC20_ABI, DISTRIBUTOR_ABI, selectBoundary } from '../calculator/chain.js';
import { Journal, hash } from '../calculator/journal.js';
import { validatePeriodPolicy } from './state.js';

/**
 * Check that every period boundary was chosen by the reviewed schedule, not by the proposer host.
 *
 * The proposer chooses when it runs the calculator, and the journal records that choice. A
 * compromised proposer could pick very short or favourably timed windows. The keeper therefore pins
 * the first boundary block and the cadence in its own reviewed policy:
 *  - record 1 must be the bootstrap at policy.bootstrapBlock, or (when no bootstrap is used) the
 *    non-bootstrap period at policy.firstPeriodBlock;
 *  - bootstrap is allowed only for record 1;
 *  - every later boundary must land within toleranceSeconds of anchor + k * periodSeconds for some
 *    whole k >= 1, and k must strictly increase, so no period can be shorter than
 *    periodSeconds - 2 * toleranceSeconds and no boundary can be timed freely.
 * Missed runs are tolerated: k may skip values, which only lengthens a period.
 */
export function checkPeriodBoundaries(rows, policy) {
  if (!rows.length) throw Error('no calculator journal records');
  const records = rows.map(row => row.record);
  const first = records[0];
  if (policy.bootstrapBlock !== null) {
    if (first.bootstrap !== true) throw Error('period policy requires a bootstrap first period, but the journal starts without one');
    if (first.block.number !== policy.bootstrapBlock) {
      throw Error(`bootstrap period ends at block ${first.block.number}, but the reviewed policy pins block ${policy.bootstrapBlock}`);
    }
  } else {
    if (first.bootstrap === true) throw Error('journal starts with a bootstrap period, but the reviewed policy does not allow one');
    if (first.block.number !== policy.firstPeriodBlock) {
      throw Error(`first period ends at block ${first.block.number}, but the reviewed policy pins block ${policy.firstPeriodBlock}`);
    }
  }
  const anchor = Number(first.periodEndTs);
  if (!Number.isSafeInteger(anchor)) throw Error('first period has no valid end timestamp');
  let previousSlot = 0, previousBlock = first.block.number;
  for (let index = 1; index < records.length; index++) {
    const record = records[index];
    if (record.bootstrap === true) throw Error(`period ${index + 1} claims bootstrap; bootstrap is only valid for the first period`);
    if (!(record.block.number > previousBlock)) throw Error(`period ${index + 1} does not advance the boundary block`);
    previousBlock = record.block.number;
    const elapsed = Number(record.periodEndTs) - anchor;
    const slot = Math.round(elapsed / policy.periodSeconds);
    if (slot < 1 || Math.abs(elapsed - slot * policy.periodSeconds) > policy.toleranceSeconds) {
      throw Error(`period ${index + 1} ends ${elapsed}s after the anchor, off the reviewed ${policy.periodSeconds}s cadence by more than ${policy.toleranceSeconds}s; no transaction authorized`);
    }
    if (slot <= previousSlot) throw Error(`period ${index + 1} falls in the same cadence slot as the previous period; no transaction authorized`);
    previousSlot = slot;
  }
}


/**
 * Rebuild each period from chain data and a separately reviewed configuration.
 * Journal hashes establish consistency, not whether its proposed recipients held DICK.
 * No journal-supplied balance, share, reserve or payout is used as calculation input.
 *
 * Replay is incremental: periods already verified by this keeper are recorded in a keeper-owned,
 * hash-sealed checkpoint together with the exact records the keeper itself rebuilt. A later run
 * restores those rebuilt records into its scratch journal and replays only periods appended since.
 * The checkpoint is honoured only if it matches the reviewed config and policy and the journal's
 * hash chain still contains exactly the checkpointed prefix; otherwise verification starts over.
 */
export async function verifyPayoutHistory({rows,config,provider,periodPolicy,state=null,
  token=new Contract(config.token,ERC20_ABI,provider),
  distributor=new Contract(config.distributor,DISTRIBUTOR_ABI,provider),
  rewardTokenFactory=address=>new Contract(address,ERC20_ABI,provider)}) {
  if (!periodPolicy) throw Error('keeper period policy is required for independent history verification; no transaction authorized');
  const policy = validatePeriodPolicy(periodPolicy, config);
  checkPeriodBoundaries(rows, policy);
  const finality = await selectBoundary(provider, config.finalityTag);
  const configHash = hash(config), policyHash = hash(policy);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dickbutt-verified-periods-'));
  let start = 0, rebuiltRows = [];
  try {
    const checkpoint = state?.read('verified-periods.json') ?? null;
    if (checkpoint && checkpoint.version === 1 && checkpoint.configHash === configHash && checkpoint.policyHash === policyHash
        && Array.isArray(checkpoint.journalHashes) && Array.isArray(checkpoint.records)
        && checkpoint.journalHashes.length === checkpoint.records.length
        && checkpoint.journalHashes.length <= rows.length
        && checkpoint.journalHashes.every((h, i) => rows[i].hash === h)) {
      const scratch = new Journal(dir);
      scratch.lock();
      try { for (const record of checkpoint.records) scratch.append(record); }
      finally { scratch.unlock(); }
      rebuiltRows = new Journal(dir).entries();
      start = checkpoint.records.length;
    }
    for (let index = start; index < rows.length; index++) {
      const { record } = rows[index];
      if (record.block.number > finality.number) throw Error('journal period is beyond the selected finality boundary');
      const boundary = await provider.getBlock(record.block.number);
      if (!boundary || boundary.hash !== record.block.hash) throw Error('journal snapshot hash changed');
      // Every contract read and event scan inside runCalculator is pinned to this exact block.
      const snapshotProvider = { getBlock: tag => tag === config.finalityTag ? Promise.resolve(boundary) : provider.getBlock(tag) };
      const rebuilt = await runCalculator({ dir, provider: snapshotProvider, token, distributor, config,
        bootstrap: record.bootstrap === true, rewardTokenFactory });
      if (hash(rebuilt) !== hash(record)) {
        const changed = [...new Set([...Object.keys(rebuilt), ...Object.keys(record)])].filter(key => hash({ value: rebuilt[key] }) !== hash({ value: record[key] }));
        throw Error(`independent payout calculation mismatch at block ${record.block.number} (${changed.join(', ')}); no transaction authorized`);
      }
    }
    rebuiltRows = new Journal(dir).entries();
    if (state && rebuiltRows.length === rows.length) {
      state.write('verified-periods.json', { version: 1, configHash, policyHash,
        journalHashes: rows.map(row => row.hash), records: rebuiltRows.map(row => row.record) });
    }
    return { periods: rows.length, replayed: rows.length - start, cached: start, finalizedThrough: finality.number };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
