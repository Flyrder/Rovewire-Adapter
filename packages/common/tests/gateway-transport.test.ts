import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { JsonValue } from '@rovewire-labs/common/json';
import {
  GatewayTransport,
  createGatewayTransport,
  dshSubmissionScope,
  isGatewayError,
  type GatewayStreams,
  type GatewayTransportOptions,
} from '@rovewire-labs/common/gateway-transport';
import {
  FAKE_IDENTITY,
  FakeCore,
  createAttachedGateway,
} from './fixtures/fake-gateway.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-gateway.js', import.meta.url));

function attachTransport(core: FakeCore, extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    attach: createAttachedGateway(core),
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 3_000,
    connectTimeoutMs: 3_000,
    ...extra,
  });
}

function ownedTransport(extra: Partial<GatewayTransportOptions> = {}): GatewayTransport {
  return createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    identity: FAKE_IDENTITY,
    requestTimeoutMs: 5_000,
    connectTimeoutMs: 15_000,
    shutdownTimeoutMs: 2_000,
    ...extra,
  });
}

test('negotiates the Hello and reports the accepted capabilities', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  try {
    const session = await transport.connect();
    assert.deepEqual(session.capabilities, ['host_session_v1_r3']);
    assert.equal(session.identity, FAKE_IDENTITY);
    assert.equal(session.revision, '1');
    assert.equal(core.calls[0]?.method, 'hello');
    assert.equal(transport.running, true);
    assert.equal(transport.owned, false);
  } finally {
    await transport.close();
  }
});

test('uses owned Gateway readiness identities to scope DSH submissions', async () => {
  const peer = 'cd'.repeat(32);
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [FIXTURE],
    env: { FAKE_GATEWAY_REQUESTER: FAKE_IDENTITY, FAKE_GATEWAY_ENDPOINT: peer },
  });
  try {
    assert.equal(dshSubmissionScope(await transport.connect()), FAKE_IDENTITY + '/' + peer);
  } finally {
    await transport.close();
  }
});

test('connect fails with unsupported_capability when a required name is rejected', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core, { capabilities: ['host_session_v1_r3', 'fixture.extra'] });
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'unsupported_capability');
      return true;
    });
    assert.equal(transport.state, 'disconnected');
  } finally {
    await transport.close();
  }
});

