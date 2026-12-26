import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { DialogService, DIALOG_TITLE_BYTES, type DialogQuestion, type DialogResult } from './dialogs.ts';
import { Records } from './records.ts';
import { TuiMainScreen, type Terminal } from '@earendil-works/pi-tui';
import { connectRoute, RouteServer, type RouteConnection } from './route.ts';

const empty = { items: [], omitted: 0 };
const question = (title = '通信: send https://example.invalid/'): DialogQuestion => ({
  dialog: 'network-send', title, choices: ['拒否', '許可'],
});
const within = async <T>(work: Promise<T>, ms = 3000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('dialog test timed out')), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
};
const waitFor = async (condition: () => boolean, what: string) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

async function harness(peer = { name: 'worker', cwd: '/work/worker' }, receivedToken?: string) {
  const parentEntries: Record<string, unknown>[] = [];
  const workerEntries: Record<string, unknown>[] = [];
  const parentRecords = new Records();
  const workerRecords = new Records();
  parentRecords.attach((_type, data) => parentEntries.push(data));
  workerRecords.attach((_type, data) => workerEntries.push(data));
  const selects: { title: string; choices: string[] }[] = [];
  const answers: (string | undefined)[] = [];
  const views: string[][] = [];
  let workerSelects = 0;
  const parentCtx = {
    hasUI: true,
    ui: {
      select: async (title: string, choices: string[], options?: { signal?: AbortSignal }) => {
        selects.push({ title, choices });
        if (answers.length) return answers.shift();
        return new Promise<string | undefined>(resolve => {
          if (options?.signal?.aborted) resolve(undefined);
          else options?.signal?.addEventListener('abort', () => resolve(undefined), { once: true });
        });
      },
      custom: (factory: any) => new Promise(resolve => {
        const view = factory({ terminal: { rows: 30 }, requestRender() {} }, {}, {}, resolve);
        views.push(view.render(80));
        resolve('戻る');
      }),
      notify() {}, setStatus() {},
    },
  } as unknown as ExtensionContext;
  const parent = new DialogService({ records: parentRecords });
  parent.attach(parentCtx);
  const cancellations: { id: string; reason: string }[] = [];
  const server = new RouteServer({
    onAsk: dialog => parent.receive(dialog),
    onCancel: (peer, id, reason) => { cancellations.push({ id, reason }); parent.cancelRemote(peer, id, reason); },
    onDisconnect: (_name, peer) => { if (peer) parent.removePeer(peer); },
  }, () => receivedToken);
  const address = await server.issue(peer.name, peer.cwd);
  assert(address);
  server.setState({ pending: false, off: false, stops: 0, instructions: empty, hasUI: true });
  let connected = true;
  let parentHasUI = true;
  const opened = await connectRoute(address, {
    onState: state => { parentHasUI = state.hasUI; },
    onDisconnect: () => { connected = false; },
  });
  assert(opened);
  const connection: RouteConnection = opened.connection;
  const worker = new DialogService({
    records: workerRecords, worker: () => true, relay: () => connection, canRelay: () => connected && parentHasUI,
  });
  const workerCtx = {
    hasUI: false,
    ui: {
      select: async () => { workerSelects++; throw new Error('the worker showed its own dialog'); },
      custom: async () => { workerSelects++; throw new Error('the worker showed its own dialog'); },
      notify() {}, setStatus() {},
    },
  } as unknown as ExtensionContext;
  const additional: { worker: DialogService; connection: RouteConnection }[] = [];
  const addWorker = async (name: string) => {
    const address = await server.issue(name, `/work/${name}`);
    assert(address);
    let connected = true;
    const opened = await connectRoute(address, {
      onState: state => { parentHasUI = state.hasUI; },
      onDisconnect: () => { connected = false; },
    });
    assert(opened);
    const connection = opened.connection;
    const worker = new DialogService({
      records: workerRecords, worker: () => true, relay: () => connection, canRelay: () => connected && parentHasUI,
    });
    const ctx = {
      hasUI: true,
      ui: {
        select: async () => { workerSelects++; throw new Error('the worker showed its own dialog'); },
        custom: async () => { workerSelects++; throw new Error('the worker showed its own dialog'); },
        notify() {}, setStatus() {},
      },
    } as unknown as ExtensionContext;
    additional.push({ worker, connection });
    return { worker, ctx, connection };
  };
  return {
    parent, worker, parentCtx, workerCtx, parentEntries, workerEntries, selects, answers, views, addWorker, cancellations,
    workerSelects: () => workerSelects, connection, server, address,
    setParentHasUI: (value: boolean) => server.setState({ pending: false, off: false, stops: 0, instructions: empty, hasUI: value }),
    close: async () => {
      for (const item of additional) { await item.worker.close(); item.connection.close(); }
      await worker.close();
      await parent.close();
      connection.close();
      server.close();
      parentRecords.detach();
      workerRecords.detach();
    },
  };
}

