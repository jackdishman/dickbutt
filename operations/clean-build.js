
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadDeploymentBuild } from './deployment-build.js';

/** Same resolution the rehearsal and console use: FORGE_BIN, the bundled or foundryup location, else PATH. */
export function forgeBinary(root, env = process.env) {
  if (env.FORGE_BIN) return env.FORGE_BIN;
  const candidates = [path.join(root, '.tools', 'foundry', 'forge'), path.join(os.homedir(), '.foundry', 'bin', 'forge')];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? 'forge';
}

/**
 * Prove the deployable bytecode was produced from the reviewed sources.
 *
 * loadDeploymentBuild compares source hashes recorded in artifact metadata, but metadata can be
 * left intact while the bytecode is altered. Compile the sources again into an empty temporary
 * output directory and require every artifact the deployment will use to be byte-identical to the
 * freshly compiled one (ABI, creation bytecode and metadata). The build hash must additionally
 * match the separately reviewed value supplied with --build-hash.
 */
export function cleanBuildDeployment(root, names, { forge = forgeBinary(root), outDir = path.join(root, 'out'), load = loadDeploymentBuild } = {}) {
  const local = load(root, names);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dickbutt-clean-build-'));
  try {
    const out = path.join(temp, 'out');
    const result = spawnSync(forge, ['build', '--force', '--out', out, '--cache-path', path.join(temp, 'cache')],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error || result.status !== 0) {
      throw Error(`clean deployment build failed; install Foundry or set FORGE_BIN` + (result.stderr ? `: ${result.stderr.trim().split('\n').slice(-3).join(' ')}` : ''));
    }
    for (const name of names) {
      const freshFile = path.join(out, `${name}.sol`, `${name}.json`);
      if (!fs.existsSync(freshFile)) throw Error(`clean build produced no artifact for ${name}`);
      const fresh = JSON.parse(fs.readFileSync(freshFile, 'utf8'));
      const current = local.artifacts[name];
      for (const field of ['abi', 'bytecode']) {
        const a = field === 'abi' ? fresh.abi : fresh.bytecode?.object;
        const b = field === 'abi' ? current.abi : current.bytecode?.object;
        if (JSON.stringify(a) !== JSON.stringify(b)) {
          throw Error(`deployment artifact for ${name} does not match a clean build of the reviewed sources (${field}); rebuild before deploying`);
        }
      }
      if (fresh.deployedBytecode?.object !== current.deployedBytecode?.object) {
        throw Error(`deployment artifact for ${name} does not match a clean build of the reviewed sources (deployedBytecode); rebuild before deploying`);
      }
    }
    return local;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

export function requireReviewedBuildHash(expected, actual, { execute }) {
  if (!expected) {
    if (execute) throw Error('--build-hash <reviewed build hash> is required with --execute; compare it with the separately reviewed value');
    return;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(expected)) throw Error('--build-hash must be a 32-byte hex hash');
  if (expected.toLowerCase() !== String(actual).toLowerCase()) throw Error('deployment build hash does not match the reviewed --build-hash');
}
