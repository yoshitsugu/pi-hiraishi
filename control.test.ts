import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkRank as rank, type NetworkMode } from './policy.ts';
import {
  effectiveMode, heldByParent, initialControl, isStopped, next, offSince, resumeMode, stoppedSince, turn,
  type Choice, type Control,
} from './control.ts';

const configured = (mode: NetworkMode, ceiling: NetworkMode = mode): Control =>
  next(initialControl, { type: 'configured', settings: { mode, ceiling } });
const choose = (control: Control, choice: Choice): Control => next(control, { type: 'choose', choice });
const off = (control: Control, by: 'user' | 'parent' = 'user'): Control => next(control, { type: 'off', by });
const lifted = (control: Control, stops = control.stops): Control => next(control, { type: 'lifted', stops });
const on = (control: Control): Control => {
  const chosen = choose(control, 'on');
  const result = turn(chosen, { choice: 'on', stops: chosen.stops });
  assert('mode' in result);
  const restored = lifted(chosen);
  assert.equal(effectiveMode(restored), result.mode);
  return restored;
};

// Exhaustive interleavings do not isolate this parent-off turn; keep this direct guard test.
test('turn refuses a command while the parent holds the stop', () => {
  const held = off(configured('http-all'), 'parent');
  assert.deepEqual(turn(held, { choice: 'http-all', stops: held.stops }), { refused: 'parent-off' });
});

// Exhaustive interleavings do not isolate this parent-off lift; keep this direct guard test.
test('lifted cannot release a parent-held stop', () => {
  const held = off(configured('http-all'), 'parent');
  assert.deepEqual(lifted(held), held);
});

// Exhaustive interleavings do not isolate this parent-off choice; keep this direct guard test.
test('choose does not replace the choice while the parent holds the stop', () => {
  const held = off(configured('http-all'), 'parent');
  assert.deepEqual(choose(held, 'allowlist'), held);
});

test('parent on lifts only the parent hold', () => {
  const held = off(configured('http-all'), 'parent');
  const released = next(held, { type: 'parent-on' });
  assert.equal(heldByParent(released), false);
  assert.equal(isStopped(released), true);
  assert.equal(released.stops, held.stops);
  assert.equal(effectiveMode(released), 'off');
});

test('only lifted with the issuing stop count releases a stop', () => {
  const running = configured('http-get', 'http-all');
  const stopped = off(running);
  const chosen = choose(stopped, 'http-all');
  assert.equal(chosen.chosen, 'http-all');
  assert.equal(isStopped(chosen), true);
  assert.deepEqual(lifted(chosen, stopped.stops - 1), chosen);
  const arrived = lifted(chosen);
  assert.equal(isStopped(arrived), false);
  assert.equal(arrived.chosen, 'http-all');
});

test('a widening choice interrupted by off is restored by the next on', () => {
  const previous = lifted(choose(configured('http-get', 'http-all'), 'allowlist'));
  const widening = choose(previous, 'http-all');
  const stopped = off(widening);
  assert.equal(stopped.chosen, 'http-all');
  const restored = on(stopped);
  assert.equal(restored.chosen, 'http-all');
  assert.equal(effectiveMode(restored), 'http-all');
});

test('off and on restore a narrowed mode, including across a move', () => {
  const narrowed = lifted(choose(configured('http-all'), 'allowlist'));
  const restored = on(off(narrowed));
  assert.equal(restored.chosen, 'allowlist');
  assert.equal(effectiveMode(restored), 'allowlist');
  const moved = next(off(narrowed), { type: 'moved' });
  assert.equal(moved.chosen, 'allowlist');
  assert.equal(on(moved).chosen, 'allowlist');
});

test('a move keeps only a choice within the configured mode', () => {
  const widened = choose(configured('http-get', 'http-all'), 'http-all');
  const moved = next(widened, { type: 'moved' });
  assert.equal(moved.chosen, undefined);
  assert.equal(effectiveMode(moved), 'http-get');
  assert.equal(resumeMode(moved), 'http-get');
  const narrowed = choose(configured('http-all'), 'allowlist');
  assert.equal(next(narrowed, { type: 'moved' }).chosen, 'allowlist');
});