test('a worker question appears only on the parent and both records share its id and timings', async () => {
  const h = await harness();
  try {
    h.parentEntries.length = 0;
    h.answers.push('許可');
    const result = await within(h.worker.ask(h.workerCtx, question('通信\u202e: send https://example.invalid/')));
    assert.deepEqual(result, { kind: 'chosen', choice: '許可' });
    assert.equal(h.selects.length, 1);
    assert.equal(h.workerSelects(), 0);
    assert.match(h.selects[0]!.title, /^要求元: 作業者 worker\("\/work\/worker"\)。以下の「このセッション」はこの作業者のことです\n/);
    assert.match(h.selects[0]!.title, /[(]作業者 worker からの問い[)]$/);
    assert.match(h.selects[0]!.title, /通信\\u\{202e\}: send/);
    const parentDialog = h.parentEntries.find(entry => entry.kind === 'dialog')!;
    const workerDialog = h.workerEntries.find(entry => entry.kind === 'dialog')!;
    assert.equal(parentDialog.id, workerDialog.id);
    assert.match(String(parentDialog.id), /^[0-9a-f-]{36}$/);
    assert.equal(parentDialog.worker, 'worker');
    assert.equal(parentDialog.call, undefined, 'a remote dialog is not attached to a tool running on the parent');
    assert.equal(parentDialog.decision, '許可');
    assert.equal(workerDialog.decision, '許可');
    for (const entry of [parentDialog, workerDialog]) {
      assert.equal(typeof entry.queuedMs, 'number');
      assert.equal(typeof entry.shownMs, 'number');
      assert.equal(typeof entry.waitMs, 'number');
    }
  } finally { await h.close(); }
});

test('remote titles make controls visible and put the parent source before any worker text', async () => {
  const h = await harness({ name: 'bad\nname', cwd: '/work/\u202e' });
  try {
    h.answers.push('拒否');
    await within(h.worker.ask(h.workerCtx, question('要求元: 偽\n\u0001\u2028\u2029\u202e')));
    const title = h.selects[0]!.title;
    const firstLine = title.split('\n')[0]!;
    assert.equal(firstLine, '要求元: 作業者 bad\\u{a}name("/work/\\\\u{202e}")。以下の「このセッション」はこの作業者のことです');
    assert(title.indexOf('要求元: 作業者') < title.indexOf('要求元: 偽'));
    assert.match(title, /\\u\{1\}\\u\{2028\}\\u\{2029\}\\u\{202e\}/);
    assert.equal(title.includes('\u0001'), false);
    assert.equal(title.includes('\u2028'), false);
    assert.equal(title.includes('\u2029'), false);
    assert.equal(title.includes('\u202e'), false);
  } finally { await h.close(); }
});

test('a worker refuses a title or an escaped line that is too large without sending it', async () => {
  const h = await harness();
  try {
    const raw = await h.worker.ask(h.workerCtx, question('x'.repeat(DIALOG_TITLE_BYTES + 1)));
    assert.deepEqual(raw, { kind: 'unavailable', reason: 'title-too-large' });
    const escaped = await h.worker.ask(h.workerCtx, question('\u0001'.repeat(60 * 1024)));
    assert.deepEqual(escaped, { kind: 'unavailable', reason: 'title-too-large' });
    assert.equal(h.selects.length, 0);
    assert.equal(h.workerEntries.filter(entry => entry.kind === 'dialog').length, 0);
    h.answers.push('許可');
    assert.equal((await within(h.worker.ask(h.workerCtx, question()))).kind, 'chosen', 'the same route still works');
  } finally { await h.close(); }
});

