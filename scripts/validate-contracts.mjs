import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { compiledIds, ids, sessionHostIds } from './adapter-ids.mjs';

export const root = join(import.meta.dirname, '..');
export { ids };
export const ADAPTER_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/;
export const RELEASE_VERSION_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;
export const json = file => JSON.parse(readFileSync(file, 'utf8'));

// Desktop downloads and offline imports bound the entire index.json file,
// including the outer JSON escaping, signature and trailing newline.
export function validateIndexSize(byteLength) {
  assert.ok(byteLength <= 64 * 1024, 'Update index exceeds the desktop download limit of 65536 bytes');
}

export function adapterVersion() {
  const adapter = process.env.ROVEWIRE_ADAPTER_VERSION;
  const release = process.env.ROVEWIRE_RELEASE_VERSION;
  if (adapter) {
    assert.match(adapter, ADAPTER_VERSION_RE,
      'ROVEWIRE_ADAPTER_VERSION must have 1-6 numeric components of 1-6 digits each');
  }
  if (release) {
    assert.match(release, RELEASE_VERSION_RE,
      'ROVEWIRE_RELEASE_VERSION must have six numeric components of 1-6 digits each');
  }
  if (adapter && release) {
    assert.equal(adapter, release, 'ROVEWIRE_ADAPTER_VERSION and ROVEWIRE_RELEASE_VERSION must match');
  }
  if (adapter) return adapter;
  if (release) return release;
  return json(join(root, 'packages', 'codex', 'adapter.json')).version || '0.0.1';
}

export function releaseVersion() {
  const v = process.env.ROVEWIRE_RELEASE_VERSION;
  if (!v) return undefined;
  assert.match(v, RELEASE_VERSION_RE, 'ROVEWIRE_RELEASE_VERSION must be six numeric segments');
  return v;
}

export function filename(id, version = adapterVersion(), arch = 'x64') {
  assert.ok(['x64', 'arm64'].includes(arch), 'Unsupported Windows architecture');
  assert.ok(ids.includes(id), 'Unknown adapter ' + id);
  assert.match(version, ADAPTER_VERSION_RE);
  return id + '-windows-' + arch + '-v' + version + '.zip';
}
// Six-part versions use immutable aggregate tags. Preserve the legacy tag
// format for earlier catalogs with shorter numeric versions.
export const releaseURL = (id, version = adapterVersion(), arch = 'x64') => {
  assert.match(version, ADAPTER_VERSION_RE,
    'version must have 1-6 numeric components of 1-6 digits each');
  const tag = RELEASE_VERSION_RE.test(version) ? 'v' + version : 'adapters-v' + version;
  return 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + tag + '/' + filename(id, version, arch);
};

const schemas = Object.fromEntries(['adapter', 'discovery', 'catalog'].map(name =>
  [name, json(join(root, 'schemas', name + '.schema.json'))]));

// Only the vocabulary used by our three checked-in 2020-12 schemas.
function matches(schema, value, rootSchema = schema) {
  const test = (child, item) => matches(child, item, rootSchema);
  if (schema.$ref) return test(rootSchema.$defs[schema.$ref.slice(8)], value);
  if ('const' in schema) return isDeepStrictEqual(schema.const, value);
  if (schema.enum) return schema.enum.includes(value);
  if (schema.oneOf) return schema.oneOf.filter(item => test(item, value)).length === 1;
  if (schema.if && test(schema.if, value) && !test(schema.then, value)) return false;
  switch (schema.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        (schema.required ?? []).every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) =>
          Object.hasOwn(schema.properties, key) ? test(schema.properties[key], item) :
            schema.additionalProperties !== false);
    case 'array':
      return Array.isArray(value) && value.length >= schema.minItems &&
        value.every((item, i) => test(schema.items, item) &&
          (!schema.uniqueItems || !value.slice(0, i).some(other => isDeepStrictEqual(item, other))));
    case 'integer':
      return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0) &&
        (!schema.pattern || new RegExp(schema.pattern).test(value));
    default:
      throw new Error('Unsupported schema ' + JSON.stringify(schema));
  }
}

// Discovery sources are allowlists. Translate only the reviewed platform
// fields, including constants in the discovery schema. Baseline is x86-only.
function armRule(value) {
  if (Array.isArray(value)) return value.map(armRule);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== 'baseline_package')
      .map(([key, item]) => [key, armRule(item)]));
  }
  if (typeof value !== 'string') return value;
  if (value === 'x64') return 'arm64';
  return value.replace(/-(windows|win32)-x64(?=\.exe$|$)/, '-$1-arm64')
    .replace('/x86_64_windows/', '/aarch64_windows/');
}

const armDiscovery = armRule(schemas.discovery);

