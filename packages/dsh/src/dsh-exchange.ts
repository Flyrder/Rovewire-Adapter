import { toolArguments, toolOutput, alias, gap, record, row, usage, type Row } from '@rovewire-labs/common/session-exchange';

type NativeEvent = { seq: number; time?: number; type: string; data: unknown };

// An aborted dispatch is an error result in DSH. Match the recorded identity,
// never infer cancellation from the text or from its enclosing program.
function toolStatus(isError: unknown, error: unknown) {
  if (row(error) && (error.code === 'ABORTED' || error.code === 'ABORTED_BEFORE_DISPATCH' ||
      error.code === 'APPROVAL_CANCELLED')) return 'cancelled';
  return isError === true || error ? 'failed' : 'completed';
}

// Match observedTurn's control target. DSH sequence numbers index the
// observation. Search only the current turn, including across a page cut.
function turnStart(events: readonly NativeEvent[], end: NativeEvent, turn: unknown) {
  for (let i=end.seq-1; i>=0 && events[i]; i--) {
    const entry=events[i]!;
    if (entry.type === 'turn/end') break;
    if (entry.type === 'turn/start') return row(entry.data) && entry.data.turn === turn ? entry.seq : undefined;
  }
}

// The session reader exposes an append-only log. Positions depend on the
// native sequence, event identity and projection width, not tool output size.
export function dshIdentity({seq, type, time, data}: NativeEvent) {
  if (!row(data)) return [seq, type, time];
  const message = row(data.message) ? data.message : data;
  return [seq, type, time, message.id, message.toolCallId, data.turn, data.step,
    data.callId, data.subCallId, data.commandId, data.jobId, data.compactionId];
}

// Count visible rows without constructing any text, tools, IDs or usage blocks.
// The common reader checks this against the projector at every requested span.
export function countDsh(event: NativeEvent): number {
  const {type, data} = event;
  if (!row(data)) return 0;
  switch (type) {
    case 'user/message': case 'assistant/message': {
      const user = type === 'user/message';
      const m = user ? data : data.message;
      if (!row(m) || !row(m.source) || m.source.kind !== (user ? 'user' : 'model') ||
          m.role !== (user ? 'user' : 'assistant') || typeof m.id !== 'string' || !Array.isArray(m.content)) return 0;
      let n = 1 + Number(!user && row(m.usage ?? data.usage));
      for (const part of m.content) {
        if (row(part) && (part.type === 'text' && typeof part.text === 'string' ||
            !user && (part.type === 'reasoning' || part.type === 'tool-call' && typeof part.id === 'string'))) continue;
        n++;
      }
      return n;
    }
    case 'tool/call': return Number(typeof data.callId === 'string' && typeof data.name === 'string');
    case 'tool/result': return Number(row(data.message) && typeof data.message.toolCallId === 'string');
    case 'tool/ptc-dispatch-start': case 'tool/ptc-dispatch':
      return Number(typeof data.subCallId === 'string' && typeof data.rootCallId === 'string' &&
        typeof data.parentCallId === 'string');
    case 'plan/mode': return Number(typeof data.active === 'boolean');
    case 'team/mode': return Number(typeof data.enabled === 'boolean');
    case 'compaction/start': case 'compaction/summary': case 'compaction/end': case 'compaction/prune':
      return 1 + Number(row(data.usage));
    case 'turn/start': case 'turn/end': case 'step/start': case 'step/end':
    case 'workspace/changes': case 'session/title': case 'model/selection': case 'request/context':
    case 'agent-preset/selected': case 'llm/retry': case 'llm/retry-started':
    case 'command/run': case 'command/done': case 'job/registered': case 'job/settled':
    case 'approval/asked': case 'approval/decided': return 1;
    default: return 0;
  }
}