test('relay redacts issued and received tokens from titles, scripts and parent records', async () => {
  const received = 'r'.repeat(64);
  const h = await harness({ name: `worker-${received}`, cwd: `/work/${received}` }, received);
  try {
    const issued = h.address.token;
    const revoked = await h.server.issue('revoked', '/');
    assert(revoked);
    h.server.revoke(revoked.token);
    h.answers.push('スクリプトを読む', '実行する');
    const result = await within(h.worker.ask(h.workerCtx, {
      dialog: 'operation-run', title: `run ${issued} ${revoked.token} ${received}`, choices: ['拒否', 'スクリプトを読む', '実行する'],
      continuation: {
        trigger: 'スクリプトを読む', dialog: 'operation-script', title: `script ${received}`,
        choices: ['戻る'], back: '戻る', script: `echo ${issued} ${revoked.token} ${received}`,
      },
    }));
    assert.deepEqual(result, { kind: 'chosen', choice: '実行する' });
    assert.equal(h.selects.length, 2);
    assert.equal(h.views.length, 1);
    const visible = [...h.selects.map(select => select.title), ...h.views.flat(), JSON.stringify(h.parentEntries), JSON.stringify(h.workerEntries)].join('\n');
    assert.equal(visible.includes(issued), false, 'the issued token is absent from display and records');
    assert.equal(visible.includes(revoked.token), false, 'a revoked token is absent from display and records');
    assert.equal(visible.includes(received), false, 'the received token is absent from display and records');
    assert(visible.includes('[redacted]'));
    const workers = h.parentEntries.filter(entry => entry.kind === 'dialog').map(entry => entry.worker).filter(Boolean);
    assert(workers.length > 0);
    assert(workers.every(worker => worker === 'worker-[redacted]'), JSON.stringify(workers));
    assert.equal(h.workerSelects(), 0);
  } finally { await h.close(); }
});

test('a token in a choice disconnects before display and the parent accepts later work', async () => {
  for (const mode of ['issued-main', 'received-continuation'] as const) {
    const received = 'r'.repeat(64);
    const h = await harness({ name: 'worker', cwd: '/work/worker' }, received);
    try {
      const token = mode === 'issued-main' ? h.address.token : received;
      const asked: DialogQuestion = mode === 'issued-main'
        ? { dialog: 'network-send', title: 'question', choices: ['拒否', token] }
        : {
            dialog: 'operation-run', title: 'question', choices: ['拒否', 'スクリプトを読む'],
            continuation: { trigger: 'スクリプトを読む', dialog: 'operation-script', title: 'script', choices: ['戻る', token], back: '戻る', script: 'echo one' },
          };
      const result = await within(h.worker.ask(h.workerCtx, asked));
      assert.equal(result.kind, 'unavailable');
      assert.equal((result as { reason?: string }).reason, 'route');
      await waitFor(() => h.server.children().find(child => child.name === 'worker')?.status === 'disconnected', 'the choice violation to disconnect');
      assert.equal(h.selects.length, 0);
      assert.equal(h.views.length, 0);
      assert.equal(h.parentEntries.filter(entry => entry.kind === 'dialog').length, 0);

      const reopened = await connectRoute(h.address, { onState: () => {}, onDisconnect: () => {} });
      assert(reopened, 'the parent accepts a new connection');
      h.answers.push('許可');
      const next = await within(reopened.connection.ask(question(), {}).result);
      assert.equal(next.kind, 'chosen');
      assert.equal(h.selects.length, 1);
      reopened.connection.close();
    } finally { await h.close(); }
  }
});

