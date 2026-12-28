import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { privateTempDirectory, localHistoryTarget, localPath, pathStamp, sameShare, selectedPath } from '@rovewire-labs/common/workspace';

test('network histories require an existing exact project before any filesystem lookup', () => {
  const root = '\\\\nas\\work\\my project';
  assert.equal(selectedPath(root,true),root);
  assert.equal(localPath(root,true),undefined);
  assert.equal(localPath(root,true,[root.toUpperCase()]),root);
  assert.equal(localPath(root + '\\other',true,[root]),undefined);
  assert.equal(localPath(root.replace('nas','other'),true,[root]),undefined);
  assert.equal(localPath('\\\\?\\UNC\\nas\\work\\my project',true,[root]),root);
  assert.equal(localPath('\\\\wsl$\\Ubuntu\\mnt\\c\\dev',true),'c:\\dev');
  assert.equal(localPath('\\\\wsl.localhost\\Ubuntu\\home\\owner\\p',true),'\\\\wsl.localhost\\Ubuntu\\home\\owner\\p');
  assert.equal(selectedPath('\\\\.\\pipe\\bad',true),undefined);
  assert.equal(selectedPath('//host/share/dev',false),undefined);
});

test('selected paths reject remote redirects and reserved device components', () => {
  const share = '\\\\box\\work\\project';
  assert.equal(sameShare('C:\\local',share,true),false);
  assert.equal(sameShare(share,share.replace('work','other'),true),false);
  assert.equal(sameShare(share,share.replace('box','twin'),true),false);
  assert.equal(sameShare('\\\\wsl$\\Ubuntu\\home\\me','\\\\wsl.localhost\\ubuntu\\home\\me',true),true);
  for(const part of ['CONIN$','conout$.log','LPT¹','COM3 .txt','COM²']) {
    assert.equal(selectedPath(share+'\\'+part,true),undefined);
    assert.equal(selectedPath('D:\\work\\'+part,true),undefined);
  }
});

test('installations keep their selected WSL path and project history understands mount aliases', () => {
  const entry = '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\tools\\cli.exe';
  assert.equal(selectedPath(entry,true),entry);
  assert.equal(selectedPath('/mnt/c/tools/cli.exe',true),undefined);
  assert.equal(localPath(entry,true),'c:\\tools\\cli.exe');
  assert.equal(localPath('/mnt/c/project',true),'c:\\project');
});

test('native history cannot probe descendants of a junction redirecting to a share', () => {
  for (const target of ['\\\\server\\share\\dir','\\\\?\\UNC\\server\\share\\dir']) {
    const seen:string[] = [];
    const path = localHistoryTarget('D:\\old\\link\\project', current => {
      seen.push(current);
      if (current.endsWith('\\link')) return target;
    });
    assert.equal(path,undefined);
    assert.deepEqual(seen,['D:\\old','D:\\old\\link']);
  }
  assert.equal(localHistoryTarget('D:\\old\\link\\project', current =>
    current.endsWith('\\link') ? '..\\new' : undefined),'D:\\new\\project');
  assert.equal(localHistoryTarget('C:\\cycle\\project', ()=>'C:\\cycle'),undefined);
});

test('WSL project edits may change reported creation time but may not change directory identity', () => {
  const before = {dev:5n,ino:9n,birthtimeNs:10n,size:2n,mtimeNs:10n};
  const touched = {...before,birthtimeNs:11n};
  for (const root of ['\\\\wsl.localhost\\Ubuntu\\home\\dev\\p','\\\\wsl$\\Ubuntu\\home\\dev\\p']) {
    const first = pathStamp(root,true,before);
    assert.ok(first);
    assert.equal(first,pathStamp(root,true,touched));
    assert.notEqual(first,pathStamp(root,true,{...before,ino:8n}));
    assert.notEqual(first,pathStamp(root,true,{...before,dev:6n}));
    assert.equal(pathStamp(root,true,{...before,ino:0n}),undefined);
    assert.notEqual(pathStamp(root,false,before),pathStamp(root,false,touched));
  }
  for (const path of ['D:\\dev','\\\\server\\share\\dev']) {
    assert.notEqual(pathStamp(path,true,before),pathStamp(path,true,touched));
  }
});

function privateProfile(t:TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rw-qualification-')));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    rmSync(root, {recursive:true, force:true});
  });
  return join(root,'Rovewire');
}

function probe(prefix:string, expectedParent:string) {
  const before = readdirSync(expectedParent).sort();
  const scratch = privateTempDirectory(prefix);
  try {
    assert.equal(dirname(scratch),expectedParent);
    assert.deepEqual(readdirSync(expectedParent).sort(),[...before,basename(scratch)].sort());
    execFileSync(process.execPath, ['-e', "require('node:fs').writeFileSync('probe', 'ok', {flag:'wx'})"], {
      cwd:scratch, env:{SystemRoot:process.env.SystemRoot}, timeout:10000, windowsHide:true,
    });
    assert.equal(existsSync(join(scratch,'probe')),true);
  } finally { rmSync(scratch,{recursive:true}); }
  assert.deepEqual(readdirSync(expectedParent).sort(),before);
}

test('a long installation root can still launch an isolated qualification and remove it', t => {
  const root = privateProfile(t);
  const state = join(root, '用户资料', 'profile-'.repeat(18), 'hosts', 'a'.repeat(96));
  assert.ok(state.length > 260);
  const prefix = join(state,'qualification-');
  mkdirSync(dirname(state),{recursive:true});
  assert.throws(() => privateTempDirectory(prefix), {code:'ENOENT'});
  mkdirSync(state);
  probe(prefix,process.platform === 'win32' ? root : state);
  assert.deepEqual(readdirSync(state),[]);
});

test('ordinary and maximum-length process paths stay inside the installation', t => {
  const state = join(privateProfile(t),'hosts','short');
  mkdirSync(state,{recursive:true});
  probe(join(state,'inventory-'),state);
  const prefix = join(state,'qualification-');
  probe(prefix.padEnd(252,'x'),state);
});

if (process.platform === 'win32') test('long probes reject unverified, shared or redirected parents', t => {
  const root = privateProfile(t);
  const outside = root + '-other';
  const deep = join('profile-'.repeat(18),'hosts','a'.repeat(96));
  mkdirSync(join(outside,deep),{recursive:true});
  mkdirSync(root);
  const reject = (parent:string) => assert.throws(
    () => privateTempDirectory(join(parent,deep,'qualification-')), /invalid_request/);
  reject(outside);
  reject('\\\\unavailable.invalid\\share');
  const link = join(root,'redirect');
  symlinkSync(outside,link,'junction');
  try { reject(link); } finally { unlinkSync(link); }
  assert.deepEqual(readdirSync(root),[]);
  assert.deepEqual(readdirSync(join(outside,deep)),[]);
  delete process.env.LOCALAPPDATA;
  reject(root);
  process.env.LOCALAPPDATA = '\\\\unavailable.invalid\\share';
  reject(join(process.env.LOCALAPPDATA,'Rovewire'));
});
