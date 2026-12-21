
import { ethers } from 'ethers';

/**
 * Durable broadcast ledger for the mainnet deployment.
 *
 * A transaction is signed locally, and its nonce, hash, signed bytes and (for deployments) the
 * CREATE address are written to the partial ledger BEFORE it is broadcast. If the process dies in
 * that window, or after broadcast but before mining, a resume finds the recorded attempt and
 * reconciles it by hash and nonce instead of sending the step again under a fresh nonce.
 */

const alreadyKnown = error => /already known|alreadyknown|known transaction|already imported|transaction already exists/i
  .test(`${error?.code ?? ''} ${error?.shortMessage ?? ''} ${error?.message ?? ''}`);

/** Sign a deployment transaction locally and compute its hash and CREATE address. */
export async function signDeployment(deployer, name, artifact, args) {
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, deployer);
  const request = await factory.getDeployTransaction(...args);
  const populated = await deployer.populateTransaction(request);
  const signed = await deployer.signTransaction(populated);
  const nonce = Number(populated.nonce);
  return { signed, hash: ethers.keccak256(signed), nonce,
    address: ethers.getCreateAddress({ from: deployer.address, nonce }) };
}

/** Sign a configuration call locally and record its hash and nonce. */
export async function signCall(deployer, contract, method, args) {
  const request = await contract[method].populateTransaction(...args);
  const populated = await deployer.populateTransaction(request);
  const signed = await deployer.signTransaction(populated);
  return { signed, hash: ethers.keccak256(signed), nonce: Number(populated.nonce) };
}

/** Broadcast recorded signed bytes. Rebroadcasting an already-known transaction is not an error. */
export async function broadcastSigned(provider, signed) {
  try { await provider.broadcastTransaction(signed); return 'broadcast'; }
  catch (error) {
    if (alreadyKnown(error)) return 'already-known';
    throw error;
  }
}

/**
 * Decide what a recorded, not-yet-successful attempt means on resume.
 *  - receipt present: return it (caller checks status)
 *  - nonce not yet consumed: the signed transaction never landed; rebroadcast the same bytes
 *  - nonce consumed by a different transaction, or no signed bytes recorded: refuse and ask for inspection
 */
export async function reconcileAttempt(provider, deployerAddress, attempt, label) {
  const receipt = await provider.getTransactionReceipt(attempt.hash);
  if (receipt) return { receipt, rebroadcast: false };
  if (!attempt.signed || !Number.isSafeInteger(attempt.nonce)) {
    throw Error(`unresolved ${label}: ${attempt.hash} has no receipt and no recorded signed transaction; inspect it before resuming`);
  }
  const [latest, pending] = await Promise.all([
    provider.getTransactionCount(deployerAddress, 'latest'),
    provider.getTransactionCount(deployerAddress, 'pending'),
  ]);
  if (latest <= attempt.nonce && pending <= attempt.nonce) {
    await broadcastSigned(provider, attempt.signed);
    return { receipt: null, rebroadcast: true };
  }
  // The nonce is used or pending under another hash: check once more for our receipt.
  const again = await provider.getTransactionReceipt(attempt.hash);
  if (again) return { receipt: again, rebroadcast: false };
  throw Error(`nonce ${attempt.nonce} for ${label} was consumed by a different transaction and ${attempt.hash} has no receipt; inspect the deployer history before resuming`);
}