test('choices made before configuration are replayed in order', () => {
  let control = choose(initialControl, 'on');
  control = choose(control, 'http-all');
  const opened = next(control, { type: 'configured', settings: { mode: 'http-get', ceiling: 'http-all' } });
  assert.equal(opened.chosen, 'http-all');
  assert.deepEqual(opened.early, []);
  assert.equal(effectiveMode(opened), 'http-all');
  const moved = next(control, { type: 'moved' });
  const movedOpened = next(moved, { type: 'configured', settings: { mode: 'http-get', ceiling: 'http-all' } });
  assert.equal(movedOpened.chosen, undefined);
  assert.equal(effectiveMode(movedOpened), 'http-get');
});

test('every off increments the stop count', () => {
  let control = configured('http-get');
  for (const by of ['user', 'user', 'parent', 'user'] as const) {
    const before = control.stops;
    control = off(control, by);
    assert.equal(control.stops, before + 1);
  }
  assert.equal(control.stops, 4);
});

test('turn refuses a later off and a mode above the ceiling', () => {
  const control = configured('http-get');
  assert.deepEqual(turn(control, { choice: 'http-all', stops: control.stops }), { refused: 'ceiling' });
  const stopped = off(control);
  assert.deepEqual(turn(stopped, { choice: 'http-get', stops: stopped.stops - 1 }), { refused: 'later-off' });
});

test('on with a ceiling of off lifts only the stop', () => {
  const stopped = off(configured('off'));
  const restored = on(stopped);
  assert.equal(restored.chosen, 'on');
  assert.equal(isStopped(restored), false);
  assert.equal(effectiveMode(restored), 'off');
  assert.equal(resumeMode(restored), 'off');
});

test('stoppedSince detects both a current stop and an off followed by on', () => {
  const running = configured('http-get');
  const stopped = off(running);
  const resumed = on(stopped);
  assert.equal(offSince(running, stopped), true);
  assert.equal(offSince(running, resumed), true);
  assert.equal(offSince(stopped, stopped), false);
  assert.equal(stoppedSince(running, stopped), true);
  assert.equal(stoppedSince(running, resumed), true);
  assert.equal(stoppedSince(stopped, stopped), true);
  assert.equal(stoppedSince(running, configured('http-all')), false);
  assert.equal(stoppedSince(resumed, resumed), false);
});

test('on restores the last selected open mode', () => {
  const configuredMode = configured('http-get', 'http-all');
  assert.equal(resumeMode(configuredMode), 'http-get');
  const narrowed = choose(configuredMode, 'allowlist');
  assert.equal(resumeMode(narrowed), 'allowlist');
  assert.equal(resumeMode(choose(narrowed, 'on')), 'allowlist');
  const widened = choose(narrowed, 'http-all');
  assert.equal(resumeMode(widened), 'http-all');
  assert.equal(effectiveMode(widened), 'http-all');
});

