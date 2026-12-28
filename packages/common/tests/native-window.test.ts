import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Journal} from '@rovewire-labs/common/journal';
import {historyPage as page, respond, record, type LocalExchange, type Row} from '@rovewire-labs/common/session-exchange';

const route = {session:'local', view_id:'one', import:true, native_window:4};
function request(body:Row = {}, checkpoint?:unknown):LocalExchange {
  return {method:'host_exchange', revision:3, request_id:'test', op:'history.page', route:{...route,checkpoint},
    target:{session_id:'test', workspace_id:'space', binding_id:'local'}, body};
}

test('journal seeks both ways, pins the snapshot through append and rejects foreign checkpoints', t => {
  const j=new Journal(':memory:');
  t.after(()=>j.close());
  const session={id:'native',root:'/',workspace:'w',title:'thread',sequence:0};
  for(let i=1;i<=1050;i++) j.message(session,'user',String(i));
  const last=j.history(session,route,'history.page',{limit:3});
  assert.deepEqual(last.records.map(v=>v.key),j.history(session,route,'sync.pull',{after:'1047'}).records.map(v=>v.key));
  const next={...route, checkpoint:last.checkpoint};
  j.message(session,'assistant','new');
  const pinned=j.history(session,next,'sync.snapshot',{page:'one.1050.1047'});
  assert.deepEqual(pinned.records,last.records);
  assert.equal(pinned.has_more,false);
  const fresh=j.history(session,next,'sync.pull',{after:'1050'});
  assert.equal(fresh.records.length,1);
  assert.equal(j.history(session,{...next,checkpoint:fresh.checkpoint},'sync.pull',{after:'1051'}).records.length,0);
  assert.throws(()=>j.history(session,{...next,view_id:'other'}),/stale_cursor/);
  assert.throws(()=>j.history({...session,id:'other'},next),/stale_cursor/);
  assert.throws(()=>j.history(session,next,'history.page',{before:'1052',through:'1050'}),/invalid_request/);
  assert.equal(j.history(session,{view_id:'old'}).records.length,256);
});

test('sparse offsets preserve cuts through hidden entries and inside an expanded event', async()=>{
  const raw=Array.from({length:1300},(_,i)=>({n:i===1299?5:i%400===0?2:0,id:i}));
  const count=(item:typeof raw[number])=>item.n;
  let calls=0;
  const project=(item:typeof raw[number])=>{
    calls++;
    return Array.from({length:item.n},(_,i)=>record(item.id+'-'+i,'gap.recorded','gap',{}));
  };
  const read=(body:Row,token?:unknown)=>page(request(body,token),raw,project,count);
  const tail=await read({limit:3});
  assert.equal(calls,1);
  assert.deepEqual((tail.records as Row[]).map(r=>r.key),['1299-2','1299-3','1299-4']);
  const before=await read({before:'11',through:'13',limit:3},tail.checkpoint);
  assert.deepEqual((before.records as Row[]).map(r=>r.key),['1200-1','1299-0','1299-1']);
  // Same length and same final native item, changed earlier position.
  raw[314]!.id=44;
  const reply=await respond(request(),()=>read({},tail.checkpoint));
  assert.equal((reply as {result?:Row}).result?.resync_required,true);
  await assert.rejects(()=>page(request(),raw,project,()=>1),/adaptation_incomplete/);
});

test('the connector byte budget truncates only the far edge, never the nearest record',async()=>{
  const raw=[1,2,3,4];
  const project=(n:number)=>[record(String(n),'message.committed','g',{
    message_id:'g',role:'assistant',content:[{id:'b',type:'text',text:'x'.repeat(400000)}]})];
  const tail=await page(request(),raw,project,()=>1);
  assert.deepEqual((tail.records as Row[]).map(r=>r.key),['3','4']);
  assert.equal((tail.checkpoint as Row).first,'3');
  const forward=await page({...request(),op:'sync.pull'},raw,project,()=>1);
  assert.deepEqual((forward.records as Row[]).map(r=>r.key),['1','2']);
  const large = () => [record('key','message.committed','m',{message_id:'m',role:'assistant',
    content:[{id:'b',type:'text',text:'x'.repeat(1200000)}]})];
  await assert.rejects(()=>page(request(), [1],large,()=>1), /payload_too_large/);
  const retry=await page(request({limit:1,max_bytes:2097152}),[1],large,()=>1);
  assert.equal((retry.records as Row[]).length,1);
});

test('an aborted observation never returns a partial page or poisons the next read',async()=>{
  const controller=new AbortController();
  const rows=Object.freeze(Array.from({length:1025},(_,i)=>i));
  const project=(i:number)=>[record(String(i),'gap.recorded','gap',{})];
  await assert.rejects(page(request(),rows,project,i=>{
    if(i===512) controller.abort();
    return 1;
  },{signal:controller.signal}),{name:'AbortError'});
  const result=await page(request(),rows,project,()=>1);
  assert.equal((result.checkpoint as Row).head,'1025');
});
