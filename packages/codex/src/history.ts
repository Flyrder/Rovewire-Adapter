import {createHash} from 'node:crypto';
import {pages,type ReadApi} from './catalog.js';
import {alias,historyPage,providerFailure,record,Rejection,streamHistoryPage,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {project} from './projection.js';
import type {Native} from './rpc.js';

function terminal(turn:Native){
  if(turn.status==='failed'){
    const message=turn.error?.message;
    const code=providerFailure(message);
    const known=code!=='provider_unavailable'||/provider|model|upstream|\b50[023]\b/i.test(message??'');
    return {turn:turn.id,failure:known?code:'execution_failed'};
  }
  if(turn.status==='interrupted'||turn.status==='completed')return {turn:turn.id,terminal:turn.status};
}

async function* batches(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const query={threadId,sortDirection:'asc',itemsView:'full'};
  for await(const turns of pages(reader,'thread/turns/list',query,signal)){
    let items:Native[]=[];
    for(const turn of turns){
      const wrap=(value:Native)=>({turn:turn.id,item:value.item??value});
      if(turn.itemsView==='full'&&Array.isArray(turn.items)){
        for(const item of turn.items)items.push(wrap(item));
      }else{
        if(items.length)yield items;
        items=[];
        const params={threadId,turnId:turn.id,sortDirection:'asc'};
        for await(const page of pages(reader,'thread/items/list',params,signal))yield page.map(wrap);
      }
      const end=terminal(turn);
      if(end)items.push(end);
    }
    if(items.length)yield items;
  }
}

// Match alias(items) byte for byte, including empty threads. Session
// binding and revision checks never need to retain earlier native pages.
export async function observeHead(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const hash=createHash('sha256').update('[[');
  let length=0;
  for await(const items of batches(reader,threadId,signal)){
    for(const item of items){
      if(length)hash.update(',');
      length++;
      hash.update(JSON.stringify(item));
    }
  }
  return {length,head:hash.update(']]').digest('hex')};
}

export async function history(reader:ReadApi,threadId:string,signal?:AbortSignal){
  const items:Native[]=[];
  let bytes=0;
  for await(const batch of batches(reader,threadId,signal)){
    if((bytes+=Buffer.byteLength(JSON.stringify(batch)))>24*1024*1024)throw new Rejection('backpressure');
    for(const item of batch)items.push(item);
  }
  return items;
}
export const head=(items:Native[])=>alias(items);
function records(v:Native){
  if(v.terminal){
    const key=alias(v.turn,'end');
    return [record(key,'turn.changed',key,{turn_id:key,status:v.terminal})];
  }
  if(!v.failure)return project(v.item,v.turn);
  const key=alias(v.turn,'failed');
  const failure=record(key,'turn.changed',key,{turn_id:key,status:'failed'});
  if(v.failure==='execution_failed')return [failure];
  return [record(alias(key,'provider'),'gap.recorded',key,{code:v.failure,path:'/provider',
    disposition:'not_recorded',required:false,recoverable:true}),failure];
}
const count=(v:Native)=>v.failure&&v.failure!=='execution_failed'?2:1;
export async function readWindow(x:LocalExchange,reader:ReadApi,threadId:string,signal?:AbortSignal){
  try{
    // Even an unsupported item produces a gap. Every wrapped item has at
    // least one visible row, so only the end of a long batch can be the tail.
    return await streamHistoryPage(x,batches(reader,threadId,signal),records,count,signal,1);
  }catch(error){
    if(signal?.aborted&&error===signal.reason)throw new Rejection('timeout');
    throw error;
  }
}
export async function importPage(x:LocalExchange,items:Native[],signal?:AbortSignal){
  const direct=x.route?.import===true && x.route.native_window===4;
  const prev=direct ? null : x.route?.checkpoint as Native|null;
  if(prev){
    const reason=prev.length>items.length?'history_reverted':prev.hash!==head(items.slice(0,prev.length))?'external_append':
      prev.view!==x.route?.view_id?'cursor_expired':null;
    if(reason)return {resync_required:true,reason,head:head(items)};
  }
  const result=await historyPage(direct ? x : {...x,route:{...x.route,checkpoint:prev?.cursor}},items,records,count,signal ? {signal} : {});
  if(direct)return result;
  return {...result,checkpoint:{view:x.route?.view_id,length:items.length,hash:head(items),cursor:result.checkpoint}};
}
