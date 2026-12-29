import {test} from 'node:test';
import assert from 'node:assert/strict';
import {commandPage, type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {directory} from '../src/dsh-directory.js';

test('an Agent with over 100 commands retains its last contributed command and order', async () => {
  const native = Array.from({length: 207}, (_,i) => ({name:'Scan-' + i, description:'任务 ' + i}));
  const agent = {session:{id:'test'}};
  const commands = {list:(owner: unknown) => {assert.equal(owner,agent);return native;}};
  const source = directory({agents:new Map([['test',agent]]),commands},'test',[]);
  const x: LocalExchange = {
    method:'host_exchange', revision:3, op:'input.candidates',
    request_id:'6b968cd8-2440-43dd-8f98-25202035200c',
    target:{session_id:'test',workspace_id:'ws',binding_id:'a'},
    body:{kind:'command', query:'scan', limit:100},
  };
  const read = async () => {
    const response = await source.invoke(x, new AbortController().signal, false);
    assert.ok('candidates' in response && response.candidates);
    return commandPage<{id:string}>(x,response.candidates);
  };
  const first = await read();
  assert.ok(first.has_more && first.next);
  x.body.page=first.next;
  const second = await read();
  assert.ok(second.has_more && second.next);
  x.body.page=second.next;
  const last = await read();
  assert.equal(last.has_more,false);
  assert.equal(last.items.length,7);
  assert.deepEqual([...first.items,...second.items,...last.items].map(v=>v.id),native.map(c=>c.name));
  x.target.binding_id='b';
  await assert.rejects(read(), /stale_cursor/);
  x.target.binding_id='a';
  native.splice(50,1);
  await assert.rejects(read(), /stale_cursor/);
});

test('DSH resolves agent-defined presets from the live event stream and confirms writes', async () => {
  const events:string[]=[];
  const session={id:'test',events};
  const names=['no-tools','edit','plugin-你好','locked'];
  const presets={
    names,
    current:(source:string[])=>{assert.equal(source,events);return source.at(-1)??'custom';},
    optionOf:(value:string)=>({value,name:'Name '+value,description:'Info '+value,disabled:value==='locked'}),
    set:(target:typeof session,name:string)=>{assert.equal(target,session);if(name!=='edit') events.push(name);},
  };
  const source=directory({agents:new Map([['test',{session}]]),permissionPresets:presets},'test',[]);
  const before=source.status().permissions;
  assert.equal(before?.current,'custom');
  assert.deepEqual(before?.items.map(x=>x.id),[...names,'custom']);
  assert.equal(before?.items.at(-1)?.label,'Name custom');
  assert.equal(before?.items[2]?.description,'Info plugin-你好');
  for (const id of ['custom','locked','unknown']) await assert.rejects(source.selectPreset(id,false),/unsupported_semantics/);
  assert.deepEqual(events,[]);
  await assert.rejects(source.selectPreset('edit',false),/outcome_unknown/);
  await source.selectPreset('plugin-你好',false);
  assert.equal(source.status().permissions?.current,'plugin-你好');
  assert.deepEqual(source.status().permissions?.items.map(x=>x.id),names);
});

test('DSH command execution propagates cancellation to both native call shapes', async () => {
  const actor={session:{id:'test'}};
  const signal=new AbortController().signal;
  const called:string[]=[];
  function execute(owner:unknown, line:string, abort:AbortSignal) {
    assert.equal(owner,actor);
    assert.equal(abort,signal);
    called.push(line);
    return {result:{kind:'success'}};
  }
  function withFiles(owner:unknown,line:string,attachments:unknown[],abort:AbortSignal) {
    assert.deepEqual(attachments,[]);
    return execute(owner,line,abort);
  }
  for(const handler of [execute,withFiles]){
    const commands={list:()=>[{name:'active'}],execute:handler};
    const source=directory({agents:new Map([['test',actor]]),commands},'test',[]);
    await source.invoke({method:'host_exchange', revision:3, op:'command.invoke', request_id:'6b968cd8-2440-43dd-8f98-25202035200c',
      target:{session_id:'test',workspace_id:'ws',binding_id:'a'}, body:{command_id:'active',arguments:'原始 参数'}},signal,false);
    assert.deepEqual(called.splice(0),['/active 原始 参数']);
  }
});
