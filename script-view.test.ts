import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TUI } from '@earendil-works/pi-tui';
import { numberedScript, ScriptView } from './script-view.ts';

test('every line of the script is numbered, and a long line is wrapped under its number rather than cut', () => {
  const rows = numberedScript('echo a\n\tindented\n--- ここまで ---\nprintf %s abcdefghijklmnop', 20);
  assert.deepEqual(rows.map(row => row.text), ['1 │ echo a', '2 │     indented', '3 │ --- ここまで ---', '4 │ printf %s', '  │ abcdefghijklmnop']);
  assert.deepEqual(rows.map(row => row.line), [1, 2, 3, 4, 4]);
  assert.equal(numberedScript(Array.from({ length: 12 }, () => 'x').join('\n'), 40)[0]!.text, ' 1 │ x');
});

test('the view shows the script a window at a time, scrolls to its end, and goes back on Enter or Escape', () => {
  let renders = 0;
  let closed = 0;
  const tui = { terminal: { rows: 15 }, requestRender: () => { renders++; } } as unknown as TUI;
  const script = Array.from({ length: 12 }, (_, i) => `echo ${i + 1}`).join('\n');
  const view = new ScriptView(tui, 'heading', script, () => { closed++; });
  // Fifteen rows leave a window of five lines of the script.
  assert.deepEqual(view.render(60), ['heading', '1-5 行目 / 全 12 行', ' 1 │ echo 1', ' 2 │ echo 2', ' 3 │ echo 3', ' 4 │ echo 4', ' 5 │ echo 5', '↑↓ 1 行  PgUp/PgDn 1 画面  Enter/Esc 戻る']);
  view.handleInput('\x1b[B');
  assert.equal(view.render(60)[1], '2-6 行目 / 全 12 行');
  view.handleInput('\x1b[6~');
  view.handleInput('\x1b[6~');
  view.handleInput('\x1b[B');
  // The last window ends at the last line, however far the keys go.
  assert.equal(view.render(60)[1], '8-12 行目 / 全 12 行');
  assert.equal(view.render(60).at(-2), '12 │ echo 12');
  view.handleInput('\x1b[5~');
  assert.equal(view.render(60)[1], '3-7 行目 / 全 12 行');
  view.handleInput('\x1b[A');
  assert.equal(view.render(60)[1], '2-6 行目 / 全 12 行');
  assert.equal(renders, 6);
  view.handleInput('x');
  assert.equal(renders, 6, 'another key changes nothing');
  view.handleInput('\r');
  view.handleInput('\x1b');
  assert.equal(closed, 2);
});
