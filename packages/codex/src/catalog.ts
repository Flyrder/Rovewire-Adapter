import {workspaceIdentity} from '@rovewire-labs/common/workspace';
import {alias,Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
export interface ReadApi{call(method:string,p:Native):Promise<Native>}
// The RPC layer caps each reply at 8 MiB. Keep the aggregate cap for
// catalogues without serializing each streaming history page twice.
export async function* pages(reader:ReadApi,method:string,params:Native,signal?:AbortSignal){
  const seen=new Set<string>();
  let cursor:string|undefined;
  do{
    if(signal?.aborted)throw new Rejection('timeout');
    if(seen.size>=256)throw new Rejection('catalog_inconsistent');
    const result=await reader.call(method,{...params,cursor,limit:100});
    if(signal?.aborted)throw new Rejection('timeout');
    const next=result.nextCursor;
    if(!Array.isArray(result.data)||
      (next!=null&&(typeof next!=='string'||seen.has(next))))throw new Rejection('catalog_inconsistent');
    yield result.data as Native[];
    cursor=next;
    if(cursor)seen.add(cursor);
  }while(cursor);
}
export async function all(reader:ReadApi,method:string,params:Native){
  const data:Native[]=[];
  let size=0;
  for await(const batch of pages(reader,method,params)){
    if((size+=Buffer.byteLength(JSON.stringify(batch)))>24*1024*1024)throw new Rejection('backpressure');
    for(const item of batch)data.push(item);
  }
  return data;
}
export function samePath(candidate:string,root:string){
  const key=workspaceIdentity(candidate,[root]);
  return key!==undefined&&key===workspaceIdentity(root,[root]);
}
export function slice(x:LocalExchange,data:Native[],key:string){
  const start=Number(x.body.page??0),limit=Math.min(64,Number(x.body.limit??50));
  if(!Number.isSafeInteger(start)||start<0||start>data.length)throw new Rejection('stale_cursor');
  const has_more=start+limit<data.length;
  return {[key]:data.slice(start,start+limit),has_more,...(has_more?{next:String(start+limit)}:{})};
}
export function handle(host:string,workspace:string,id:string){return alias(host,workspace,id)}
