import { smoke } from './smoke-adapter.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ids, sessionHostIds } from './adapter-ids.mjs';
import { adapterFiles, inspectAdapter, sourceBytes } from './adapter-archive.mjs';
import { adapterVersion, filename, json, readAdapter, root } from './validate-contracts.mjs';
import { extract, pack, publish } from './archive.mjs';

const { values } = parseArgs({ options: {
  adapter: { type: 'string' }, platform: { type: 'string' }, arch: { type: 'string' },
  all: { type: 'boolean', default: false },
  out: { type: 'string', default: join(root, 'dist') },
} });
assert.notEqual(values.all, values.adapter !== undefined, 'Select either --adapter <id> or --all');
const adapters = (values.all ? ids : [values.adapter]).map(id => readAdapter(id, values.arch));
for (const adapter of adapters) {
  assert.equal(values.platform, adapter.platform);
  assert.equal(values.arch, adapter.arch);
  assert.equal(adapter.version, adapterVersion(), adapter.agent_id + ': release version mismatch');
}
const output = resolve(values.out);
const common = join(root, 'packages/common');

function includeRuntime(files, source, prefix) {
  assert.ok(lstatSync(source).isDirectory());
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const path = join(source, item.name);
    const name = prefix + '/' + item.name;
    assert.ok(!item.isSymbolicLink(), 'Symlink in runtime: ' + name);
    if (item.isDirectory()) includeRuntime(files, path, name);
    else if (/\.(?:[cm]?js|json)$/.test(name)) files.set(name, sourceBytes(path));
  }
}

function compile(cwd, outDir) {
  const npm = args => execFileSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline']);
  const args = outDir ? ['--', '--outDir', relative(cwd, outDir)] : [];
  npm(['run', 'build', ...args]);
}

// Cordis is a required peer of the plugin entry. Include its locked runtime
// closure without bundling the agent, TS compiler, types or optional plugins.
function bundleDsh(files, dir) {
  const lock = json(join(dir, 'package-lock.json')).packages;
  const queue = new Set(['@deepseek-ai/cordis', '@deepseek-ai/schemastery']);
  for (const name of queue) {
    const prefix = 'node_modules/' + name;
    const pkgDir = join(dir, prefix);
    assert.ok(lstatSync(pkgDir).isDirectory());
    const pkg = json(join(pkgDir, 'package.json'));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, lock[prefix].version);
    for (const dependency of Object.keys(pkg.dependencies ?? {})) queue.add(dependency);
    files.set(prefix + '/package.json', sourceBytes(join(pkgDir, 'package.json')));
    files.set('licenses/' + name.replace('/', '-') + '.txt', sourceBytes(join(pkgDir, 'LICENSE')));
    const folder = name === '@standard-schema/spec' ? 'dist' : 'lib';
    includeRuntime(files, join(pkgDir, folder), prefix + '/' + folder);
  }
  for (const name of ['client.js', 'cordis.patch.yml']) files.set(name, sourceBytes(join(dir, name)));
  files.set('dsh-bootstrap.mjs', sourceBytes(join(dir, 'scripts/bootstrap.mjs')));
}

function build(adapter) {
  const id = adapter.agent_id;
  const dir = join(root, 'packages', id);
  const files = adapterFiles(adapter);
  // Keep npm's output package-relative even when --out contains shell metacharacters.
  mkdirSync(join(dir, 'dist'), { recursive: true });
  const work = mkdtempSync(join(dir, 'dist/build-'));
  try {
    if (!sessionHostIds.includes(id)) {
      const compiled = join(work, 'compiled');
      compile(dir, compiled);
      includeRuntime(files, compiled, 'dist');
      if (id === 'dsh') bundleDsh(files, dir);
      if (['claude-code', 'antigravity'].includes(id)) {
        files.set('index.mjs', sourceBytes(join(dir, 'index.mjs')));
      }
    }
    const bytes = pack(files);
    const extracted = join(work, 'extracted');
    extract(inspectAdapter(bytes, adapter), extracted);
    assert.deepEqual(json(join(extracted, 'adapter.json')), adapter);
    smoke(extracted, adapter);
    publish(output, filename(id, adapter.version, adapter.arch), bytes);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

mkdirSync(output, { recursive: true });
compile(common);
for (const adapter of adapters) build(adapter);