test('an owned Gateway announces readiness and is reaped on dispose', async () => {
  const transport = ownedTransport();
  const session = await transport.connect();
  const pid = transport.pid;
  assert.equal(transport.owned, true);
  assert.match(session.address ?? '', /^fake:\/\/gateway\//);
  assert.ok(pid !== undefined && pid > 0);
  await transport.close();
  assert.equal(transport.running, false);
  assert.equal(transport.state, 'closed');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('an attached dispose detaches and leaves the external Gateway running', async () => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  await transport.connect();
  await transport.close();
  assert.equal(core.detached, 1);
  assert.equal(transport.owned, false);
  assert.equal(transport.state, 'closed');
  const reply = await core.handle('{"method":"lookup","request_id":"nobody"}');
  assert.match(String(reply), /not_found/);
});

test('a failed connect against a pipe-holding descendant returns boundedly instead of waiting for close', async () => {
  // The fixture never announces readiness and leaves a grandchild holding the
  // inherited stdio pipes, so the child's `close` event never fires.
  const stuck = fileURLToPath(new URL('./fixtures/stuck-gateway.js', import.meta.url));
  const transport = createGatewayTransport({
    gatewayCommand: process.execPath,
    gatewayArgs: [stuck],
    connectTimeoutMs: 250,
    shutdownTimeoutMs: 300,
  });
  const started = Date.now();
  try {
    await assert.rejects(transport.connect(), (error: unknown) => {
      assert.ok(isGatewayError(error));
      assert.equal(error.code, 'timeout');
      return true;
    });
    const elapsed = Date.now() - started;
    // connect timeout (250 ms) + failed-connect shutdown grace (500 ms) + margin.
    assert.ok(elapsed < 2_000, 'a failed connect must return boundedly, took ' + String(elapsed) + 'ms');
    assert.equal(transport.state, 'disconnected');
    assert.equal(transport.running, false);
  } finally {
    await transport.close();
  }
});

const describe = {
  op: 'host.describe', request_id: 'aa112233-4455-4677-8899-aabbccddeeff', body: {}, target: {},
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

async function deliverLateStream(opening: { resolve(streams: GatewayStreams): void }): Promise<void> {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const closed = Promise.all([once(readable, 'close'), once(writable, 'close')]);
  opening.resolve({ readable, writable });
  await closed;
  assert.equal(writable.writableEnded, false);
  assert.equal(writable.readableLength, 0);
}

test('attached Hello times out during open without waiting for detach or writing to a late stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const opening = deferred<GatewayStreams>();
  const detaching = deferred<void>();
  const dispose = t.mock.fn(() => detaching.promise);
  const transport = createGatewayTransport({
    attach: { open: () => opening.promise, dispose },
    connectTimeoutMs: 30,
    shutdownTimeoutMs: 7,
  });
  const { signal } = new AbortController();
  const failed = assert.rejects(transport.connect({ signal }), { code: 'timeout' });
  t.mock.timers.tick(30);
  await failed;
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(transport.state, 'disconnected');
  assert.equal(dispose.mock.callCount(), 1);

  const closed = transport.close();
  t.mock.timers.tick(7);
  await closed;
  detaching.reject(new Error('late detach failure'));
  await deliverLateStream(opening);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(transport.state, 'closed');
});

test('an attached request spends one budget on Hello, opening the RPC stream and reading its reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const attach = createAttachedGateway(core);
  const hello = await attach.open();
  const negotiating = deferred<GatewayStreams>();
  const requested = deferred<void>();
  const opening = deferred<GatewayStreams>();
  attach.open = () => {
    if (!core.connections) return negotiating.promise;
    requested.resolve();
    return opening.promise;
  };
  const transport = attachTransport(core, { attach, requestTimeoutMs: 50 });
  t.after(() => transport.close());
  const { signal } = new AbortController();
  const failed = assert.rejects(transport.hostExchange(describe, { signal }), { code: 'timeout' });
  t.mock.timers.tick(17);
  negotiating.resolve(hello);
  await requested.promise;
  t.mock.timers.tick(21);
  const readable = new PassThrough();
  const writable = new PassThrough();
  const written = once(writable, 'data');
  opening.resolve({ readable, writable });
  await written;
  t.mock.timers.tick(11);
  assert.equal(readable.destroyed, false);
  t.mock.timers.tick(1);
  await failed;
  assert.equal(readable.destroyed, true);
  assert.equal(writable.destroyed, true);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(transport.running, true);
  assert.equal(core.detached, 0);
});

test('default R3 deadlines leave room for cold starts and long polls while explicit limits win', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fixtures = JSON.parse(readFileSync('../contract-fixtures.json', 'utf8'));
  async function stalled(op: string, budget: number, config?: number, perCall?: number) {
    const core = new FakeCore();
    const attach = createAttachedGateway(core);
    const transport = createGatewayTransport({
      attach, identity: FAKE_IDENTITY, ...(config === undefined ? {} : {requestTimeoutMs:config}),
    });
    try {
      const linkedSession = await transport.connect();
      const opening = deferred<GatewayStreams>();
      attach.open = () => opening.promise;
      const { method, revision, ...input } = fixtures.find((f: {request:{op:string}}) => f.request.op === op).request;
      let settled = false;
      const pending = transport.hostExchange(input, {
        linkedSession, ...(perCall === undefined ? {} : {timeoutMs:perCall}),
      }).finally(() => { settled = true; });
      const failed = assert.rejects(pending, {code:'timeout'});
      t.mock.timers.tick(budget - 1);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(settled, false, op);
      t.mock.timers.tick(1);
      await failed;
      await deliverLateStream(opening);
      assert.equal(transport.running, true);
    } finally {
      await transport.close();
    }
  }
  await stalled('session.create', 115_000);
  await stalled('queue.update', 115_000);
  await stalled('permission.select', 115_000);
  await stalled('state.wait', 35_000);
  await stalled('live.pull', 35_000);
  await stalled('catalog.list', 35_000);
  await stalled('session.create', 15_000, 15_000);
  await stalled('session.create', 250, 15_000, 250);
});

