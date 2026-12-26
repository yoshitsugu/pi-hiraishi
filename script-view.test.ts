import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TUI } from '@earendil-works/pi-tui';
import { numberedScript, ScriptView } from './script-view.ts';

test('every line of the script is numbered, and a long line is wrapped under its number rather than cut', () => {
  const rows = numberedScript('echo a\n\tindented\n--- ここまで ---\nprintf %s abcdefghijklmnop', 20);
  assert.deepEqual(rows.map(row => row.text), ['1 │ echo a', '2 │     indented', '3 │ --- ここまで ---', '4 │ printf %s abcdef', '  │ ghijklmnop']);
  assert.deepEqual(rows.map(row => row.line), [1, 2, 3, 4, 4]);
  assert.equal(numberedScript(Array.from({ length: 12 }, () => 'x').join('\n'), 40)[0]!.text, ' 1 │ x');
});

// The view shows the script that is stored: a break keeps every space, so the rows put back together give the line.
test('a wrapped line keeps every character, its spaces included, and a wide character is not split', () => {
  const pieces = (line: string, width: number) => numberedScript(line, width).map(row => row.text.slice(4));
  const spaced = `a${' '.repeat(12)}b`;
  assert.deepEqual(pieces(spaced, 14), ['a         ', '   b']);
  assert.equal(pieces(spaced, 14).join(''), spaced);
  assert.deepEqual(pieces('ab   ', 7), ['ab ', '  ']);
  assert.deepEqual(pieces('abこc', 7), ['ab', 'こc']);
  assert.deepEqual(numberedScript('a\n\nb', 20).map(row => row.text), ['1 │ a', '2 │ ', '3 │ b']);
});

test('a heading with newlines takes one row per line, and the extra rows come out of the script window', () => {
  const tui = { terminal: { rows: 18 }, requestRender: () => {} } as unknown as TUI;
  const script = Array.from({ length: 12 }, (_, i) => `echo ${i + 1}`).join('\n');
  const view = new ScriptView(tui, 'alpha\nbeta\ngamma', script, () => {});
  const rows = view.render(60);
  assert.deepEqual(rows.slice(0, 3), ['alpha', 'beta', 'gamma']);
  // Eighteen rows minus the reserve of ten and the two extra heading rows leaves six rows of script.
  assert.equal(rows[3], '1-6 行目 / 全 12 行');
  assert.equal(rows.length, 11);
  assert.ok(rows.every(row => !row.includes('\n')));
  view.handleInput('\x1b[6~');
  assert.equal(view.render(60)[3], '7-12 行目 / 全 12 行');
});

test('a heading line that wraps takes its wrapped rows out of the script window too', () => {
  const tui = { terminal: { rows: 18 }, requestRender: () => {} } as unknown as TUI;
  const script = Array.from({ length: 12 }, (_, i) => `echo ${i + 1}`).join('\n');
  const view = new ScriptView(tui, 'a'.repeat(45), script, () => {});
  const rows = view.render(20);
  assert.deepEqual(rows.slice(0, 3), ['a'.repeat(20), 'a'.repeat(20), 'a'.repeat(5)]);
  assert.equal(rows[3], '1-6 行目 / 全 12 行');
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

test('a heading too long for the screen keeps its first rows and its last, and the script stays visible', () => {
  const tui = { terminal: { rows: 18 }, requestRender: () => {} } as unknown as TUI;
  const heading = ['from worker', ...Array.from({ length: 30 }, (_, i) => `path ${i}`), 'asked by worker'].join('\n');
  const rows = new ScriptView(tui, heading, 'echo one\necho two', () => {}).render(60);
  assert.deepEqual(rows, ['from worker', 'path 0', 'path 1', 'path 2', '…', 'asked by worker', '1-2 行目 / 全 2 行', '1 │ echo one', '2 │ echo two', '↑↓ 1 行  PgUp/PgDn 1 画面  Enter/Esc 戻る']);
});