export function discoveryRule(id, arch) {
  const source = json(join(root, 'packages', id, 'discovery.json'));
  validateDiscovery(id, source);
  const rule = arch === 'arm64' ? armRule(source) : source;
  validateDiscovery(id, rule, arch);
  return rule;
}

export function validateDiscovery(id, rule, arch = 'x64') {
  assert.ok(['x64', 'arm64'].includes(arch));
  assert.ok(ids.includes(id), 'Unknown adapter ' + id);
  assert.ok(matches(arch === 'arm64' ? armDiscovery : schemas.discovery, rule), id + ': discovery schema');
  assert.equal(rule.agent_id, id);
  assert.equal(rule.adapter_id, id);
  assert.equal(rule.platforms.length, 1);
  const [target] = rule.platforms;
  assert.deepEqual([target.os, target.arch, target.runtime_env], ['windows', arch, 'native']);
}

export function validateAdapter(id, adapter, arch = 'x64') {
  assert.ok(ids.includes(id), 'Unknown adapter ' + id);
  assert.ok(matches(schemas.adapter, adapter), id + ': adapter schema');
  assert.equal(adapter.agent_id, id);
  assert.equal(adapter.adapter_id, id);
  assert.deepEqual([adapter.platform, adapter.arch], ['windows', arch]);
  if (sessionHostIds.includes(id)) {
    assert.equal(adapter.min_node_version, '24.17.0', id + ': min_node_version');
  } else {
    assert.equal(adapter.min_node_version, id === 'dsh' ? '24.9.0' : '22.19.0', id + ': min_node_version');
  }
  assert.equal(adapter.entry, 'launch.mjs');
}

export function readAdapter(id, arch = 'x64') {
  assert.ok(ids.includes(id), 'Unknown adapter');
  const dir = join(root, 'packages', id);
  const adapter = json(join(dir, 'adapter.json'));
  validateAdapter(id, adapter);
  adapter.arch = arch;
  validateAdapter(id, adapter, arch);
  if (compiledIds.includes(id)) {
    assert.equal(adapter.version, json(join(dir, 'package.json')).version);
  } else {
    assert.equal(adapter.version, adapterVersion(), id + ': adapter version must match the release');
  }
  return adapter;
}

// Published catalogs may predate the session hosts. Validate them against
// their immutable release version, independently of this checkout's version.
export function validateReleaseCatalog(catalog, urlFor, arch = 'x64') {
  assert.ok(matches(schemas.catalog, catalog), 'catalog schema');
  for (const [id, { artifacts, qualification }] of Object.entries(catalog.adapters)) {
    assert.equal(artifacts.length, 1);
    const [artifact] = artifacts;
    assert.deepEqual([artifact.os, artifact.arch, artifact.runtime_env, artifact.entry, artifact.url],
      ['windows', arch, 'native', 'launch.mjs', urlFor ? urlFor(id) : releaseURL(id, catalog.catalog_version, arch)], id);
    if (qualification.status === 'release_qualified') {
      assert.ok(qualification.supported_installations.length, id + ': missing qualified installations');
    }
  }
}

export function validateCatalog(catalog, { urlFor, arch = 'x64' } = {}) {
  validateReleaseCatalog(catalog, urlFor, arch);
  assert.deepEqual(Object.keys(catalog.adapters).sort(), [...ids].sort(), 'Incomplete build catalog');
  for (const id of ids) {
    assert.equal(catalog.catalog_version, readAdapter(id).version, id + ': catalog version');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    catalog: { type: 'string' },
    arch: { type: 'string', default: 'x64' },
    'compare-frozen': { type: 'boolean' },
  } });
  assert.ok(!values['compare-frozen'] || values.catalog, '--compare-frozen requires --catalog');
  for (const id of ids) {
    discoveryRule(id, values.arch);
    readAdapter(id, values.arch);
  }
  const frozenPath = join(root, values.arch === 'arm64' ? 'catalog-arm64.json' : 'catalog.json');
  const catalog = json(values.catalog ?? frozenPath);
  validateCatalog(catalog, values);
  if (values['compare-frozen']) {
    const frozen = json(frozenPath);
    validateCatalog(frozen, values);
    // Qualification is reviewed separately. Compare every artifact field for every ID.
    const changed = ids.filter(id => !isDeepStrictEqual(catalog.adapters[id].artifacts, frozen.adapters[id].artifacts));
    assert.ok(!changed.length, 'Rebuilt artifacts differ from catalog.json for ' + changed.join(', ') +
      '. Review the rebuilt ZIPs and preserve the reviewed qualifications when refreshing the catalog.');
  }
  console.log('Verified ' + ids.length + ' discovery rules, adapter manifests and catalog');
}
