import test from 'node:test';
import assert from 'node:assert/strict';
import {alias,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {all,type ReadApi} from '../src/catalog.js';
import {history,importPage,observeHead,readWindow} from '../src/history.js';

const x:LocalExchange={method:'host_exchange',revision:3,op:'history.page',request_id:'page',
  target:{binding_id:'b',session_id:'s',workspace_id:'w'},
  route:{import:true,view_id:'v',native_window:4},body:{limit:3}};

test('paged turns and item fallbacks keep the exact prior head, order and terminal records',async()=>{
  const first={id:'a',type:'agentMessage',text:'你好 🪐\n"'};
  const last={id:'b',type:'reasoning',summary:['public'],content:['not public']};
  const reader:ReadApi={async call(method,{cursor,turnId}){
    if(method==='thread/items/list'){
      assert.equal(turnId,'two');
      return cursor?{data:[{item:last}]}:{data:[first],nextCursor:'items'};
    }
    assert.equal(method,'thread/turns/list');
    return cursor?{data:[{id:'three',itemsView:'full',items:[first],status:'interrupted'}]}:{
      data:[{id:'one',itemsView:'full',items:[last],status:'completed'},
        {id:'two',itemsView:'summary',status:'failed',error:{message:'upstream timeout'}}],nextCursor:'more'};
  }};
  const expected=[{turn:'one',item:last},{turn:'one',terminal:'completed'},
    {turn:'two',item:first},{turn:'two',item:last},{turn:'two',failure:'provider_timeout'},
    {turn:'three',item:first},{turn:'three',terminal:'interrupted'}];
  const rows=await history(reader,'thread');
  assert.deepEqual(rows,expected);
  assert.deepEqual(await observeHead(reader,'thread'),{length:expected.length,head:alias(expected)});
  assert.deepEqual(await observeHead({call:async()=>({data:[]})},'empty'),{length:0,head:alias([])});
  for(const op of ['history.page','sync.pull','sync.snapshot']){
    const request={...x,op,body:{after:'3',limit:4}};
    const result=await readWindow(request,reader,'thread');
    assert.deepEqual(result,await importPage(request,expected));
    assert.doesNotMatch(JSON.stringify(result),/not public/);
  }
});

test('a small page in a large thread does not inherit the catalogue aggregation cap',async()=>{
  const reader:ReadApi={async call(_method,{cursor}){
    const i=Number(cursor??0);
    return {data:[{id:String(i),itemsView:'full',status:'completed',items:[
      {id:'m'+i,type:'agentMessage',text:'x'.repeat(1_000_000)}]}],nextCursor:i<25?String(i+1):null};
  }};
  const current=await observeHead(reader,'thread');
  assert.equal(current.length,52);
  const result=await readWindow({...x,body:{limit:2}},reader,'thread');
  assert.equal(result.checkpoint.head,'52');
  assert.equal(result.records[0]!.entity_id,'m25');
  assert.equal(result.records[1]!.kind,'turn.changed');
  await assert.rejects(()=>all(reader,'thread/list',{}),/backpressure/);
  await assert.rejects(()=>history(reader,'thread'),/backpressure/);
});

test('cancel and cursor loops stop both native scans without returning a partial view',async()=>{
  for(const run of [observeHead,readWindow.bind(null,x)]){
    const control=new AbortController();
    let calls=0;
    const reader:ReadApi={async call(){
      calls++;
      control.abort();
      return {data:[],nextCursor:'next'};
    }};
    await assert.rejects(()=>run(reader,'thread',control.signal),/timeout/);
    assert.equal(calls,1);
    await assert.rejects(()=>run(reader,'thread',control.signal),/timeout/);
    assert.equal(calls,1);
    await assert.rejects(()=>run({call:async()=>({data:[],nextCursor:'loop'})},'thread'),/catalog_inconsistent/);
  }
});
