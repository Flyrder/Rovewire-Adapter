import assert from 'node:assert/strict';
import test from 'node:test';
import { projectDsh } from '../src/dsh-exchange.js';
import { DshWindow } from '../src/dsh-live.js';
import { controlState, observedTurn, type Services } from '../src/dsh-controls.js';
import type { LocalExchange } from '@rovewire-labs/common/session-exchange';

// Synthetic input replayed through the installed session controllers.
const traces = [
  {
    "version": "0.2.2-rc.3",
    "start": {
      "revision": 0
    },
    "frames": [
      {
        "type": "start",
        "turn": 1,
        "step": 1,
        "attemptId": "a",
        "revision": 1,
        "startedAfterSeq": 0
      },
      {
        "type": "chunk",
        "index": 0,
        "time": 110,
        "chunk": {
          "type": "block-start",
          "index": 0,
          "blockType": "text"
        },
        "attemptId": "a",
        "revision": 2
      },
      {
        "type": "chunk",
        "index": 1,
        "time": 111,
        "chunk": {
          "type": "text-delta",
          "index": 0,
          "text": "A"
        },
        "attemptId": "a",
        "revision": 3
      },
      {
        "type": "end",
        "revision": 4,
        "index": 2,
        "attemptId": "a",
        "outcome": {
          "kind": "abandoned"
        }
      }
    ],
    "resume": {
      "revision": 3,
      "activeAttempt": {
        "attemptId": "a",
        "startedAfterSeq": 0,
        "turn": 1,
        "step": 1,
        "nextIndex": 2,
        "stream": [
          {
            "type": "chunk",
            "time": 110,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "text"
            }
          },
          {
            "type": "text-chunks",
            "time0": 111,
            "index": 0,
            "dt": [],
            "texts": [
              "A"
            ]
          }
        ]
      }
    }
  },
  {
    "version": "0.2.2-rc.5",
    "start": {
      "revision": 0
    },
    "frames": [
      {
        "type": "start",
        "turn": 1,
        "step": 1,
        "attemptId": "a",
        "revision": 1,
        "startedAfterSeq": 0
      },
      {
        "type": "chunk",
        "index": 0,
        "time": 110,
        "chunk": {
          "type": "block-start",
          "index": 0,
          "blockType": "text"
        },
        "attemptId": "a",
        "revision": 2
      },
      {
        "type": "chunk",
        "index": 1,
        "time": 111,
        "chunk": {
          "type": "text-delta",
          "index": 0,
          "text": "A"
        },
        "attemptId": "a",
        "revision": 3
      },
      {
        "type": "end",
        "revision": 4,
        "index": 2,
        "attemptId": "a",
        "outcome": {
          "kind": "abandoned"
        }
      }
    ],
    "resume": {
      "revision": 3,
      "activeAttempt": {
        "attemptId": "a",
        "startedAfterSeq": 0,
        "turn": 1,
        "step": 1,
        "nextIndex": 2,
        "stream": [
          {
            "type": "chunk",
            "time": 110,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "text"
            }
          },
          {
            "type": "text-chunks",
            "time0": 111,
            "index": 0,
            "dt": [],
            "texts": [
              "A"
            ]
          }
        ]
      }
    }
  }
];

test('DSH publishes the control identity across baseline, pull, warm rebind and reconnect', async () => {
  const events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }];
  const session = { id: 's', snapshotEvents: () => events };
  const services = {
    agents: { get: () => ({ status: 'running', session }) },
    sessionController: { cancel: () => ({ accepted: true }) },
  } as unknown as Services;
  const live = new DshWindow(session.id);
  const trace = traces[0]!;
  try {
    live.start({ assistantStream: trace.start });
    const turn = observedTurn('A', events)!;
    const snapshot = live.baselineFor(turn);
    const waiting = live.waitFor(turn, { epoch: snapshot.epoch, after: '0', wait_ms: 1000 });
    for (const frame of trace.frames.slice(0, -1)) live.push(frame);
    assert.equal(snapshot.active, true);
    assert.equal(snapshot.turn_id, turn.id);
    assert.equal((await waiting).rebaseline_required, undefined);
    for (const binding_id of ['A', 'B', 'A']) {
      const request = {
        target: { session_id: 's', binding_id },
        body: { control_grants: ['attempt.cancel'] },
      } as unknown as LocalExchange;
      const state = await controlState(services, request, events, new AbortController().signal);
      const current = observedTurn(binding_id, events);
      const base = live.baselineFor(current);
      const page = await live.waitFor(current, { epoch: base.epoch, after: '0' });
      assert.ok(Array.isArray(page.frames) && page.frames.length > 0);
      for (const item of [base, ...page.frames]) {
        assert.ok(state.active_attempt_id);
        assert.equal(item.turn_id, state.active_attempt_id);
        assert.equal(item.attempt_id, state.active_attempt_id);
        assert.equal(item.turn_id === turn.id, binding_id === 'A');
      }
    }
    for (const stale of [
      observedTurn('A', [...events, { seq: 1, type: 'turn/end', data: { turn: 1 } }]),
      observedTurn('A', [{ ...events[0]!, seq: 9 }]),
      observedTurn('A', [{ ...events[0]!, data: { turn: 2 } }]),
    ]) {
      assert.equal(live.baselineFor(stale).active, false);
      assert.equal((await live.waitFor(stale, { epoch: snapshot.epoch, after: '0' })).rebaseline_required, true);
    }
    const resumed = new DshWindow(session.id);
    try {
      resumed.start({ assistantStream: trace.resume });
      assert.equal(resumed.baselineFor(turn).attempt_id, turn.id);
      assert.notEqual(resumed.epoch, snapshot.epoch);
      assert.equal((await resumed.waitFor(turn, { epoch: snapshot.epoch, after: '0' })).reason, 'epoch_changed');
    } finally { resumed.close(); }
  } finally { live.close(); }
});