// The expected stop, parent hold, widest request and last mode are accounted for independently here. A queue turn
// has a begin and a finish step, so every action can arrive while the sandbox is switching.
// This sequence mirrors the ordering in hiraishi.ts and shares only the functions from control.ts; sandbox.test.ts
// guards the ordering in hiraishi.ts.
test('all command and parent interleavings preserve the independent account through depth six and queued completion', t => {
  type Job = { kind: 'command'; choice: Choice; stops: number; offs: number } | { kind: 'off' } | { kind: 'tree' };
  type Busy = { mode?: NetworkMode; lifts?: number; offs: number };
  type State = {
    control: Control; started: boolean; box: NetworkMode; busy?: Busy; queue: readonly Job[];
    widest: NetworkMode; last?: NetworkMode; halted: boolean; held: boolean; offs: number;
  };
  const actions = ['allowlist', 'http-all', 'on', 'off', 'parent-off', 'parent-on', 'tree', 'start', 'step'] as const;
  const depth = 6;
  const startedAt = Date.now();
  let states = 0;
  const fail = (why: string, path: string[], state: State): never => {
    throw new Error(`${why} at ${path.join(' > ')}\n${JSON.stringify(state)}`);
  };
  for (const mode of ['off', 'http-get', 'http-all'] as NetworkMode[]) {
    for (const ceiling of ['off', 'http-get', 'http-all'] as NetworkMode[]) {
      if (rank(mode) > rank(ceiling)) continue;
      const visit = (state: State, path: string[]): void => {
        states++;
        const currentMode = effectiveMode(state.control);
        if (isStopped(state.control) !== state.halted) fail('stop differs', path, state);
        if (heldByParent(state.control) !== state.held) fail('parent hold differs', path, state);
        if (state.halted && currentMode !== 'off') fail('stopped but open', path, state);
        if (state.started && rank(state.box) > rank(ceiling)) fail('sandbox above the ceiling', path, state);
        if (state.started && rank(currentMode) > rank(state.widest)) fail('wider than asked', path, state);
        if (state.started && state.last !== undefined && resumeMode(state.control) !== state.last) fail('on forgets the last chosen mode', path, state);
        if (state.started && !state.busy && state.queue.length === 0 && state.box !== currentMode) fail('sandbox differs when idle', path, state);
        for (const action of path.length > depth ? [state.started ? 'step' : 'start'] as const : actions) {
          let { control, started, box, busy, queue, widest, last, halted, held, offs } = state;
          if (action === 'start') {
            if (started) continue;
            control = next(control, { type: 'configured', settings: { mode, ceiling } });
            started = true;
            busy = { mode: effectiveMode(control), offs };
          } else if (action === 'step') {
            if (!started) continue;
            if (busy) {
              if (busy.mode !== undefined) box = busy.mode;
              if (busy.lifts !== undefined) {
                control = next(control, { type: 'lifted', stops: busy.lifts });
                if (busy.offs === offs) halted = false;
              }
              busy = undefined;
            } else {
              const [job, ...rest] = queue;
              if (!job) continue;
              queue = rest;
              if (job.kind === 'off') busy = { mode: 'off', offs };
              else if (job.kind === 'tree') busy = { mode: effectiveMode(control), offs };
              else {
                const result = turn(control, job);
                const allowed = job.offs === offs && (job.choice === 'on' || rank(job.choice) <= rank(ceiling));
                if (('mode' in result) !== allowed) fail('turn differs', path, state);
                busy = 'mode' in result ? { mode: result.mode, lifts: job.stops, offs: job.offs } : { offs };
              }
            }
          } else if (action === 'tree') {
            control = next(control, { type: 'moved' });
            widest = mode;
            if (last !== undefined && rank(last) > rank(mode)) last = undefined;
            queue = [...queue, { kind: 'tree' }];
          } else if (action === 'off' || action === 'parent-off') {
            control = next(control, { type: 'off', by: action === 'off' ? 'user' : 'parent' });
            halted = true;
            held ||= action === 'parent-off';
            offs++;
            queue = [...queue, { kind: 'off' }];
          } else if (action === 'parent-on') {
            control = next(control, { type: 'parent-on' });
            held = false;
          } else {
            if (held) continue;
            control = next(control, { type: 'choose', choice: action });
            const asked = action === 'on' ? 'allowlist' : action;
            if (rank(asked) <= rank(ceiling)) {
              if (rank(asked) > rank(widest)) widest = asked;
              if (action !== 'on') last = action;
            }
            queue = [...queue, { kind: 'command', choice: action, stops: control.stops, offs }];
          }
          visit({ control, started, box, busy, queue, widest, last, halted, held, offs }, [...path, action]);
        }
      };
      visit({ control: initialControl, started: false, box: 'off', queue: [], widest: mode, halted: false, held: false, offs: 0 }, [`${mode}/${ceiling}`]);
    }
  }
  const elapsed = Date.now() - startedAt;
  t.diagnostic(`${states} states in ${elapsed} ms`);
  assert(states > 1_000_000, `only ${states} states were visited`);
});
