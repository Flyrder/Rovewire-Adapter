import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  collectCommits,
  DEFAULT_REPOSITORY,
  isReleaseTag,
  summarizeChanges,
} from './generate-release-notes.mjs';
import { ids } from './adapter-ids.mjs';

test('only version releases are baselines', () => {
  assert.ok(isReleaseTag('v0.0.1.26.1224.1'));
  assert.ok(!isReleaseTag('adapter-pi-v0.0.1.26.1224.1'));
  assert.ok(!isReleaseTag('adapter-index-v1'));
});

test('CLI emits and reads back the same bilingual draft and downloaded changelog', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'commits.json');
  writeFileSync(input, JSON.stringify([{ hash: '1234567', subject: 'fix: internal label (#42)' }]));
  const out = join(dir, 'out');
  const version = '0.0.2.26.1229.1';
  const commit = 'f'.repeat(40);
  const cli = (...args) => execFileSync(process.execPath, [
    join(import.meta.dirname, 'generate-release-notes.mjs'), '--release-version', version, '--out-dir', out, ...args,
  ], { encoding: 'utf8', stdio: 'pipe' });
  cli('--commits-json', input, '--prev-tag', 'v0.0.1.26.1225.1');
  assert.deepEqual(readdirSync(out).sort(), ['CHANGELOG.md', 'release-notes.md']);
  const file = join(out, 'release-notes.md');
  const body = readFileSync(file, 'utf8');
  assert.equal(readFileSync(join(out, 'CHANGELOG.md'), 'utf8'), body);
  assert.doesNotMatch(body, /internal label/);
  assert.match(body, /## English[\s\S]*For offline setup[\s\S]*## 简体中文[\s\S]*离线接入/);
  assert.match(body, /requires a signed adapter index/);
  assert.match(body, /适配器索引必须有有效签名/);
  assert.doesNotMatch(body, /Unknown publisher|未知发布者|Authenticode/);
  for (const section of body.split('\n\n## 简体中文\n\n')) {
    assert.ok(section.includes('Windows x64'));
    assert.ok(section.includes(`https://github.com/Rovewire/Rovewire-Adapter/releases/tag/v${version}`));
    assert.ok(section.includes(`/compare/v0.0.1.26.1225.1...v${version}`));
    const download = `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v${version}`;
    for (const id of ids) assert.ok(section.includes(`[${id}](${download}/${id}-windows-x64-v${version}.zip)`), id);
    for (const file of ['index.json', 'index-arm64.json', 'SHA256SUMS.txt']) {
      assert.ok(section.includes(`[${file}](${download}/${file})`), file);
    }
  }
  const draft = join(dir, 'draft.json');
  const changelog = join(dir, 'download.md');
  const data = { isDraft: true, tagName: 'v' + version, targetCommitish: commit, body: body.replaceAll('\n', '\r\n') };
  const check = (change, downloaded = body) => {
    writeFileSync(draft, JSON.stringify({ ...data, ...change }));
    writeFileSync(changelog, downloaded);
    cli('--verify-draft', draft, '--commit', commit, '--changelog', changelog);
  };
  check({});
  for (const change of [
    { tagName: 'v0.0.1' }, { isDraft: false }, { targetCommitish: 'a'.repeat(40) },
    { body: body.slice(0, -30) }, { body: body.replace('离线接入', 'changed') },
  ]) assert.throws(() => check(change));
  assert.throws(() => check({}, body + 'changed'), /CHANGELOG differs/);
  assert.throws(() => cli('--verify-draft', draft), /required together/);
  assert.equal(readFileSync(file, 'utf8'), body);
  for (const broken of [
    body.split('## 简体中文')[0], body.slice(body.indexOf('## 简体中文')),
    body.replace('适配器 ' + version, '适配器 0.0.1'), body.replace('index.json', 'old.json'),
    body.replace('requires a signed adapter index', ''), body.replace('适配器索引必须有有效签名', ''),
    body.replace(`pi-windows-x64-v${version}.zip`, 'old.zip'),
  ]) {
    writeFileSync(file, broken);
    assert.throws(() => check({ body: broken }, broken), /bilingual/);
  }
});