test('aborting an attached RPC while opening frees its slot and prevents a late write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const attach = createAttachedGateway(core);
  const transport = attachTransport(core, { attach, maxPendingCalls: 1 });
  t.after(() => transport.close());
  const linkedSession = await transport.connect();
  const opening = deferred<GatewayStreams>();
  const open = t.mock.fn(() => opening.promise);
  attach.open = open;
  const controller = new AbortController();
  const options = { signal: controller.signal, linkedSession };
  const failed = assert.rejects(transport.hostExchange(describe, options), { code: 'aborted' });
  assert.equal(open.mock.callCount(), 1);
  controller.abort();
  await failed;
  await assert.rejects(transport.hostExchange(describe, options), { code: 'aborted' });
  assert.equal(open.mock.callCount(), 1);
  await deliverLateStream(opening);
  assert.equal(transport.session, linkedSession);
  assert.equal(core.detached, 0);
});

test('an overdue attached open cannot send a request before the timer callback runs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const attach = createAttachedGateway(core);
  const transport = attachTransport(core, { attach });
  t.after(() => transport.close());
  const linkedSession = await transport.connect();
  const opening = deferred<GatewayStreams>();
  attach.open = () => opening.promise;
  const failed = assert.rejects(transport.hostExchange(describe, { linkedSession, timeoutMs: 8 }), { code: 'timeout' });
  // Advance the clock without dispatching timers, as after a busy event loop.
  t.mock.timers.setTime(Date.now() + 8);
  await deliverLateStream(opening);
  await failed;
  assert.equal(transport.session, linkedSession);
});

test('an attached Hello waiter may abort or time out independently of the negotiating caller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const opening = deferred<GatewayStreams>();
  const open = t.mock.fn(() => opening.promise);
  const transport = attachTransport(core, { attach: { open } });
  t.after(() => transport.close());
  const first = transport.connect();
  const controller = new AbortController();
  const cancelled = assert.rejects(transport.connect({ signal: controller.signal }), { code: 'aborted' });
  const short = assert.rejects(transport.hostExchange(describe, { timeoutMs: 5 }), { code: 'timeout' });
  controller.abort();
  t.mock.timers.tick(5);
  await Promise.all([cancelled, short]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(transport.state, 'connecting');
  opening.resolve(await createAttachedGateway(core).open());
  assert.equal(await first, transport.session);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(core.calls.map(call => call.method), ['hello']);
});

test('disconnect during an attached Hello permits immediate reconnect and discards the old stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const opening = deferred<GatewayStreams>();
  const attach = { open: () => opening.promise };
  const transport = attachTransport(core, { attach });
  t.after(() => transport.close());
  const cancelled = assert.rejects(transport.connect(), { code: 'disconnected' });
  await transport.disconnect();
  attach.open = createAttachedGateway(core).open;
  const session = await transport.connect();
  await cancelled;
  await deliverLateStream(opening);
  assert.equal(transport.session, session);
  assert.equal(core.connections, 1);
});

