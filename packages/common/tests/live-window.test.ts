import test from 'node:test';
import assert from 'node:assert/strict';
import { budgets, TurnWindow } from '@rovewire-labs/common/live-window';

test('only a lagging subscriber needs a fresh baseline when the frame ring wraps', async () => {
  const w = new TurnWindow('a', 't');
  const stalled = w.baseline();
  for (let i = 0; i < budgets.frames; ++i) w.text('same', 'text', 'x');
  const fast = w.baseline();
  const waiting = w.wait({...fast, wait_ms:5000});
  w.text('same', 'text', 'y');
  assert.equal(w.pull(stalled).reason, 'ring_overflow');
  assert.deepEqual((await waiting).frames, w.pull(fast).frames);
  const recovered = w.baseline();
  assert.equal(recovered.truncated, false);
  assert.deepEqual(recovered.gaps, []);
  for (let i = 0; i < 4; ++i) w.text('same', 'text', 'z');
  for (const [cut, length] of [[fast, 5], [recovered, 4]] as const) {
    const page = w.pull(cut);
    assert.ok(Array.isArray(page.frames));
    assert.equal(page.frames.length, length);
    assert.ok(page.frames.every(frame => frame.truncated === false));
    assert.equal(page.frames.map(frame => frame.payload.text).join(''), length === 5 ? 'yzzzz' : 'zzzz');
  }
  w.close();
});

test('byte rollover with intact blocks preserves incremental replay', () => {
  const w = new TurnWindow('a', 't');
  const old = w.baseline();
  for (let i = 0; i < 50; i++) w.text('item', 'text', 'p'.repeat(30000), false);
  assert.equal(w.pull(old).reason, 'ring_overflow');
  const fresh = w.baseline();
  w.text('item', 'text', 'x');
  const page = w.pull(fresh);
  assert.ok(Array.isArray(page.frames));
  assert.equal(page.frames[0].truncated, false);
  assert.equal(fresh.truncated, false);
  assert.ok(w.counts.ring <= budgets.ring);
});

test('a withdrawn public summary cannot be recovered by replaying the old cursor', () => {
  const w = new TurnWindow('a', 't');
  const old = w.baseline();
  w.text('s', 'reasoning', 'public-before-withdrawal');
  const visible = w.baseline();
  w.text('s', 'reasoning', '', false, true);
  assert.equal(w.pull(old).rebaseline_required, true);
  assert.doesNotMatch(JSON.stringify([w.baseline(),w.pull(visible)]), /public-before-withdrawal/);
});

test('evicting a withdrawn tool never restores its values from a late update', () => {
  const w = new TurnWindow('a', 't');
  const old = w.baseline();
  w.tool('first','read','start','running',{arguments:'before-args', output:'before-result'});
  w.tool('first','read','end','completed',{arguments_state:'restricted',output_state:'restricted'});
  for(let i=0;i<budgets.count;i++) w.text(String(i),'text','ok');
  const afterEviction = w.baseline();
  assert.equal(afterEviction.truncated, true);
  w.tool('first','read','update','running',{arguments:'late-args',output_delta:'late-result'});
  assert.doesNotMatch(JSON.stringify([w.baseline(),w.pull(old),w.pull(afterEviction)]),/before-|late-/);
});

test('split UTF-16 pairs, escaped content and revision growth keep the baseline and deltas identical', () => {
  const w = new TurnWindow('attempt', 'turn');
  const parts = ['中', '\uD83D', '\uDE80', '\n', '"', '\\', 'a', 'b', '\t', 'c', 'é'];
  let text = '', replay = '';
  for (let i = 0; i < 180; ++i) {
    const part = parts[i % parts.length]!;
    const cursor = w.baseline();
    w.text('block', 'text', part);
    text += part;
    const {frames} = w.pull(cursor) as {frames:{payload:{text:string}}[]};
    assert.equal(frames.length, 1);
    replay += frames[0]!.payload.text;
    const {blocks} = w.baseline() as {blocks:{text:string}[]};
    assert.equal(blocks[0]!.text, text);
    assert.equal(replay, text);
  }
  // Fill a UTF-8 block at a revision digit boundary. The wire limit includes
  // JSON escaping, the revision string and the enclosing object.
  const step = '好\n"\\'.repeat(260);
  for (let i = 0; i < 50; ++i) {
    w.text('block', 'text', step);
    const {blocks} = w.baseline() as {blocks:{text:string}[]};
    assert.ok(Buffer.byteLength(JSON.stringify(blocks[0])) <= budgets.block);
    assert.ok(blocks[0]!.text.endsWith(step));
  }
  assert.equal(w.baseline().truncated, true);
});

test('a dropped native frame wakes a pending reader once and forces a new cut', async () => {
  for (const invalid of ['id','payload']) {
    const w = new TurnWindow('a','t');
    w.text('block','text','ok');
    const prev = w.baseline();
    const waiting = w.wait({...prev,wait_ms:5000});
    if (invalid === 'id') w.text('x'.repeat(257),'text','invalid');
    else w.event('usage','usage.updated',{large:'x'.repeat(131072)});
    assert.equal(w.pull(prev).rebaseline_required,true);
    assert.equal((await waiting).rebaseline_required,true);
    const base = w.baseline();
    assert.equal(base.truncated,true);
    w.text('block','text','still valid');
    const {frames} = w.pull(base) as {frames:{truncated:boolean}[]};
    assert.equal(frames.length,1);
    assert.equal(frames[0]!.truncated,false);
  }
});
