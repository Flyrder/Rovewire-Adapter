import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extract, inspect } from './archive.mjs';
import { verifyDownloadedPackages, verifySha256Sums } from './build-release-manifest.mjs';
import { ids, filename, json } from './validate-contracts.mjs';
import { smoke } from './smoke-adapter.mjs';

const [, , dir, key, arch] = process.argv;
assert.equal(process.platform, 'win32');
assert.equal(process.arch, arch);
assert.equal(process.env.RUNNER_ARCH, arch.toUpperCase());
const manifest = json(join(dir, 'release-manifest.json'));
assert.equal(manifest.schema_version, 2);
verifyDownloadedPackages(manifest, dir, readFileSync(key, 'utf8'));
verifySha256Sums(dir);
// Exercise the external native boundary without bundling a kernel or a PTY.
// Only the host's own prebuild is present, so selecting the other one must fail.
async function verifyConpty(root, dest) {
  const pkg = {name:'@deepseek-ai/dsh', version:'0.4.0-rc.1', engines:{node:'^24.22.3 || >=26.13.1'}};
  const pty = join(root, 'node_modules/node-pty');
  mkdirSync(pty, { recursive:true });
  mkdirSync(join(root, 'lib'));
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  const bin = join(root, 'lib/bin.js');
  writeFileSync(bin, '');
  const response = await fetch('https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz', { signal:AbortSignal.timeout(60000) });
  assert.ok(response.ok);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash('sha512').update(bytes).digest('base64'),
    '20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==');
  const file = join(root, 'node-pty.tgz');
  writeFileSync(file, bytes);
  execFileSync('tar.exe', ['-xf', file, '-C', pty, '--strip-components', '1',
    'package/package.json', 'package/prebuilds/win32-' + arch + '/conpty.node']);
  // Windows keeps a loaded addon locked until the process exits.
  execFileSync(process.execPath, ['--input-type=module', '--eval',
    "import {checkKernel} from './dsh-bootstrap.mjs'; import assert from 'node:assert/strict';" +
    "assert.equal(checkKernel(process.argv[1]).version, process.argv[2]);", bin, pkg.version],
  { cwd:dest, timeout:15000, stdio:'inherit' });
  console.log('PASS', arch, 'DSH simulated kernel with real node-pty 1.1.0 ConPTY module');
}

// Use the shipped frame decoder and owner lifecycle with an isolated
// connector. Full connector fixtures run separately on the same machine.
async function verifyOwner(dest, adapter) {
  const { runOwner } = await import(pathToFileURL(join(dest, adapter.entry)));
  const host = { host_ref:adapter.agent_id + ':fixture', generation:1 };
  const config = { ...host, agent_id:adapter.agent_id, workspaces:[] };
  const frames = [config, { op:'host.inventory', ...host }, { op:'stop' }].map(request => {
    const body = Buffer.from(JSON.stringify(request));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    return Buffer.concat([size, body]);
  });
  const replies = [];
  let stopped = 0;
  const status = await runOwner(Readable.from(frames), value => replies.push(value), async request => {
    assert.deepEqual(request, config);
    return { runtime:{
      version:adapter.version, inventory:async () => [], busy:async () => false,
      stop:async () => { stopped++; },
    }};
  });
  assert.equal(status, 0);
  assert.equal(replies[0].ready, true);
  assert.equal(replies[0].host_ref, host.host_ref);
  assert.deepEqual(replies.slice(1), [{ roots:[] }, { stopped:true }]);
  assert.equal(stopped, 1);
}

const scratch = mkdtempSync(join(tmpdir(), 'adapters-'));
try {
  for (const id of ids) {
    const dest = join(scratch, id);
    const files = inspect(readFileSync(join(dir, filename(id, manifest.release_version, arch))), ['adapter.json']);
    // The current packages ship portable runtime modules. Reject stray
    // native dependencies or divergent modules before running either copy.
    const other = arch === 'arm64' ? 'x64' : 'arm64';
    const peer = inspect(readFileSync(join(dir, filename(id, manifest.release_version, other))), ['adapter.json']);
    assert.deepEqual([...files.keys()].sort(), [...peer.keys()].sort());
    for (const [name, data] of files) {
      assert.doesNotMatch(name, /\.(exe|dll|node|so|dylib)$/i);
      if (name !== 'adapter.json') assert.deepEqual(data, peer.get(name), id + '/' + name);
    }
    extract(files, dest);
    const adapter = json(join(dest, 'adapter.json'));
    assert.equal(adapter.arch, arch);
    smoke(dest, adapter);
    await verifyOwner(dest, adapter);
    if (id === 'dsh') await verifyConpty(join(scratch, 'kernel'), dest);
    console.log('PASS', arch, id, 'signed ZIP, launch contract and runtime imports');
  }
} finally {
  rmSync(scratch, { recursive:true, force:true });
}