test('disconnect cancels attached reads and opens, bounds detach and allows a fresh Hello', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const core = new FakeCore();
  const attach = createAttachedGateway(core);
  const transport = attachTransport(core, { attach, shutdownTimeoutMs: 20 });
  t.after(() => transport.close());
  const linkedSession = await transport.connect();
  const readable = new PassThrough();
  const writable = new PassThrough();
  const written = once(writable, 'data');
  attach.open = async () => ({ readable, writable });
  const reading = assert.rejects(transport.hostExchange(describe, { linkedSession }), { code: 'disconnected' });
  await written;

  const opening = deferred<GatewayStreams>();
  const detaching = deferred<void>();
  attach.open = () => opening.promise;
  attach.dispose = () => detaching.promise;
  const waiting = assert.rejects(transport.hostExchange(describe, { linkedSession }), { code: 'disconnected' });
  const disconnected = transport.disconnect();
  await Promise.all([reading, waiting]);
  assert.equal(readable.destroyed, true);
  const short = assert.rejects(transport.connect({ timeoutMs: 4 }), { code: 'timeout' });
  t.mock.timers.tick(4);
  await short;
  t.mock.timers.tick(16);
  await disconnected;
  opening.reject(new Error('late open failure'));
  detaching.reject(new Error('late detach failure'));
  Object.assign(attach, createAttachedGateway(core));
  assert.notEqual(await transport.connect(), linkedSession);
  assert.equal(core.connections, 2);
});

test('R3 rejects a mismatched response and never retries a lost call on another method', async t => {
  const core = new FakeCore();
  const transport = attachTransport(core);
  t.after(() => transport.close());
  const handle = core.handle.bind(core);
  let calls = 0;
  core.handle = async text => {
    const frame = JSON.parse(text);
    if (!frame.method) return handle(text);
    assert.equal(frame.method, 'host_exchange');
    assert.equal(frame.revision, 3);
    calls++;
    const data = { ...describe, revision: calls === 1 ? 1 : 3, result: {} };
    return JSON.stringify({status:'ok',body:{method: frame.method, data}});
  };
  await assert.rejects(transport.hostExchange(describe), {code:'protocol_error'});
  assert.equal((await transport.hostExchange(describe)).revision, 3);
  core.handle = handle;
  core.dropNext('host_exchange');
  await assert.rejects(transport.hostExchange(describe), {code:'disconnected'});
  assert.deepEqual(core.calls.filter(x => x.method !== 'hello').map(x => x.method), ['host_exchange']);
});

test('a silent R3 peer is bounded and cannot accumulate pending calls', async t => {
  const core = new FakeCore();
  const transport = attachTransport(core, { maxPendingCalls: 1 });
  t.after(() => transport.close());
  await transport.connect();
  core.silent('host_exchange');
  const pending = transport.hostExchange(describe, { timeoutMs: 150 });
  await assert.rejects(transport.hostExchange(describe), {code:'backpressure'});
  await assert.rejects(pending, {code:'timeout'});
});

test('tagged desktop bridge routes reversed and coalesced replies by request', async t => {
  const transport = ownedTransport({env:{ROVEWIRE_BRIDGE_TAGGED:'1'}});
  t.after(()=>transport.close());
  await transport.connect();
  const [first,second] = await Promise.all([transport.hostExchange(describe),
    transport.hostExchange({...describe,request_id:'ba112233-4455-4677-8899-aabbccddeeff'})]);
  assert.deepEqual(first.result,{id:1});
  assert.deepEqual(second.result,{id:2});
});

const r3 = 'host_session_v1_r3';
const r4 = 'host_session_v1_r4';
const target = { session_id:'session', binding_id:'binding' };
const command = {
  ...describe, op:'command.invoke', target, body:{command_id:'status', arguments:''},
  if_match:{profile_epoch:'current', head:'head'},
};
const history = { ...describe, op:'history.page', target };
const historyReply = {
  op:history.op, request_id:history.request_id, revision:4,
  projection:{version:1, ...target, source:'gateway'},
  result:{view_id:'v', head:'h', cut:'0', records:[], has_more:false},
};
const failure = {
  op:command.op, request_id:command.request_id, revision:4,
  error:{code:'outcome_unknown', message:'check receipt', effect:'unknown', stage:'recovery', retryable:false},
};

