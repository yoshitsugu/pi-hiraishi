import { getKeybindings, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from '@earendil-works/pi-tui';

// The rows the dialog itself and pi's input dock around it take: one heading row, the hint and the footer. What is left is the
// window onto the script, so the whole dialog fits on the screen in fullscreen mode, where nothing taller can scroll.
const RESERVED_ROWS = 10;
const MIN_WINDOW = 3;
const TAB = '    ';

/**
 * Every line of the script with its number, wrapped rather than cut, so nothing past the right edge can stay unseen and
 * no line of the script can pass for the dialog's own text: only the dialog's rows lack the "│" gutter.
 */
export function numberedScript(script: string, width: number): { text: string; line: number }[] {
  const lines = script.split('\n');
  const digits = String(lines.length).length;
  const room = Math.max(1, width - digits - 3);
  return lines.flatMap((line, index) => {
    const pieces = byWidth(line.replaceAll('\t', TAB), room);
    return pieces.map((piece, part) => ({ text: `${part ? ' '.repeat(digits) : String(index + 1).padStart(digits)} │ ${piece}`, line: index + 1 }));
  });
}

const graphemes = new Intl.Segmenter();

// Prose wrapping drops the spaces at a break, so the view would show a script other than the one stored. A script holds
// no escape sequences (control characters are refused), so every character is cut by its width alone.
function byWidth(line: string, room: number): string[] {
  const pieces = [''];
  let used = 0;
  for (const { segment } of graphemes.segment(line)) {
    const size = visibleWidth(segment);
    // A character wider than the room still takes a row of its own rather than none.
    if (used && used + size > room) { pieces.push(''); used = 0; }
    pieces[pieces.length - 1] += segment;
    used += size;
  }
  return pieces;
}

/** The script of a definition, read a window at a time. Enter or Escape goes back to the dialog that opened it. */
export class ScriptView implements Component {
  private top = 0;
  private window = MIN_WINDOW;
  private rows: { text: string; line: number }[] = [];
  private width = -1;

  private readonly tui: TUI;
  private readonly heading: string;
  private readonly script: string;
  private readonly close: () => void;

  constructor(tui: TUI, heading: string, script: string, close: () => void) {
    this.tui = tui; this.heading = heading; this.script = script; this.close = close;
  }

  render(width: number): string[] {
    if (width !== this.width) { this.width = width; this.rows = numberedScript(this.script, width); }
    const room = Math.max(3, this.tui.terminal.rows - RESERVED_ROWS - MIN_WINDOW + 1);
    const wrapped = wrapTextWithAnsi(this.heading, width);
    // A heading that would push the script off the screen gives up its middle: its ends say whose script this is.
    const heading = wrapped.length > room ? [...wrapped.slice(0, room - 2), '…', wrapped.at(-1)!] : wrapped;
    this.window = Math.max(MIN_WINDOW, this.tui.terminal.rows - RESERVED_ROWS - (heading.length - 1));
    this.top = Math.min(this.top, Math.max(0, this.rows.length - this.window));
    const shown = this.rows.slice(this.top, this.top + this.window);
    const position = `${shown[0]!.line}-${shown.at(-1)!.line} 行目 / 全 ${this.rows.at(-1)!.line} 行`;
    const hint = '↑↓ 1 行  PgUp/PgDn 1 画面  Enter/Esc 戻る';
    return [...heading, position, ...shown.map(row => row.text), hint].map(row => visibleWidth(row) > width ? wrapTextWithAnsi(row, width) : [row]).flat();
  }

  handleInput(data: string): void {
    const keys = getKeybindings();
    const last = Math.max(0, this.rows.length - this.window);
    if (keys.matches(data, 'tui.select.up')) this.top = Math.max(0, this.top - 1);
    else if (keys.matches(data, 'tui.select.down')) this.top = Math.min(last, this.top + 1);
    else if (keys.matches(data, 'tui.select.pageUp')) this.top = Math.max(0, this.top - this.window);
    else if (keys.matches(data, 'tui.select.pageDown')) this.top = Math.min(last, this.top + this.window);
    else if (keys.matches(data, 'tui.select.confirm') || keys.matches(data, 'tui.select.cancel')) { this.close(); return; }
    else return;
    this.tui.requestRender();
  }

  invalidate(): void { this.width = -1; }
}