export function projectDsh(scope: string, event: NativeEvent, details = false, events: readonly NativeEvent[] = []): Row[] {
  const { type, data, time } = event;
  if (!row(data)) return [];
  const key = alias(scope, event.seq, type);
  const ref = (kind: string, id: unknown) => alias(scope, kind, id);
  const rows: Row[] = [];
  if (type === 'user/message' || type === 'assistant/message') {
    const m = type === 'user/message' ? data : data.message;
    const user = type === 'user/message';
    if (!row(m) || !row(m.source) || m.source.kind !== (user ? 'user' : 'model') ||
        m.role !== (user ? 'user' : 'assistant') || typeof m.id !== 'string' || !Array.isArray(m.content)) return [];
    const id = ref('message', m.id);
    const content: Row[] = [];
    m.content.forEach((part, index) => {
      const block = alias(id, index);
      if (row(part) && part.type === 'text' && typeof part.text === 'string') {
        content.push({ id: block, type: 'text', text: part.text });
      } else if (!user && row(part) && part.type === 'reasoning') {
        content.push({ id: block, type: 'reasoning',
          ...(typeof part.text === 'string' ? { text: part.text } : { availability: ['restricted'] }) });
      } else if (!user && row(part) && part.type === 'tool-call' && typeof part.id === 'string') {
        content.push({ id: block, type: 'tool_call', call_id: ref('call', part.id) });
      } else if (row(part) && (part.type === 'image' || part.type === 'file')) {
        const resource_id = alias(block, 'media');
        content.push({ id: block, type: part.type, resource_id, availability: ['restricted'] });
        rows.push(record(resource_id, 'resource.changed', resource_id, { resource_id, kind: part.type,
          media_type: 'application/octet-stream', availability: 'restricted' }, time));
      } else {
        rows.push(gap(block, '/content/' + index));
      }
    });
    const message: Row = { message_id: id, revision: '1', role: m.role, source: { kind: m.source.kind },
      status: 'committed', content };
    if (!user && typeof m.source.model === 'string') {
      message.model = { model_id: m.source.model, ...(typeof m.source.provider === 'string' ? { provider: m.source.provider } : {}) };
    }
    if (!user && data.interrupted === true) message.finish = 'interrupted';
    const u = m.usage ?? data.usage;
    if (!user && row(u)) {
      const sample = usage(id, u, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
        cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
      message.usage_ids = [sample.usage_id];
      rows.push(record(String(sample.usage_id), 'usage.reported', String(sample.usage_id), sample, time));
    }
    rows.push(record(key, 'message.committed', id, message, time));
  } else if (type === 'tool/call' && typeof data.callId === 'string' && typeof data.name === 'string') {
    const call_id = ref('call', data.callId);
    rows.push(record(key, 'tool.changed', call_id, { call_id, name: data.name, status: 'running', ...toolArguments(data.arguments, details) }, time));
  } else if (type === 'tool/result' && row(data.message) && typeof data.message.toolCallId === 'string') {
    const result_id = ref('result', data.message.id ?? key);
    rows.push(record(key, 'tool.result', result_id, { result_id, call_id: ref('call', data.message.toolCallId),
      status: toolStatus(data.message.isError, data.error),
      ...toolOutput(data.message.content, undefined, data.error, details) }, time));
  } else if ((type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') &&
      typeof data.subCallId === 'string' && typeof data.rootCallId === 'string' && typeof data.parentCallId === 'string') {
    // DSH journals the same normalized arguments on both sides of a dispatch.
    // A history window may begin at the result, without the start or parent.
    const call_id = ref('call', data.subCallId);
    const call = {
      call_id, root_call_id: ref('call', data.rootCallId), parent_call_id: ref('call', data.parentCallId),
      name: typeof data.name === 'string' && data.name ? data.name : 'tool',
      ...toolArguments(data.arguments, details),
    };
    if (type === 'tool/ptc-dispatch-start') {
      rows.push(record(key, 'tool.changed', call_id, { ...call, status: 'running' }, time));
    } else {
      rows.push(record(key, 'tool.result', key, { ...call, result_id: key, status: toolStatus(data.isError, data.error),
        ...toolOutput(data.content, undefined, data.error, details) }, time));
    }
  } else if (['turn/start', 'turn/end', 'step/start', 'step/end'].includes(type)) {
    const name = type.startsWith('step') ? 'step' : 'native_turn';
    const start = type === 'turn/start' ? event.seq : type === 'turn/end' ? turnStart(events,event,data.turn) : undefined;
    const entity = start !== undefined ? alias(scope,'turn',start,data.turn) : ref(name, [data.turn, data.step]);
    const reason = row(data.reason) ? data.reason.kind : undefined;
    const status = reason === 'completed' ? 'completed'
      : reason === 'aborted' ? 'interrupted'
      : reason === 'error' || reason === 'blocked' ? 'failed' : 'unknown';
    rows.push(record(key, 'projection.changed', entity, { key: name, revision: String(event.seq + 1),
      freshness: 'cached', value: { id: entity, phase: type.endsWith('start') ? 'started' : 'ended',
        ...(type === 'turn/end' && {status}) } }, time));
  } else {
    const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
    const label = (v: unknown) => typeof v === 'string' && v.length <= 256 && !/[\u0000-\u001f]/.test(v) ? v : undefined;
    const update = (name: string, value: Row, native?: unknown) => {
      const id = ref(name, native ?? 'session');
      rows.push(record(key, 'projection.changed', id, { key: name, revision: String(event.seq + 1),
        freshness: 'cached', value: { id, ...value } }, time));
    };
    switch (type) {
      case 'workspace/changes':
        update('workspace.changes', { turn: data.turn, seq: event.seq, lifetime: 'session' }, event.seq);
        break;
      case 'session/title': update('session.title', { title: label(data.title) }); break;
      case 'model/selection': update('model', { provider: label(data.provider), model_id: label(data.model),
        effort: label(data.reasoningEffort), source: 'effective' }); break;
      case 'request/context': update('context', { provider: label(data.provider), model_id: label(data.model),
        context_window: count(data.contextWindow) }); break;
      case 'agent-preset/selected': update('preset', { preset: label(data.agentPreset) }); break;
      case 'plan/mode': if (typeof data.active === 'boolean') update('plan.mode', { active: data.active }); break;
      case 'team/mode': if (typeof data.enabled === 'boolean') update('team.mode', { enabled: data.enabled }); break;
      case 'llm/retry': case 'llm/retry-started':
        update('retry', { phase: type === 'llm/retry' ? 'scheduled' : 'started', retry: count(data.retry),
          delay_ms: count(data.delayMs), max_retries: count(data.maxRetries), provider: label(data.provider),
          step_id: ref('step', [data.turn, data.step]) }, data.retryId);
        break;
      case 'command/run': case 'command/done':
        update('command', { phase: type === 'command/run' ? 'started' : 'ended', name: label(data.name),
          outcome: label(data.kind) }, data.commandId);
        break;
      case 'compaction/start': case 'compaction/summary': case 'compaction/end': case 'compaction/prune':
        update('compaction', { phase: type.split('/')[1], shadowed_tokens: count(data.shadowedTokenCount),
          ...(data.sourceCommandId ? { command_id: ref('command', data.sourceCommandId) } : {}),
          ...(data.error ? { status: 'failed' } : {}), ...(data.summary ? { summary_availability: 'restricted' } : {}) },
          data.compactionId ?? key);
        if (row(data.usage)) {
          const sample = usage(key, data.usage, { inputTokens: 'input', outputTokens: 'output', totalTokens: 'total',
            cacheReadTokens: 'cache_read', cacheWriteTokens: 'cache_write', reasoningTokens: 'reasoning' }, 'unknown');
          sample.scope = 'model_call';
          rows.push(record(String(sample.usage_id), 'usage.reported', String(sample.usage_id), sample, time));
        }
        break;
      case 'job/registered': case 'job/settled':
        update('job', { phase: type === 'job/registered' ? 'registered' : 'settled', kind: label(data.kind),
          started_at: count(data.startedAt), finished_at: count(data.finishedAt), status: label(data.status) }, data.jobId);
        break;
      case 'approval/asked': case 'approval/decided':
        // Historical observations never register a live callback.
        update('interaction.history', { kind: 'approval', actionable: false,
          phase: type === 'approval/asked' ? 'asked' : 'decided',
          ...(data.callId ? { call_id: ref('call', data.callId) } : {}) }, data.id);
        break;
    }
  }
  return rows;
}
