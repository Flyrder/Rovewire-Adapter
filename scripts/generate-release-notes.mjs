import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ids, RELEASE_VERSION_RE, releaseURL } from './validate-contracts.mjs';

export const DEFAULT_REPOSITORY = 'Rovewire/Rovewire-Adapter';

export function isReleaseTag(tag) {
  return /^(?:adapters-)?v\d+\.\d+\.\d+(?:\.\d+\.\d+\.\d+)?$/.test(tag);
}

const categories = [
  ['feat', 'Features', '新功能'],
  ['fix', 'Bug fixes', '问题修复'],
  ['perf', 'Performance', '性能'],
  ['docs', 'Documentation', '文档'],
  ['other', 'Other changes', '其他变更'],
];

// Only publish fixed labels, commit IDs and PR numbers. Commit messages can
// contain machine paths, implementation details or arbitrary Markdown.
function groupCommits(commits) {
  const groups = new Map(categories.map(([type]) => [type, []]));
  for (const { hash, subject = '', body = '' } of commits) {
    assert.match(hash, /^[0-9a-f]{7,64}$/i, 'Invalid commit ID');
    const type = subject.trim().match(/^([a-z]+)(?:\([^)]*\))?!?:\s*/i)?.[1].toLowerCase();
    const pr = [subject, body].map(text => text.match(/(?:\(#(\d+)\)|Merge pull request #(\d+)\b)/)).find(Boolean);
    const entries = groups.get(type) ?? groups.get('other');
    entries.push({ hash: hash.slice(0, 7), prNumber: pr?.[1] ?? pr?.[2] });
  }
  return groups;
}

export function summarizeChanges({ commits, repository = DEFAULT_REPOSITORY, releaseVersion, prevTag }) {
  assert.match(repository, /^[\w.-]+\/[\w.-]+$/);
  if (prevTag) assert.ok(isReleaseTag(prevTag), 'Invalid previous release tag');
  const repo = 'https://github.com/' + repository;
  const history = prevTag ? `${repo}/compare/${prevTag}...v${releaseVersion}` : `${repo}/commits/v${releaseVersion}`;
  const groups = groupCommits(commits);
  const english = [];
  const chinese = [];
  const references = [];
  for (const [type, en, zh] of categories) {
    const entries = groups.get(type);
    if (!entries.length) continue;
    english.push(en + ' (' + entries.length + ')');
    chinese.push(zh + '（' + entries.length + '）');
    const links = entries.map(({ hash, prNumber }) => {
      const id = '`' + hash + '`';
      return prNumber ? `${id} [#${prNumber}](${repo}/pull/${prNumber})` : id;
    });
    references.push(`**${en} / ${zh}**\n\n` + links.join(' · '));
  }
  const count = commits.length;
  const details = references.join('\n\n');
  // For very large releases keep the complete counts and history link in
  // both languages instead of publishing a partial list of references.
  return {
    en: [english.join(' · '), `[View commit history](${history}) (${count})`].filter(Boolean).join('\n\n'),
    zh: [chinese.join(' · '), `[查看提交记录](${history})（共 ${count} 条）`].filter(Boolean).join('\n\n'),
    references: details && details.length <= 48000
      ? '<details>\n<summary>Commit references / 提交明细</summary>\n\n' + details + '\n\n</details>' : '',
  };
}

function readCommits(cwd, tag) {
  if (tag) assert.ok(isReleaseTag(tag), 'Invalid previous release tag');
  const range = tag ? 'refs/tags/' + tag + '..HEAD' : 'HEAD';
  const raw = execFileSync('git', ['log', '--format=%H%x09%s', range, '--'], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
  });
  return raw.split(/\r?\n/).filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    return { hash: line.slice(0, tab), subject: line.slice(tab + 1) };
  });
}

function gitLines(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\n').map(l => l.trim()).filter(Boolean);
}

