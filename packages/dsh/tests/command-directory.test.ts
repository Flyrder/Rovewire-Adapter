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