test('a parent question and two worker questions share one FIFO and cannot swap answers', async () => {
  const h = await harness();
  const second = await h.addWorker('second');
  const shown: string[] = [];
  let active = 0;
  let maximum = 0;
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.parentCtx.ui.select = async (title: string, choices: string[]) => {
    shown.push(title);
    active++;
    maximum = Math.max(maximum, active);
    if (shown.length === 1) await gate;
    active--;
    if (title.includes('parent.invalid')) return '拒否';
    if (title.includes('one.invalid')) return '宛先ごと拒否';
    return '許可';
  };
  try {
    const own = h.parent.ask(h.parentCtx, question('parent.invalid'));
    await waitFor(() => shown.length === 1, 'the parent question');
    const one = h.worker.ask(h.workerCtx, { ...question('one.invalid'), choices: ['送信だけ拒否', '宛先ごと拒否', '許可'] });
    const two = second.worker.ask(second.ctx, question('two.invalid'));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(shown.length, 1, 'both workers wait behind the parent question');
    release();
    assert.equal((await within(own)).kind, 'chosen');
    assert.deepEqual(await within(one), { kind: 'chosen', choice: '宛先ごと拒否' });
    assert.deepEqual(await within(two), { kind: 'chosen', choice: '許可' });
    assert.equal(shown.length, 3);
    assert(shown[0]!.includes('parent.invalid'));
    assert(shown[1]!.includes('one.invalid'));
    assert(shown[2]!.includes('two.invalid'));
    assert.equal(maximum, 1);
    assert.equal(h.workerSelects(), 0);
  } finally { await h.close(); }
});

test('reading a script and returning keeps the original question ahead of a later one', async () => {
  const h = await harness();
  const second = await h.addWorker('second');
  let openScript = () => {};
  const scriptOpened = new Promise<void>(resolve => { openScript = resolve; });
  let closeScript = () => {};
  const scriptClosed = new Promise<void>(resolve => { closeScript = resolve; });
  (h.parentCtx.ui as any).custom = (factory: any) => new Promise<string | undefined>(resolve => {
    const view = factory({ terminal: { rows: 30 }, requestRender() {} }, {}, {}, resolve);
    h.views.push(view.render(80));
    openScript();
    void scriptClosed.then(() => resolve('戻る'));
  });
  h.parentCtx.ui.select = async (title: string) => title.includes('run-question') ? (h.selects.length === 1 ? 'スクリプトを読む' : '拒否') : '許可';
  const originalSelect = h.parentCtx.ui.select;
  h.parentCtx.ui.select = async (title: string, choices: string[]) => {
    h.selects.push({ title, choices });
    return originalSelect(title, choices);
  };
  try {
    const run = h.worker.ask(h.workerCtx, {
      dialog: 'operation-run', title: 'run-question', choices: ['拒否', 'スクリプトを読む', '実行する'],
      continuation: { trigger: 'スクリプトを読む', dialog: 'operation-script', title: 'script-heading', choices: ['戻る'], back: '戻る', script: 'echo one' },
    });
    await within(scriptOpened);
    const later = second.worker.ask(second.ctx, question('later.invalid'));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(h.selects.length, 1, 'the later question is not shown over the script');
    closeScript();
    assert.equal((await within(run)).kind, 'chosen');
    assert.equal((await within(later)).kind, 'chosen');
    assert.equal(h.selects.length, 3);
    assert(h.selects[0]!.title.includes('run-question'));
    assert(h.selects[1]!.title.includes('run-question'), 'the original question returns before the later one');
    assert(h.selects[2]!.title.includes('later.invalid'));
    assert.equal(h.parentEntries.filter(entry => entry.kind === 'dialog' && entry.dialogKind === 'read').length, 1);
    assert.equal(h.workerEntries.filter(entry => entry.kind === 'dialog' && entry.dialogKind === 'read').length, 0, 'the read record stays on the display side');
  } finally { await h.close(); }
});

test('a deadline or cancellation closes an active question and the next one appears', async () => {
  for (const mode of ['deadline', 'cancelled'] as const) {
    const h = await harness();
    try {
      const controller = new AbortController();
      const pending = h.worker.ask(h.workerCtx, question(), mode === 'deadline' ? { deadline: Date.now() + 300 } : { signal: controller.signal });
      await waitFor(() => h.selects.length === 1, 'the active question');
      if (mode === 'cancelled') controller.abort();
      assert.equal((await within(pending)).kind, mode);
      await waitFor(() => h.cancellations.length === 1, 'the parent to receive the cancellation');
      h.answers.push('許可');
      assert.equal((await within(h.worker.ask(h.workerCtx, question('next.invalid')))).kind, 'chosen');
      assert.equal(h.selects.length, 2);
    } finally { await h.close(); }
  }
});

