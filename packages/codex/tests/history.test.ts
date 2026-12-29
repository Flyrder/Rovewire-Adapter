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

test('a changed pinned prefix stops at the last required native RPC, after a long turn',async()=>{
  const items=Array.from({length:513},(_,i)=>({id:'m'+i,type:'agentMessage',text:'item '+i}));
  let appended=false,reads=0;
  const reader:ReadApi={async call(method,{cursor}){
    assert.equal(method,'thread/turns/list');
    reads++;
    const turn={id:'old',itemsView:'full',items};
    return cursor?{data:[{id:'new',itemsView:'full',items:[items[0]]}]}:
      {data:[turn],nextCursor:appended?'more':null};
  }};
  const original=await readWindow(x,reader,'thread');
  const pinned={...x,route:{...x.route,checkpoint:original.checkpoint},body:{before:'260',through:'513',limit:5}};
  appended=true;
  const full=await history(reader,'thread');
  assert.deepEqual(await readWindow(pinned,reader,'thread'),await importPage(pinned,full));
  assert.equal((await observeHead(reader,'thread')).head,alias(full));
  reads=0;
  items[256]!.text='edit 256';
  await assert.rejects(readWindow(pinned,reader,'thread'),/stale_cursor/);
  assert.equal(reads,1);
  items.length=21;
  appended=false;
  await assert.rejects(readWindow(pinned,reader,'thread'),/stale_cursor/);
});

test('a pinned Codex page can split an expanded failure next to a long native turn',async()=>{
  const items=Array.from({length:255},(_,i)=>({id:String(i),type:'agentMessage',text:String(i)}));
  const reader:ReadApi={async call(){
    return {data:[{id:'turn',itemsView:'full',items,status:'failed',error:{message:'upstream timeout'}},
      {id:'next',itemsView:'full',items:[items[0],items[1]]}]};
  }};
  const all=await history(reader,'thread');
  const prior=await readWindow(x,reader,'thread');
  for(const before of ['256','257','258','259']){
    const req={...x,body:{through:'259',before,limit:1},route:{...x.route,checkpoint:prior.checkpoint}};
    assert.deepEqual(await readWindow(req,reader,'thread'),await importPage(req,all));
  }
});
