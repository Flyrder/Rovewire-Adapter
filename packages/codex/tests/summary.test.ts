import test from 'node:test';
import assert from 'node:assert/strict';
import {TurnWindow,Windows} from '@rovewire-labs/common/live-window';
import {Feed} from '../src/live.js';
import {history,importPage} from '../src/history.js';

test('history distinguishes a confirmed interruption, an error and a pending cancel',async()=>{
  const data=['interrupted','failed','completed','inProgress','unknown'].map((status,n)=>({
    id:String(n),status,itemsView:'full',items:[],error:{message:'upstream timeout'}
  }));
  const items=await history({call:async()=>({data})},'thread');
  const page=await importPage({method:'host_exchange',revision:3,op:'history.page',request_id:'page',
    target:{binding_id:'b',session_id:'s',workspace_id:'w'},route:{import:true,view_id:'v'},body:{}},items);
  const rows=JSON.parse(JSON.stringify(page)).records;
  const window=await importPage({method:'host_exchange',revision:3,op:'history.page',request_id:'page',
    target:{binding_id:'b',session_id:'s',workspace_id:'w'},
    route:{import:true,view_id:'v',native_window:4},body:{limit:2}},items);
  assert.deepEqual(window.records,rows.slice(-2));
  assert.deepEqual(rows.filter((r:{kind:string})=>r.kind==='turn.changed')
    .map((r:{payload:{status:string}})=>r.payload.status),['interrupted','failed','completed']);
});
import {project,tool} from '../src/projection.js';
import type {Writer} from '../src/writer-pool.js';

test('command output appends in order and a filtered final value invalidates old deltas',()=>{
  const windows=new Windows();
  const win=windows.reserve('thread',()=>new TurnWindow('attempt','turn'));
  const feed=new Feed({key:'thread',turn:'turn',active:true,rpc:{}} as Writer,windows);
  const push=(method:string,fields:object)=>feed.push(method,{threadId:'thread',turnId:'turn',itemId:'a',...fields});
  const item={id:'a',type:'commandExecution',command:'echo'};
  push('item/started',{item});
  push('item/commandExecution/outputDelta',{delta:'line1'});
  push('item/commandExecution/outputDelta',{delta:'line2'});
  assert.match(JSON.stringify(win.baseline()),/line1line2/);
  const end={...item,status:'completed',exitCode:0,aggregatedOutput:'password=private'};
  push('item/completed',{item:end});
  assert.doesNotMatch(JSON.stringify(win.baseline()),/line1|line2|private/);
  assert.equal(win.pull({after:'0',epoch:win.epoch}).rebaseline_required,true);
  assert.match(JSON.stringify(project(end,'turn')),/"availability":"restricted"/);
});

test('the public summary is stable across deltas, completion and history',()=>{
  const windows=new Windows();
  const window=windows.reserve('thread',()=>new TurnWindow('attempt','turn'));
  const feed=new Feed({key:'thread',turn:'turn',active:true,rpc:{}} as Writer,windows);
  const push=(method:string,fields:object)=>feed.push(method,{threadId:'thread',turnId:'turn',itemId:'a',...fields});
  const item={id:'a',type:'reasoning',summary:['inspect','verify'],content:['private']};
  push('item/started',{item:{...item,summary:[]}});
  push('item/reasoning/textDelta',{delta:'private'});
  push('item/reasoning/summaryTextDelta',{summaryIndex:0,delta:'inspect'});
  push('item/reasoning/summaryTextDelta',{summaryIndex:1,delta:'verify'});
  const live=()=>JSON.stringify(window.baseline().blocks);
  assert.ok(!live().includes('private'));
  assert.equal(JSON.parse(live())[0].text,'inspect\nverify');
  push('item/completed',{item});
  assert.equal(JSON.parse(live())[0].text,'inspect\nverify');
  for (const summary of [item.summary,[],null]) {
    const record=project({...item,summary},'turn');
    assert.ok(!JSON.stringify(record).includes('private'));
    const block=JSON.parse(JSON.stringify(record))[0].payload.blocks[0];
    assert.equal(block.text,summary?.length?'inspect\nverify':undefined);
  }
  assert.equal(tool({id:'tool',type:'mcpToolCall',output:{text:'ok'}},true).output,'{"text":"ok"}');
});

test('a partial history item cannot imply success after an interruption or failure',async()=>{
  const data=['interrupted','failed'].map((status,i)=>({id:String(i),status,itemsView:'full',
    items:[{type:'commandExecution',id:'cmd'+i,status:'inProgress',command:'read'}]}));
  const items=await history({call:async()=>({data})},'thread');
  const page=await importPage({method:'host_exchange',revision:3,op:'history.page',request_id:'page',
    target:{binding_id:'b',session_id:'s',workspace_id:'w'},
    route:{import:true,view_id:'v',native_window:4},body:{limit:50}},items);
  const rows=JSON.parse(JSON.stringify(page)).records;
  assert.deepEqual(rows.map((r:{payload:{tool?:{status:string};status?:string}})=>
    r.payload.tool?.status??r.payload.status),['unknown','interrupted','unknown','failed']);
  for(const [item,status] of [
    [{status:'declined'},'cancelled'],[{status:'completed',exitCode:1},'failed'],
    [{type:'webSearch',status:'inProgress'},'unknown'],[{type:'webSearch'},'completed'],
    [{status:'completed',exitCode:0},'completed'],[{success:false},'failed'],
  ] as const){
    const row=JSON.parse(JSON.stringify(project({type:'commandExecution',id:'cmd',...item},'turn')[0]));
    assert.equal(row.payload.tool.status,status);
  }
});