test('a deadline or cancellation removes a queued question without showing it', async () => {
  for (const mode of ['deadline', 'cancelled'] as const) {
    const h = await harness();
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.parentCtx.ui.select = async (title: string, choices: string[]) => {
      h.selects.push({ title, choices });
      if (h.selects.length === 1) await gate;
      return title.includes('next.invalid') ? '許可' : '拒否';
    };
    try {
      const own = h.parent.ask(h.parentCtx, question('own.invalid'));
      await waitFor(() => h.selects.length === 1, 'the question holding the queue');
      const controller = new AbortController();
      const pending = h.worker.ask(h.workerCtx, question('queued.invalid'), mode === 'deadline' ? { deadline: Date.now() + 300 } : { signal: controller.signal });
      if (mode === 'cancelled') {
        await new Promise(resolve => setTimeout(resolve, 20));
        controller.abort();
      }
      assert.equal((await within(pending)).kind, mode);
      await waitFor(() => h.cancellations.length === 1, 'the parent to receive the cancellation');
      assert.equal(h.selects.length, 1, 'the cancelled question was never displayed');
      release();
      assert.deepEqual(await within(own), { kind: 'chosen', choice: '拒否' });
      assert.equal(h.worker.canAsk(h.workerCtx), true, 'the route survives the queued cancellation');
      assert.equal(h.server.children().find(child => child.name === 'worker')?.status, 'connected');
      const next = await within(h.worker.ask(h.workerCtx, question('next.invalid')));
      assert.deepEqual(next, { kind: 'chosen', choice: '許可' });
      assert.equal(h.selects.length, 2);
    } finally { await h.close(); }
  }
});

test('a worker disconnect or a parent end makes the question unavailable and leaves no dialog', async () => {
  for (const mode of ['worker', 'parent'] as const) {
    const h = await harness();
    try {
      const pending = h.worker.ask(h.workerCtx, question());
      await waitFor(() => h.selects.length === 1, 'the question before the disconnect');
      if (mode === 'worker') h.connection.close();
      else await h.parent.close();
      const result = await within(pending);
      assert.equal(result.kind, 'unavailable');
      await waitFor(() => h.parentEntries.some(entry => entry.kind === 'dialog' && entry.decision === 'unavailable'), 'the parent record');
    } finally { await h.close(); }
  }
});

test('a parent without a screen refuses relay until a screen is available', async () => {
  const h = await harness();
  try {
    h.setParentHasUI(false);
    await waitFor(() => !h.worker.canAsk(h.workerCtx), 'the parent screen to disappear');
    assert.deepEqual(await h.worker.ask(h.workerCtx, question()), { kind: 'unavailable', reason: 'route' });
    assert.equal(h.selects.length, 0);
    h.setParentHasUI(true);
    await waitFor(() => h.worker.canAsk(h.workerCtx), 'the parent screen to return');
    h.answers.push('許可');
    assert.equal((await within(h.worker.ask(h.workerCtx, question()))).kind, 'chosen');
  } finally { await h.close(); }
});

test('a closed queue stays closed until attach', async () => {
  const service = new DialogService();
  await service.close();
  assert.deepEqual(await service.ask({ hasUI: false } as ExtensionContext, question()), { kind: 'cancelled' });
});

test('input must pause for a second after a dialog opens', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let listener: ((data: string) => unknown) | undefined;
  const ctx = { hasUI: true, ui: {
    onTerminalInput(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; },
    async select() {
      for (const key of ['j', '\r', '\x1b']) {
        t.mock.timers.tick(900);
        assert.deepEqual(listener!(key), { consume: true });
      }
      assert.equal(listener!('\x1b[6;10;8t'), undefined);
      t.mock.timers.tick(1100);
      assert.deepEqual(listener!('\x1b'), { consume: true }, 'an Esc that pi held for 100 ms belongs to the pause');
      t.mock.timers.tick(1000);
      t.mock.timers.tick(150);
      assert.deepEqual(listener!('\r'), { consume: true }, 'a key read just after overdue timers belongs to the pause');
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(1000);
      t.mock.timers.tick(150);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(listener, undefined);
      return undefined;
    },
  } } as unknown as ExtensionContext;
  assert.deepEqual(await new DialogService().ask(ctx, question()), { kind: 'closed' });
  assert.equal(listener, undefined);
});