for (const trace of traces) test('DSH live reconnect and abandonment ' + trace.version, () => {
  const live = new DshWindow('scope');
  const reconnect = new DshWindow('scope');
  try {
    live.start({ assistantStream: trace.start });
    for(const f of trace.frames.slice(0,-1))live.push(f);
    assert.match(JSON.stringify(live.baseline()),/"text":"A"/);
    live.push(trace.frames.at(-1));
    assert.equal(live.counts.frames,0);
    assert.equal(live.counts.baseline,0);
    const baseline = reconnect.start({ assistantStream: trace.resume });
    assert.match(JSON.stringify(baseline), /"text":"A"/);
    reconnect.push(trace.frames.at(-1));
    assert.equal(reconnect.pull({epoch:live.epoch,after:'0'}).reason,'turn_ended');
    assert.throws(() => reconnect.push(trace.frames.at(-1)));
  } finally {
    live.close();
    reconnect.close();
  }
});

test('DSH tool call delta, resumed snapshot and durable history share a binding-specific identity', async () => {
  const active = new DshWindow('session'), resumed = new DshWindow('session');
  const begin = {type:'block-start',blockType:'tool-call',index:0};
  const info = {id:'raw-id',index:0,name:'run_code'};
  const attempt = {attemptId:'r',turn:1,step:1,startedAfterSeq:0};
  const turn = observedTurn('binding',[{seq:0,type:'turn/start',data:{turn:1}}]);
  const call = {seq:1,type:'tool/call',data:{callId:info.id,name:info.name}};
  try {
    active.start({assistantStream:{revision:0}});
    active.push({...attempt,type:'start',revision:1});
    const push = (index:number, chunk:object) => active.push({type:'chunk',index,attemptId:'r',revision:index+2,chunk});
    push(0,begin);
    push(1,{type:'tool-call-delta',...info,argumentsDelta:'sensitive'});
    for (let i=2;i<102;i++) push(i,{type:'tool-call-delta',index:0,id:info.id,argumentsDelta:'a'});
    push(102,{type:'block-end',index:0,block:{type:'tool-call',...info,arguments:'sensitive'}});
    resumed.start({assistantStream:{revision:3,activeAttempt:{...attempt,nextIndex:2,stream:[
      {type:'chunk',chunk:begin},{type:'tool-call-chunks',...info,args:['sensitive']},
    ]}}});
    for (const binding of ['binding','another','binding']) {
      const key = projectDsh(binding,call)[0]!.entity_id;
      for (const live of [active,resumed]) {
        const base = live.baselineFor(turn,undefined,binding);
        const page = await live.waitFor(turn,{epoch:base.epoch,after:'0'},undefined,binding);
        type Block = {tool:{name:string;call_id:string;status:string}};
        const blocks = base.blocks as Block[], frames = page.frames as {payload:Block}[];
        assert.equal(blocks.length,1);
        assert.equal(frames.length,1);
        assert.equal(blocks[0]!.tool.name,'run_code');
        assert.equal(blocks[0]!.tool.status,'proposed');
        assert.equal(blocks[0]!.tool.call_id,key);
        assert.equal(frames[0]!.payload.tool.call_id,key);
        assert.doesNotMatch(JSON.stringify([base,page]),/raw-id|sensitive/);
      }
    }
  } finally { active.close(); resumed.close(); }
});

test('DSH live stream and resume snapshot publish reasoning text by default', () => {
  const live = new DshWindow('scope');
  const reconnect = new DshWindow('scope');
  try {
    live.start({ assistantStream: { revision: 0 } });
    live.push({ type: 'start', turn: 1, step: 1, attemptId: 'r1', revision: 1, startedAfterSeq: 0 });
    live.push({ type: 'chunk', index: 0, time: 1, attemptId: 'r1', revision: 2,
      chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } });
    live.push({ type: 'chunk', index: 1, time: 2, attemptId: 'r1', revision: 3,
      chunk: { type: 'reasoning-delta', index: 0, text: 'step 1' } });
    live.push({ type: 'chunk', index: 2, time: 3, attemptId: 'r1', revision: 4,
      chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'step 1 done' } } });
    const { frames } = live.pull({ epoch: live.epoch, after: '0' }) as { frames: { kind: string; payload: { kind?: string; text?: string } }[] };
    assert.equal(frames[1]!.payload.kind, 'reasoning');
    assert.equal(frames[1]!.payload.text, 'step 1');
    assert.equal(frames[2]!.payload.text, 'step 1 done');

    const baseline = reconnect.start({
      assistantStream: {
        revision: 3,
        activeAttempt: {
          attemptId: 'r1', startedAfterSeq: 0, turn: 1, step: 1, nextIndex: 2,
          stream: [
            { type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
            { type: 'reasoning-chunks', time0: 2, index: 0, dt: [], texts: ['step 1'] }
          ]
        }
      }
    });
    assert.match(JSON.stringify(baseline), /"kind":"reasoning".*"text":"step 1"/);
  } finally {
    live.close();
    reconnect.close();
  }
});
