import {alias,record,gap,toolArguments} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
import {tail} from '@rovewire-labs/common/live-window';
// The app-server's summary is the public presentation surface. Raw
// reasoning content, encrypted blobs and provider extensions stay native.
export function reasoningSummary(item:Native):string {
  return Array.isArray(item.summary)
    ? item.summary.filter((s:unknown) => typeof s === 'string' && s.trim()).join('\n') : '';
}
export function tool(item:Native,end:boolean){
  const name=item.tool??item.name??item.type;
  const args=toolArguments(item.command??item.arguments??item.input,true);
  const result=toolArguments(item.aggregatedOutput??item.output,true);
  return {call_id:item.id,name,phase:end?'end':'start',
    status:!end?'running':item.status==='failed'||item.exitCode?'failed':item.status==='declined'?'cancelled':'completed',
    arguments_state:args.arguments_state,...(args.arguments_state==='available'?{arguments:JSON.stringify(args.arguments)}:{}),
    ...(result.arguments_state==='available'?{output:tail(typeof result.arguments==='string'?result.arguments:JSON.stringify(result.arguments),32768)}:{}),
    ...(Number.isSafeInteger(item.durationMs)?{duration_ms:String(item.durationMs)}:{}),
    ...(Number.isSafeInteger(item.exitCode)?{exit_code:item.exitCode}:{})};
}
export function project(item:Native,turn:string){
  const key=alias(turn,item.id),id=String(item.id??key);
  const base={order:'0',revision:'1',truncated:false,availability:'available'};
  if(['agentMessage','userMessage','reasoning','plan'].includes(item.type)){
    const parts=item.type==='userMessage'?item.content.map((c:Native)=>c.type==='text'?c.text:null):
      item.type==='reasoning'?[reasoningSummary(item)||null]:[item.text];
    if(!parts.length)parts.push(null);
    const blocks=parts.map((text:unknown,i:number)=>({...base,block_id:i?alias(id,i):id,order:String(i),
      kind:item.type==='reasoning'?'reasoning':'text',...(typeof text==='string'?{text}:{availability:'restricted'})}));
    return [record(key,'message.committed',id,{message_id:id,role:item.type==='userMessage'?'user':'assistant',blocks})];
  }
  if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','collabAgentToolCall'].includes(item.type)){
    const fields=tool(item,true);
    // The native history also contains partial items. A missing end is
    // common when the parent was interrupted before the tool replied.
    if (['interrupted','cancelled','canceled'].includes(item.status)) fields.status='cancelled';
    else if (item.success===false || item.status==='error') fields.status='failed';
    else if (fields.status==='completed' && item.status!=='completed' && item.success!==true &&
        item.exitCode!==0 && (item.type!=='webSearch' || item.status!=null)) fields.status='unknown';
    const hidden=(item.aggregatedOutput??item.output)!=null && fields.output==null;
    return [record(key,'tool.execution',id,{...base,...(hidden && {availability:'restricted'}),
      block_id:id,kind:'tool_execution',tool:fields})];
  }
  return [gap(key,'/items')];
}