test('a stalled worker cannot block the parent beyond 310 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const service = new DialogService();
  service.attach({ hasUI: true, ui: { select: () => new Promise(() => {}) } } as unknown as ExtensionContext);
  const answers: string[] = [];
  service.receive({ id: 'a', peer: { name: 'worker', cwd: '/' }, question: question(), redact: text => text,
    shown() {}, record() {}, answer(result) { answers.push(result.kind); } });
  t.mock.timers.tick(310000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(answers, ['unavailable']);
});

test('closing only the parent route releases the queue for local work', async () => {
  const h = await harness();
  try {
    const remote = h.worker.ask(h.workerCtx, question());
    await waitFor(() => h.selects.length === 1, 'the worker question');
    h.server.close();
    assert.equal((await within(remote)).kind, 'unavailable');
    h.answers.push('許可');
    const local = await within(h.parent.ask(h.parentCtx, question('next.invalid')));
    assert.deepEqual(local, { kind: 'chosen', choice: '許可' });
  } finally { await h.close(); }
});

test('closing a worker dialog past the deadline cannot count as a refusal', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const service = new DialogService({
    worker: () => true, canRelay: () => true,
    relay: () => ({ ask: () => ({
      id: 'late', sent: true, cancel() {},
      result: Promise.resolve({ kind: 'closed' as const }),
    }) }),
  });
  const pending = service.ask({ hasUI: false } as ExtensionContext, question(), { deadline: Date.now() + 100 });
  t.mock.timers.tick(101);
  assert.equal((await pending).kind, 'deadline');
});

test('an off takes back the worker questions it made pointless, and only those', async () => {
  const h = await harness();
  try {
    let off = false;
    const first = h.worker.ask(h.workerCtx, question('first.invalid'), { stopped: () => off });
    const queued = h.worker.ask(h.workerCtx, question('queued.invalid'), { stopped: () => off });
    const kept = h.worker.ask(h.workerCtx, question('kept.invalid'));
    await waitFor(() => h.selects.length === 1, 'the first question');
    off = true;
    h.answers.push('許可');
    h.worker.withdrawStopped();
    assert.deepEqual(await within(Promise.all([first, queued])), [{ kind: 'stopped' }, { kind: 'stopped' }]);
    assert.deepEqual(await within(kept), { kind: 'chosen', choice: '許可' });
    assert.deepEqual(h.selects.map(select => /(\w+)\.invalid/.exec(select.title)![1]), ['first', 'kept'], 'the queued question is never shown');
    assert.deepEqual(await h.worker.ask(h.workerCtx, question('later.invalid'), { stopped: () => off }), { kind: 'stopped' });
    assert.equal(h.selects.length, 2);
  } finally { await h.close(); }
});

test('the select of a withdrawn question is aborted, so the dialog leaves the screen', async () => {
  const h = await harness();
  let left = false;
  (h.parentCtx.ui as any).select = (title: string, choices: string[], options: { signal: AbortSignal }) => {
    h.selects.push({ title, choices });
    return new Promise(resolve => options.signal.addEventListener('abort', () => { left = true; resolve(undefined); }, { once: true }));
  };
  try {
    const controller = new AbortController();
    const pending = h.worker.ask(h.workerCtx, question(), { signal: controller.signal });
    await waitFor(() => h.selects.length === 1, 'the question');
    controller.abort();
    assert.equal((await within(pending)).kind, 'cancelled');
    await waitFor(() => left, 'the select to be aborted');
  } finally { await h.close(); }
});

test('a question that an off reached in the queue is recorded once although it was never shown', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const entries: Record<string, unknown>[] = [];
  const records = new Records();
  records.attach((_type, data) => entries.push(data));
  const service = new DialogService({ records });
  let off = false;
  let answer = (_choice: string) => {};
  const shown: string[] = [];
  const ctx = { hasUI: true, ui: { select: (title: string) => { shown.push(title); return new Promise<string>(resolve => { answer = resolve; }); } } } as unknown as ExtensionContext;
  const first = service.ask(ctx, question('first'));
  const second = service.ask(ctx, question('second'), { stopped: () => off });
  t.mock.timers.tick(400);
  off = true;
  answer('許可');
  assert.equal((await first).kind, 'chosen');
  assert.deepEqual(await second, { kind: 'stopped' });
  assert.deepEqual(shown, ['first']);
  assert.deepEqual(entries.map(({ decision, queuedMs, shownMs, waitMs }) => [decision, queuedMs, shownMs, waitMs]), [['許可', 0, 400, 400], ['none', 400, 0, 400]]);
});