export function findPreviousTag({
  repository = DEFAULT_REPOSITORY,
  cwd = rootDir,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
} = {}) {
  if (token) {
    try {
      const raw = execFileSync('gh', ['api', 'repos/' + repository + '/releases?per_page=50'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const releases = JSON.parse(raw);
      const found = releases.find(r => !r.draft && !r.prerelease && isReleaseTag(r.tag_name));
      if (found) return found.tag_name;
    } catch {
      // Fall back to local git tags below.
    }
  }
  return gitLines(['tag', '--sort=-version:refname'], cwd).find(isReleaseTag) || null;
}

const rootDir = join(import.meta.dirname, '..');

export function collectCommits({ prevTag, cwd = rootDir } = {}) {
  return readCommits(cwd, prevTag);
}

function instructions(version) {
  assert.match(version, RELEASE_VERSION_RE, 'Expected a six-part release version');
  const download = `https://github.com/${DEFAULT_REPOSITORY}/releases/download/v${version}`;
  const page = `https://github.com/${DEFAULT_REPOSITORY}/releases/tag/v${version}`;
  const agents = ['x64', 'arm64'].map(arch => 'Windows ' + arch + ' — ' + ids.map(id => `[${id}](${releaseURL(id, version, arch)})`).join(' · ')).join('\n\n');
  const index = `[index.json](${download}/index.json) (x64) / [index-arm64.json](${download}/index-arm64.json) (ARM64)`;
  const checksums = `[SHA256SUMS.txt](${download}/SHA256SUMS.txt)`;
  return {
    en: [
      '## English',
      `### Rovewire Adapter ${version} for Windows x64 / ARM64`,
      `For Rovewire ${version}, choose your agent to download its ZIP.`,
      agents,
      `Download only from the [official GitHub Release](${page}). Rovewire requires a signed adapter index. Stop the import if the signature or checksum check fails.`,
      `For offline setup, keep the ZIP and ${index} in the same folder. Check the ZIP against ${checksums}, then select it in Rovewire. The integration ZIP is for desktop packaging.`,
      'Install the agent separately and complete any sign-in it requires. An adapter does not include an agent account or model access.',
      '### Commits by category',
    ].join('\n\n'),
    zh: [
      '## 简体中文',
      `### Windows x64 / ARM64 版 Rovewire 适配器 ${version}`,
      `搭配 Rovewire ${version} 时，请选择正在使用的智能体，下载对应的 ZIP 单包。`,
      agents,
      `请仅从 [Rovewire 适配器官方 GitHub 发布页](${page}) 下载。适配器索引必须有有效签名。若签名或摘要校验失败，请停止导入。`,
      `离线接入时，请将单包与 ${index} 放在同一目录。对照 ${checksums} 核对 ZIP 的摘要，再在 Rovewire 中选择该文件。集成 ZIP 用于桌面打包。`,
      '请单独安装智能体并按需登录。适配器不提供智能体账号或模型访问权限。',
      '### 提交分类统计',
    ].join('\n\n'),
  };
}

export function buildReleaseNotes({ commits, releaseVersion, repository, prevTag }) {
  const copy = instructions(releaseVersion);
  const changes = summarizeChanges({ commits, releaseVersion, repository, prevTag });
  return [copy.en, changes.en, copy.zh, changes.zh, changes.references].filter(Boolean).join('\n\n') + '\n';
}

const normalize = text => text.replaceAll('\r\n', '\n').trimEnd();

export function verifyDraft({ releaseVersion, commit, notes, changelog, draft }) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(draft.isDraft, true, 'Expected an unpublished draft');
  assert.equal(draft.tagName, 'v' + releaseVersion);
  assert.equal(draft.targetCommitish, commit, 'Wrong draft target');
  const expected = normalize(notes);
  const copy = instructions(releaseVersion);
  const sections = expected.split(/(?=^## )/m);
  assert.ok(sections.length === 2 && sections[0].startsWith(copy.en + '\n\n') &&
    sections[1].startsWith(copy.zh + '\n\n'), 'Incomplete or mismatched bilingual release notes');
  assert.ok(normalize(draft.body) === expected, 'Draft release notes differ');
  assert.ok(normalize(changelog) === expected, 'Downloaded CHANGELOG differs');
}

if (import.meta.main) {
  const str = { type: 'string' };
  const { values } = parseArgs({ options: {
    'release-version': str, 'out-dir': str, 'prev-tag': str, 'commits-json': str,
    repository: { type: 'string', default: DEFAULT_REPOSITORY },
    'verify-draft': str, commit: str, changelog: str,
  } });
  const { repository, 'release-version': releaseVersion, 'out-dir': outDir } = values;
  assert.ok(releaseVersion && outDir, '--release-version and --out-dir are required');
  const body = join(outDir, 'release-notes.md');
  if (values['verify-draft'] || values.commit || values.changelog) {
    assert.ok(values['verify-draft'] && values.commit && values.changelog,
      '--verify-draft, --commit and --changelog are required together');
    verifyDraft({
      releaseVersion, commit: values.commit, notes: readFileSync(body, 'utf8'),
      draft: JSON.parse(readFileSync(values['verify-draft'], 'utf8')),
      changelog: readFileSync(values.changelog, 'utf8'),
    });
    console.log('Verified bilingual release notes for ' + releaseVersion);
  } else {
    const input = values['commits-json'];
    const prevTag = values['prev-tag'] || (input ? null : findPreviousTag({ repository }));
    const commits = input ? JSON.parse(readFileSync(input, 'utf8')) : collectCommits({ prevTag });
    const notes = buildReleaseNotes({ commits, releaseVersion, repository, prevTag });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'CHANGELOG.md'), notes);
    writeFileSync(body, notes);
    console.log('Generated English and Simplified Chinese release notes for ' + releaseVersion);
  }
}
