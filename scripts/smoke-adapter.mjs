import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sessionHostIds } from './adapter-ids.mjs';

export function smoke(cwd, adapter) {
  const id = adapter.agent_id;
  const flags = ['--permission', '--allow-fs-read=' + cwd];
  const options = { cwd, timeout: 15000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } };
  const rejected = spawnSync(process.execPath, [...flags, adapter.entry, 'managed-1-test'], {
    ...options, input: Buffer.from([0, 0, 0, 2, 123, 125]),
  });
  if (rejected.error) throw rejected.error;
  assert.equal(rejected.status, 1, rejected.stderr.toString());
  assert.equal(rejected.stdout.readUInt32BE(), rejected.stdout.length - 4);
  assert.deepEqual(JSON.parse(rejected.stdout.subarray(4)), { error: 'invalid_request' });
  const args = sessionHostIds.includes(id)
    ? ['--input-type=module', '--eval', "await import('./session-host/index.mjs')"]
    : [id === 'dsh' ? 'dist/index.js' : 'dist/cli.js', ...(id === 'pi' ? ['--help'] : [])];
  const result = spawnSync(process.execPath, [...flags, ...args], { ...options, encoding: 'utf8' });
  if (result.error) throw result.error;
  // Existing CLIs reject an absent installation. Reaching that specific error
  // without access to any sibling source verifies the static import graph.
  if (['codex', 'claude-code', 'antigravity'].includes(id)) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, id === 'codex' ? /"code":"invalid_host_binary"/ : /"code":"invalid_request"/);
  } else {
    assert.equal(result.status, 0, result.stderr);
    if (id === 'pi') assert.match(result.stdout, /pi-rovewire/);
  }
}