test('release workflow compares the draft body and downloaded changelog before publishing', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const steps = [
    'gh release create "$tag" --draft', 'gh release download "$tag"', 'diff -qr "$RELEASE_ASSETS" "$downloaded"',
    'gh release view "$tag" --json isDraft,tagName,targetCommitish,body',
    '--verify-draft "$RUNNER_TEMP/draft.json" --commit "$(git rev-parse HEAD)" --changelog "$downloaded/CHANGELOG.md"',
    'gh release edit "$tag" --draft=false',
  ];
  let last = -1;
  for (const step of steps) {
    assert.ok(workflow.indexOf(step) > last, step);
    last = workflow.indexOf(step);
  }
});

test('summaries include every change group and safe references without publishing raw messages', () => {
  const releaseVersion = '0.0.2.26.1229.1';
  const prevTag = 'v0.0.1.26.1225.1';
  const history = [
    { hash: 'abcdef1234567890', subject: 'feat(core): private work item (#123)' },
    { hash: '1111111222222222', subject: 'fix(ui)!: ' + tmpdir() + ' (#124)' },
    { hash: '2222222333333333', subject: 'perf: [internal](file:///hidden)' },
    { hash: '3333333444444444', subject: 'docs: example', body: 'Detail (#126)' },
    { hash: '4444444555555555', subject: 'Merge pull request #129 from topic' },
    { hash: '5555555666666666', subject: '' },
  ];
  const { en, zh, references } = summarizeChanges({ commits: history, releaseVersion, prevTag });
  assert.match(en, /Features \(1\).*Bug fixes \(1\).*Performance \(1\).*Documentation \(1\).*Other changes \(2\)/);
  assert.match(zh, /新功能（1）.*问题修复（1）.*性能（1）.*文档（1）.*其他变更（2）/);
  for (const text of [en, zh]) assert.ok(text.includes(`/compare/${prevTag}...v${releaseVersion}`));
  for (const n of [123, 124, 126, 129]) assert.ok(references.includes(`https://github.com/${DEFAULT_REPOSITORY}/pull/${n}`));
  assert.ok(references.includes('`abcdef1`'));
  assert.ok(references.includes('`5555555`'));
  const text = en + zh + references;
  assert.doesNotMatch(text, /private work item|file:|Detail|from topic/);
  assert.ok(!text.includes(tmpdir()));
  const first = summarizeChanges({ releaseVersion, commits: history.slice(0, 1) });
  assert.ok(first.en.includes('/commits/v' + releaseVersion));
  assert.doesNotMatch(first.en, /Bug fixes/);
  assert.throws(() => summarizeChanges({ releaseVersion, commits: [{ hash: '<script>', subject: 'test' }] }));
  assert.throws(() => summarizeChanges({ releaseVersion, commits: [], prevTag: prevTag + '/wrong' }));
});

test('large releases retain full bilingual totals and a history link without partial references', () => {
  const commits = Array.from({ length: 5000 }, (_, i) => ({ hash: i.toString(16).padStart(7, '0'), subject: 'fix: a' }));
  const changes = summarizeChanges({ commits, releaseVersion: '0.0.2.26.1229.1' });
  assert.match(changes.en, /Bug fixes \(5000\)/);
  assert.match(changes.zh, /问题修复（5000）/);
  assert.ok(changes.en.includes('/commits/v') && changes.zh.includes('/commits/v'));
  assert.equal(changes.references, '');
});

test('collects the complete tagged and first-release history and fails on a missing baseline', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'notes-history-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', args, { cwd, input, encoding: 'utf8', stdio: 'pipe' });
  git(['init', '--quiet', '--initial-branch=main']);
  // Create the entire local history in one process, with no user identity or remote.
  git(['fast-import', '--quiet'], Array.from({ length: 206 }, (_, i) => {
    const message = 'fix: change ' + i;
    return `commit refs/heads/main\ncommitter Fixture <test@example.invalid> ${1700000000 + i} +0000\ndata ${message.length}\n${message}\n\n`;
  }).join(''));
  const collect = async prevTag => collectCommits({ cwd, prevTag });
  const first = await collect();
  assert.equal(first.length, 206);
  assert.equal(first.at(-1).subject, 'fix: change 0');
  const tag = 'v0.0.1.26.1224.1';
  git(['update-ref', 'refs/tags/' + tag, 'HEAD~205']);
  const range = await collect(tag);
  assert.equal(range.length, 205);
  assert.equal(range[0].subject, 'fix: change 205');
  assert.equal(range.at(-1).subject, 'fix: change 1');
  await assert.rejects(collect('v0.0.1.26.1224.9'));
});
