
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateRoles } from '../deployment.js';
import { validateParams, parseMainnetArgs, MAX_BATCH_SIZE } from '../mainnet-deploy.js';
import { reconcileAttempt, signDeployment } from '../deployment-ledger.js';
import { requireReviewedBuildHash, cleanBuildDeployment } from '../clean-build.js';
import { loadDeploymentBuild } from '../deployment-build.js';
import { Wallet } from 'ethers';

const addr = n => '0x' + String(n).padStart(40, '0');
const roles = { owner: addr(1), keeper: addr(2), proposer: addr(3), guardian: addr(1), ops: addr(7), kcGreen: addr(4), cdbVault: addr(5), burnAddress: addr('dead') };

test('proposer and guardian cannot share a key, on Sepolia and mainnet validation alike', async () => {
  assert.deepEqual(validateRoles(roles), []);
  assert.ok(validateRoles({ ...roles, guardian: roles.proposer }).some(e => e.includes('proposer and guardian')));
  const { validateDeployment } = await import('../preflight.js');
  assert.ok(validateDeployment({ ...roles, floorSetter: roles.ops, guardian: roles.proposer }).some(e => e.includes('proposer and guardian')));
});

test('mainnet batch size is capped at the tested maximum of 200', () => {
  assert.equal(MAX_BATCH_SIZE, 200);
  const params = JSON.parse(fs.readFileSync(new URL('../../config/params-mainnet.example.json', import.meta.url)));
  const filled = { ...params, dickbuttDeployBlock: 1, holderThresholdRaw: '1', payoutThresholdRaw: '1', minPayoutRaw: '1', batchSize: 200,
    chunkSize: 2000, curve: 'linear', maxSwapPerCallWei: '1', minSwapIntervalSeconds: 1, floorLowerBoundRaw: '1', lockerMinIntervalSeconds: 1,
    aerodromeMinIntervalSeconds: 1, aerodromeUnlockTime: 1 };
  const over = validateParams({ ...filled, batchSize: 256 });
  assert.ok(over.some(e => e.includes('at most 200')), JSON.stringify(over));
  assert.ok(!validateParams(filled).some(e => e.includes('batchSize')));
});

test('deploy CLI parses --retry-failed and --build-hash and ties retry to resume', () => {
  const base = ['--params', 'p.json'];
  const o = parseMainnetArgs([...base, '--execute', '--resume', '--retry-failed', 'set-keeper', '--retry-failed', 'deploy:FeeSplitter', '--build-hash', '0x' + 'ab'.repeat(32)]);
  assert.deepEqual(o.retryFailed, ['set-keeper', 'deploy:FeeSplitter']);
  assert.equal(o.buildHash, '0x' + 'ab'.repeat(32));
  assert.throws(() => parseMainnetArgs([...base, '--execute', '--retry-failed', 'x']), /requires --resume/);
  assert.throws(() => parseMainnetArgs([...base, '--retry-failed']), /missing value/);
});

test('reviewed build hash is required for execution and must match', () => {
  const actual = '0x' + 'cd'.repeat(32);
  assert.throws(() => requireReviewedBuildHash(undefined, actual, { execute: true }), /required with --execute/);
  requireReviewedBuildHash(undefined, actual, { execute: false });
  assert.throws(() => requireReviewedBuildHash('0x' + 'ce'.repeat(32), actual, { execute: true }), /does not match/);
  assert.throws(() => requireReviewedBuildHash('0x1234', actual, { execute: true }), /32-byte/);
  requireReviewedBuildHash(actual.toUpperCase().replace('0X', '0x'), actual, { execute: true });
});

test('ledger reconciliation rebroadcasts only an unconsumed recorded nonce and refuses ambiguity', async () => {
  const attempt = { hash: '0x' + '11'.repeat(32), nonce: 5, signed: '0x02aa' };
  const calls = [];
  const provider = (receipt, latest, pending) => ({
    getTransactionReceipt: async () => receipt,
    getTransactionCount: async (_a, tag) => (tag === 'latest' ? latest : pending),
    broadcastTransaction: async signed => { calls.push(signed); return {}; },
  });
  const mined = { status: 1 };
  assert.deepEqual(await reconcileAttempt(provider(mined, 6, 6), addr(1), attempt, 'x'), { receipt: mined, rebroadcast: false });
  assert.deepEqual(await reconcileAttempt(provider(null, 5, 5), addr(1), attempt, 'x'), { receipt: null, rebroadcast: true });
  assert.deepEqual(calls, ['0x02aa']);
  await assert.rejects(reconcileAttempt(provider(null, 6, 6), addr(1), attempt, 'x'), /consumed by a different transaction/);
  await assert.rejects(reconcileAttempt(provider(null, 5, 5), addr(1), { hash: attempt.hash }, 'x'), /no recorded signed transaction/);
});

test('a locally signed deployment records the nonce, hash and predicted CREATE address', async () => {
  const wallet = Wallet.createRandom();
  const provider = { getTransactionCount: async () => 3, resolveName: async n => n, getFeeData: async () => ({ gasPrice: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }),
    estimateGas: async () => 100000n, getNetwork: async () => ({ chainId: 8453n }), provider: null };
  const artifact = { abi: [], bytecode: { object: '0x60006000f3' } };
  const signer = { address: wallet.address,
    populateTransaction: async tx => ({ ...tx, nonce: 3, chainId: 8453n, gasLimit: 100000n, gasPrice: 1n, type: 0 }),
    signTransaction: tx => wallet.signTransaction(tx) };
  const prepared = await signDeployment(signer, 'X', artifact, []);
  const { ethers } = await import('ethers');
  assert.equal(prepared.nonce, 3);
  assert.equal(prepared.hash, ethers.keccak256(prepared.signed));
  assert.equal(prepared.address, ethers.getCreateAddress({ from: wallet.address, nonce: 3 }));
  void provider;
});

test('clean build rejects artifacts whose bytecode differs from a fresh compilation', t => {
  const root = path.resolve(new URL('../..', import.meta.url).pathname);
  if (!fs.existsSync(path.join(root, 'out', 'FeeSplitter.sol', 'FeeSplitter.json'))) { t.skip('forge build output missing'); return; }
  const names = ['FeeSplitter'];
  const clean = cleanBuildDeployment(root, names);
  assert.equal(clean.buildHash, loadDeploymentBuild(root, names).buildHash);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-clean-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'src'), path.join(copy, 'src'), { recursive: true });
  fs.cpSync(path.join(root, 'out'), path.join(copy, 'out'), { recursive: true });
  for (const entry of ['foundry.toml', 'node_modules', 'lib']) if (fs.existsSync(path.join(root, entry))) fs.symlinkSync(path.join(root, entry), path.join(copy, entry));
  const file = path.join(copy, 'out', 'FeeSplitter.sol', 'FeeSplitter.json');
  const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
  artifact.bytecode.object = artifact.bytecode.object.slice(0, -2) + (artifact.bytecode.object.endsWith('00') ? '01' : '00');
  fs.writeFileSync(file, JSON.stringify(artifact));
  assert.throws(() => cleanBuildDeployment(copy, names), /does not match a clean build/);
});