// Exercise the real length-prefixed stream and record every frame, including a lost command.
type Frame = Record<string, JsonValue>;
function gatewayPeer(handle: (frame: Frame) => unknown, options: Partial<GatewayTransportOptions> = {}) {
  const core = new FakeCore();
  const frames: Frame[] = [];
  const peer = { capabilities:[r3, r4], frames, transport:attachTransport(core, options) };
  core.handle = async text => {
    const frame: Frame = JSON.parse(text);
    frames.push(frame);
    if (!frame.method) return JSON.stringify({ status:'ok', body:peer.capabilities });
    const data = await handle(frame);
    if (data === null) {
      core.droppedStream = true;
      return null;
    }
    return JSON.stringify({ status:'ok', body:{method:frame.method, data} });
  };
  return peer;
}

test('R4 hostExchange retains the projection and revision and leaves file transfers unversioned', async t => {
  const { transport, frames } = gatewayPeer(frame => frame.method === 'file_transfer' ? { ok:true } : historyReply);
  t.after(() => transport.close());
  const input = { ...history, target:{ ...target } };
  const pending = transport.hostExchange(input);
  input.target.session_id = 'other';
  assert.deepEqual(await pending, historyReply);
  assert.deepEqual(transport.session?.capabilities, [r3, r4]);
  assert.equal(transport.session?.revision, '1');
  assert.deepEqual(await transport.transfer('read', { offset:'0' }), { ok:true });
  assert.deepEqual(frames, [
    { revision:'1', required:[r3], optional:[r4] },
    { ...history, method:'host_exchange', revision:4 },
    { method:'file_transfer', op:'read', body:{ offset:'0' } },
  ]);
});

test('R4 rejects malformed requests before dispatch and rejects replay across bindings on the same link', async t => {
  const { transport, frames } = gatewayPeer(() => historyReply);
  t.after(() => transport.close());
  for (const input of [
    { ...history, target:{ session_id:'session' } },
    { ...history, body:{ before:'4' } },
    { ...history, projection:historyReply.projection },
    { ...command, if_match:{} },
  ]) {
    await assert.rejects(transport.hostExchange(input), { code:'invalid_request' });
  }
  assert.equal(frames.length, 1);
  await assert.rejects(transport.hostExchange({ ...history, target:{ ...target, binding_id:'other' } }),
    { code:'protocol_error' });
  assert.equal(frames.length, 2);
});

test('a large submission snapshots nested content before Hello and preserves the original receipt', async t => {
  const text = 'x'.repeat(48 * 1024);
  const part = { id:'text', type:'text', text };
  const input = { ...describe, op:'message.submit', target, if_match:{ profile_epoch:'epoch', head:'head' },
    body:{ mode:'start', client_message_id:'draft', content:[part] } };
  const result = { receipt:{ receipt_id:input.request_id, state:'accepted', effect:'admitted',
    client_message_id:'draft', attempt_id:'attempt', turn_id:'turn' } };
  const response = { op:input.op, request_id:input.request_id, revision:4, result };
  const { transport, frames } = gatewayPeer(() => response);
  t.after(() => transport.close());
  const pending = transport.hostExchange(input);
  part.text = 'edited while waiting';
  input.if_match.head = 'other';
  assert.deepEqual(await pending, response);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1]?.body, { ...input.body, content:[{ ...part, text }] });
  assert.deepEqual(frames[1]?.if_match, { profile_epoch:'epoch', head:'head' });
});

test('a link lost between Hello and dispatch cannot migrate a pending command to a replacement link', async t => {
  const peer = gatewayPeer(() => failure);
  const { transport, frames } = peer;
  t.after(() => transport.close());
  await transport.connect();
  const pending = assert.rejects(transport.hostExchange(command), {code:'disconnected'});
  await transport.disconnect();
  peer.capabilities = [r3];
  assert.deepEqual((await transport.connect()).capabilities, [r3]);
  await pending;
  assert.deepEqual(frames.map(frame => frame.method ?? 'hello'), ['hello', 'hello']);
});

