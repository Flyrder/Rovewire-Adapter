import {all,type ReadApi} from './catalog.js';
import {alias,historyPage,providerFailure,record,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import {project} from './projection.js';
import type {Native} from './rpc.js';
export async function history(reader:ReadApi,threadId:string){
  const turns=await all(reader,'thread/turns/list',{threadId,sortDirection:'asc',itemsView:'full'});
  const items:Native[]=[];
  for(const turn of turns){
    const values=turn.itemsView==='full'&&Array.isArray(turn.items)?turn.items:
      await all(reader,'thread/items/list',{threadId,turnId:turn.id,sortDirection:'asc'});
    for(const value of values)items.push({turn:turn.id,item:value.item??value});
    if(turn.status==='failed'){
      const message=turn.error?.message;
      const code=providerFailure(message);
      const known=code!=='provider_unavailable'||/provider|model|upstream|\b50[023]\b/i.test(message??'');
      items.push({turn:turn.id,failure:known?code:'execution_failed'});
    } else if(turn.status==='interrupted'||turn.status==='completed'){
      items.push({turn:turn.id,terminal:turn.status});
    }
  }
  return items;
}
export const head=(items:Native[])=>alias(items);
export async function importPage(x:LocalExchange,items:Native[],signal?:AbortSignal){
  const direct=x.route?.import===true && x.route.native_window===4;
  const prev=direct ? null : x.route?.checkpoint as Native|null;
  if(prev){
    const reason=prev.length>items.length?'history_reverted':prev.hash!==head(items.slice(0,prev.length))?'external_append':
      prev.view!==x.route?.view_id?'cursor_expired':null;
    if(reason)return {resync_required:true,reason,head:head(items)};
  }
  const result=await historyPage(direct ? x : {...x,route:{...x.route,checkpoint:prev?.cursor}},items,v=>{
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
  }, v=>v.failure && v.failure!=='execution_failed' ? 2 : 1,signal ? {signal} : {});
  if(direct)return result;
  return {...result,checkpoint:{view:x.route?.view_id,length:items.length,hash:head(items),cursor:result.checkpoint}};
}