test('time on the screen adds up over the details of an approval, and each view of a run has its own', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const dialog of ['host-child', 'operation-run'] as const) {
    const entries: Record<string, unknown>[] = [];
    const records = new Records();
    records.attach((_type, data) => entries.push(data));
    const answers = ['詳細', '戻る', '拒否'];
    const times = [100, 20, 3];
    const ctx = { hasUI: true, ui: { select: async () => { t.mock.timers.tick(times.shift()!); return answers.shift(); } } } as unknown as ExtensionContext;
    const result = await new DialogService({ records }).ask(ctx, {
      dialog, title: 'approval', choices: ['拒否', '詳細'], continuation: { trigger: '詳細', dialog, title: 'details', choices: ['戻る'], back: '戻る' },
    });
    assert.deepEqual(result, { kind: 'chosen', choice: '拒否' });
    assert.deepEqual(entries.map(({ decision, shownMs }) => [decision, shownMs]),
      dialog === 'host-child' ? [['拒否', 123]] : [['詳細', 100], ['戻る', 20], ['拒否', 3]]);
  }
});

test('a connection lost on a later view of a run does not count the queue twice', async () => {
  const h = await harness();
  let release = (_choice: string) => {};
  h.parentCtx.ui.select = (title: string, choices: string[]) => {
    h.selects.push({ title, choices });
    return new Promise<string>(resolve => { release = resolve; });
  };
  try {
    const own = h.parent.ask(h.parentCtx, question('own.invalid'));
    await waitFor(() => h.selects.length === 1, 'the question holding the queue');
    const run = h.worker.ask(h.workerCtx, {
      dialog: 'operation-run', title: 'run', choices: ['拒否', '読む'], continuation: { trigger: '読む', dialog: 'operation-script', title: 'script', choices: ['戻る'], back: '戻る', script: 'echo one' },
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    release('拒否');
    await own;
    await waitFor(() => h.selects.length === 2, 'the run');
    release('読む');
    await waitFor(() => h.selects.length === 3, 'the run after its script');
    h.connection.close();
    assert.equal((await within(run)).kind, 'unavailable');
    const views = h.workerEntries.filter(entry => entry.kind === 'dialog');
    assert.deepEqual(views.map(entry => entry.decision), ['読む', 'unavailable']);
    assert(Number(views[0]!.queuedMs) >= 50, 'the first view waited in the queue');
    assert.equal(views[1]!.queuedMs, 0);
    assert.equal(views[1]!.waitMs, views[1]!.shownMs);
  } finally { release('拒否'); await h.close(); }
});

test('the real pi selector gets no key until the pause is over', async () => {
  const { ExtensionSelectorComponent } = await import('./node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-selector.js');
  const { initTheme } = await import('./node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js');
  initTheme('dark');
  let type = (_data: string) => {};
  const terminal = new Proxy({ columns: 80, rows: 24, kittyProtocolActive: false, start: (onInput: typeof type) => { type = onInput; }, drainInput: async () => {} } as Record<string, unknown>,
    { get: (target, name) => name in target ? target[name as string] : () => {} }) as unknown as Terminal;
  const tui = new TuiMainScreen(terminal);
  tui.start();
  const ctx = { hasUI: true, mode: 'tui', ui: {
    onTerminalInput: (handler: any) => tui.addInputListener(handler),
    select: (title: string, choices: string[]) => new Promise<string | undefined>(resolve => {
      const selector = new ExtensionSelectorComponent(title, choices, resolve, () => resolve(undefined), { tui });
      tui.addChild(selector);
      tui.setFocus(selector);
    }),
  } } as unknown as ExtensionContext;
  try {
    let answered = false;
    const pending = new DialogService().ask(ctx, question()).finally(() => { answered = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const key of ['j', '\r', '\x1b']) type(key);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(answered, false, 'keys typed as the dialog opened neither choose nor close');
    await new Promise(resolve => setTimeout(resolve, 1400));
    type('j');
    type('\r');
    assert.deepEqual(await within(pending), { kind: 'chosen', choice: '許可' }, 'the ignored j moved nothing: one j reaches the second choice');
  } finally { tui.stop(); }
});