test('an uncorrelated error on an R4 link cannot confirm a write rejection', async t => {
  const core = new FakeCore();
  const frames: Frame[] = [];
  core.handle = async text => {
    const frame = JSON.parse(text);
    frames.push(frame);
    return frame.method
      ? JSON.stringify({status:'error', body:{code:'grant_denied', message:'no receipt'}})
      : JSON.stringify({status:'ok', body:[r3, r4]});
  };
  const transport = attachTransport(core);
  t.after(() => transport.close());
  await assert.rejects(transport.hostExchange(command), {code:'protocol_error'});
  assert.equal(frames.length, 2);
});

test('R4 checks error identities and never retries a command on a malformed or downgraded response', async t => {
  let response: unknown = failure;
  const { transport, frames } = gatewayPeer(() => response);
  t.after(() => transport.close());
  await assert.rejects(transport.hostExchange(command), failure.error);
  const changes = [
    { revision:3 }, { op:'message.submit' }, { request_id:'ba112233-4455-4677-8899-aabbccddeeff' },
    { projection:historyReply.projection }, { error:{ ...failure.error, retryable:true } },
    { error:{ ...failure.error, effect:'none' } }, { error:{ ...failure.error, stage:'unknown' } },
    { result:{} }, { unexpected:true },
  ];
  for (const [i, change] of changes.entries()) {
    const request_id = i.toString().padStart(8, '0') + '-4455-4677-8899-aabbccddeeff';
    response = { ...failure, request_id, ...change };
    await assert.rejects(transport.hostExchange({ ...command, request_id }), {code:'protocol_error'});
  }
  assert.equal(frames.length, changes.length + 2);
  assert.ok(frames.slice(1).every(frame => frame.revision === 4 && frame.op === command.op));
});

test('a lost R4 command is sent once across R4 to R3 to R4 reconnects, then looked up by original ID', async t => {
  const peer = gatewayPeer(frame => {
    if (frame.op === command.op) return null;
    if (frame.op === 'request.lookup') return {
      revision:3, op:frame.op, request_id:frame.request_id, result:{ found:true,
        receipt:{ receipt_id:command.request_id, state:'completed', effect:'applied' } },
    };
    return historyReply;
  });
  const { transport, frames } = peer;
  t.after(() => transport.close());
  const first = await transport.connect();
  await assert.rejects(transport.hostExchange(command), { code:'disconnected' });
  assert.equal(transport.state, 'disconnected');
  peer.capabilities = [r3];
  const lookup = { ...describe, op:'request.lookup', request_id:'ba112233-4455-4677-8899-aabbccddeeff',
    body:{ original_request_id:command.request_id } };
  const receipt = await transport.hostExchange(lookup);
  assert.equal(receipt.revision, 3);
  assert.deepEqual(transport.session?.capabilities, [r3]);
  await assert.rejects(transport.hostExchange(history, { linkedSession:first }), { code:'disconnected' });
  await transport.disconnect();
  peer.capabilities = [r3, r4];
  assert.deepEqual(await transport.hostExchange(history), historyReply);
  assert.deepEqual(frames.filter(frame => frame.method), [
    { ...command, method:'host_exchange', revision:4 },
    { ...lookup, method:'host_exchange', revision:3 },
    { ...history, method:'host_exchange', revision:4 },
  ]);
  assert.equal(frames.filter(frame => !frame.method).length, 3);
});

test('an explicit R3 offer rejects an unsolicited R4 selection and a projected R3 reply', async t => {
  const peer = gatewayPeer(() => ({ ...historyReply, revision:3 }), { optionalCapabilities:[] });
  const { transport, frames } = peer;
  t.after(() => transport.close());
  await assert.rejects(transport.hostExchange(command), {code:'protocol_error'});
  assert.deepEqual(frames, [{revision:'1', required:[r3], optional:[]}]);
  peer.capabilities = [r3];
  await assert.rejects(transport.hostExchange(history), {code:'protocol_error'});
  assert.equal(frames.at(-1)?.revision, 3);
});
