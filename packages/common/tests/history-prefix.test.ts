import assert from 'node:assert/strict';
import {test} from 'node:test';
import {historyPage as page, streamHistoryPage, record, type LocalExchange, type Row} from '@rovewire-labs/common/session-exchange';

function request(body:Row = {}, checkpoint?:unknown):LocalExchange {
  return {method:'host_exchange',revision:3,request_id:'test',op:'history.page',
    route:{session:'local',view_id:'one',import:true,native_window:4,checkpoint},
    target:{session_id:'test',workspace_id:'space',binding_id:'local'},body};
}

test('a lagging checkpoint reuses only the verified prefix of the same frozen source', async()=>{
  const raw=Array.from({length:4098},(_,id)=>({id}));
  const project=(v:{id:number})=>[record(String(v.id),'gap.recorded','gap',{})];
  let calls=0;
  const count=()=>{calls++;return 1;};
  const short=await page(request(),raw.slice(0,257),project,count);
  const long=await page(request(),raw.slice(0,3074),project,count);
  const frozen=Object.freeze(raw.slice());
  await page(request(),frozen,project,count);
  const older=request({before:'245',through:'257',limit:1},short.checkpoint);
  for (const budget of [257+256,256]) {
    calls=0;
    const result=await page(older,frozen,project,count);
    assert.equal((result.records as Row[])[0]!.key,'243');
    assert.ok(calls<=budget,'do not rescan the tail or a previously verified prefix');
  }
  await page(request({},long.checkpoint),frozen,project,count);
  const altered={...(short.checkpoint as Row),source:'different'};
  await assert.rejects(page(request({},altered),frozen,project,count),/stale_cursor/);
  await page(older,frozen,project,count);
  await assert.rejects(page({...older,route:{...older.route,view_id:'other'}},frozen,project,count),/stale_cursor/);
  raw[9]={id:-1};
  await assert.rejects(page(older,raw,project,count),/stale_cursor/);
});

test('streamed checkpoints are independent of batch splits, including large Unicode and hidden entries',async()=>{
  const raw=Array.from({length:533},(_,id)=>({id,text:id===256?'🌍'.repeat(9000):'行 '+id}));
  const count=(v:typeof raw[number])=>v.id%11===0?0:v.id%7===0?2:1;
  const project=(v:typeof raw[number])=>Array.from({length:count(v)},
    (_,i)=>record(v.id+'-'+i,'gap.recorded','gap',{}));
  const prior=await page(request(),raw.slice(0,257),project,count);
  for(const body of [{limit:3},{through:'230',before:'227',limit:5},{limit:1,after:'100'}]){
    const x=request(body,prior.checkpoint);
    async function* batches(){yield raw.slice(0,250);yield raw.slice(250,257);yield [];yield raw.slice(257);}
    assert.deepEqual(await streamHistoryPage(x,batches(),project,count),await page(x,raw,project,count));
  }
});

test('a lower bound on visible width never drops the edge of an expanded item',async()=>{
  const rows=Array.from({length:513},(_,id)=>({id,n:id===511?4:1}));
  const count=(v:typeof rows[number])=>v.n;
  const project=(v:typeof rows[number])=>Array.from({length:v.n},
    (_,i)=>record(v.id+'-'+i,'gap.recorded','gap',{}));
  async function* batches(){yield rows.slice(0,3);yield rows.slice(3);}
  for(const body of [{limit:2},{before:'12',through:'15',limit:5},{limit:1,after:'515'}]){
    const x=request(body);
    assert.deepEqual(await streamHistoryPage(x,batches(),project,count,undefined,1),await page(x,rows,project,count));
  }
  rows[12]!.n=0;
  await assert.rejects(streamHistoryPage(request(),batches(),project,count,undefined,1),/adaptation_incomplete/);
  assert.deepEqual(await streamHistoryPage(request(),batches(),project,count),await page(request(),rows,project,count));
});
