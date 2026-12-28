import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountWorkspaces} from './host.mjs';

test('DSH reuses native IDs and registers only missing directories',async()=>{
  const known=[{id:'primary',path:'/one'},{id:'extra',path:'/other'}];
  const created=[];
  const registry={
    list:()=>known,
    create:async path=>{
      created.push(path);
      const entry={id:'new',path};
      known.push(entry);
      return entry;
    }
  };
  const paths=['/one','/two'];
  const selected=await mountWorkspaces(registry,paths,false);
  assert.deepEqual([...selected.keys()],['primary','new']);
  const all=await mountWorkspaces(registry,paths,true);
  assert.deepEqual([...all.keys()],['primary','new','extra']);
  assert.deepEqual(created,['/two']);
});

test('DSH 0.4 reuses a single directory and omits unrepresentable environments from imports', async () => {
  const workspaces = ['env', 'multi', 'gone'].map(id => ({ id, defaultEnvironmentId: id }));
  const dir = { kind: 'dir', path: '/one' };
  const registry = {
    list: () => workspaces,
    environments: {
      get: id => id === 'gone' ? undefined : { id, resources: id === 'env' ? [dir] : [dir, { kind: 'dir', path: '/two' }] }
    },
    create: async path => {
      assert.equal(path, '/two');
      return workspaces[1];
    }
  };
  assert.deepEqual([...(await mountWorkspaces(registry, ['/one'], true)).values()], [{ id: 'env', path: '/one' }]);
  await assert.rejects(mountWorkspaces(registry, ['/two'], false), /single directory/);
});
