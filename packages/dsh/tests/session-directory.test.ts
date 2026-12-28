import assert from 'node:assert/strict';
import test from 'node:test';
import {directory} from '../src/dsh-directory.js';
import {historyPage, page, type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {observedTurn} from '../src/dsh-controls.js';
import {countDsh,dshIdentity,projectDsh} from '../src/dsh-exchange.js';

test('DSH control identity and history distinguish confirmed cancellation from completion',async()=>{
  const start={seq:0,type:'turn/start',data:{turn:7}};
  const id=observedTurn('binding',[start])!.id;
  for (const [kind,expected] of [['aborted','interrupted'],['completed','completed'],['error','failed'],['other','unknown']]) {
    const events=[start,{seq:1,type:'turn/end',data:{turn:7,reason:{kind,reason:{kind:'user'}}}}];
    const x:LocalExchange={method:'host_exchange',revision:3,op:'history.page',request_id:'page',body:{},
      target:{session_id:'demo',workspace_id:'workspace',binding_id:'binding'},route:{import:true}};
    const {records}=page(x,events,e=>projectDsh('binding',e,true,events));
    const tail=await historyPage({...x,route:{import:true,native_window:4,view_id:'v'},body:{limit:1}},
      events,e=>projectDsh('binding',e,true,events),countDsh,{identity:dshIdentity});
    assert.deepEqual(tail.records,(records as unknown[]).slice(-1));
    assert.deepEqual((records as {payload:unknown}[]).map(v=>v.payload),[
      {turn_id:id,status:'running'},{turn_id:id,status:expected}]);
  }
});

test('DSH permission setter targets the live session and model selection requires the host default scope',async()=>{
  const session={id:'demo'};
  let preset='workspace-write';
  let model:{provider:string;model:string;reasoningEffort?:string}={provider:'local',model:'first'};
  const ctx={
    agents:new Map([[session.id,{session,model:{current:()=>model}}]]),
    permissionPresets:{
      catalog:()=>({options:[{value:'plugin',name:'Custom plugin'}]}),
      current:()=>preset,
      set:(target:unknown,name:string)=>{assert.equal(target,session);preset=name},
    },
    sessionController:{selectModel:async(next:typeof model)=>({selected:model=next})},
  };
  const dir=directory(ctx,session.id,[{seq:1,type:'approval/policy',data:{policy:'ask'}}]);
  assert.equal(dir.status().permissions?.approval,'ask');
  await assert.rejects(dir.selectPreset('plugin',true),/session_busy/);
  await assert.rejects(dir.selectPreset('missing',false),/unsupported_semantics/);
  assert.equal(preset,'workspace-write');
  await dir.selectPreset('plugin',false);
  assert.equal(dir.status().permissions?.current,'plugin');
  const run=(scope:string,busy=false)=>dir.invoke({op:'model.select',body:{
    scope,model:{provider:'local',model_id:'second'},
  }} as unknown as LocalExchange,new AbortController().signal,busy);
  await assert.rejects(run('session'),/unsupported_semantics/);
  await assert.rejects(run('session_and_host_default',true),/session_busy/);
  assert.equal(model.model,'first');
  await run('session_and_host_default');
  assert.equal(dir.status().model?.model_id,'second');
  const effort=(id:string,level:string,busy=false)=>dir.invoke({op:'reasoning.select',body:{
    scope:'session_and_host_default',model:{provider:'local',model_id:id},reasoning_effort:level,
  }} as unknown as LocalExchange,new AbortController().signal,busy);
  await assert.rejects(effort('first','max'),/unsupported_semantics/);
  await assert.rejects(effort('second',''),/unsupported_semantics/);
  await assert.rejects(effort('second','max',true),/session_busy/);
  assert.equal(dir.status().thinking_level,null);
  for(const level of ['low','high','max']){
    await effort('second',level);
    assert.equal(directory(ctx,session.id,[]).status().thinking_level,level);
  }
  ctx.sessionController.selectModel=async next=>({selected:next});
  await assert.rejects(effort('second','low'),/outcome_unknown/);
});
