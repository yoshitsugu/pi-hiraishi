export const INSTRUCTION_ENTRY = 'hiraishi-instruction';
/** One instruction keeps its first bytes (UTF-8): a pasted log must not push every earlier instruction out of the budget. */
export const INSTRUCTION_BYTES = 4096;
/** What a session passes on, counted as UTF-8 bytes of the JSON, newest first. */
export const INSTRUCTIONS_BUDGET = 16 * 1024;

export type Instruction = { text: string; at: string; truncated?: true };
/** The instructions a session passes on: the newest that fit, and how many older ones were left out. */
export type InstructionSet = { items: Instruction[]; omitted: number };
/** What the session log holds: an instruction and the user message it was typed as. */
export type InstructionRecord = Instruction & { message: string };

type Entry = { type: string; id?: string; customType?: string; data?: unknown; message?: { role?: string; content?: unknown } };
type Pending = { record?: string; since: number; matches: (message: string) => boolean; exact: boolean };

const FILE_BLOCK = '<file name="';
const FILE_END = '</file>\n';

const messageText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => String(part.text)).join('') : '';

/** The first `limit` bytes of the text in UTF-8, cut between characters. */
function clip(text: string, limit: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= limit) return { text, truncated: false };
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > limit) break;
    used += size;
    end += character.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

/** One instruction in the shape every session writes, reads and passes on, so what a parent sends a child accepts. */
function normalized(text: string, at: string, truncated = false): Instruction {
  const cut = clip(text, INSTRUCTION_BYTES);
  return cut.truncated || truncated ? { text: cut.text, at, truncated: true } : { text: cut.text, at };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** The newest instructions whose JSON fits the budget, keeping their order. */
export function newest(items: readonly Instruction[], budget = INSTRUCTIONS_BUDGET, omittedBefore = 0): InstructionSet {
  const kept: Instruction[] = [];
  let used = bytes({ items: [], omitted: Number.MAX_SAFE_INTEGER });
  for (let index = items.length - 1; index >= 0; index--) {
    const size = bytes(items[index]) + 1;
    if (used + size > budget) break;
    used += size;
    kept.unshift(items[index]!);
  }
  return { items: kept, omitted: omittedBefore + items.length - kept.length };
}

/**
 * The instructions of the user messages on the branch the session is on now, in their order. An instruction counts while
 * its message is on the branch, wherever the record itself sits: `/tree` back to before a message takes its instruction
 * away, and keeps the earlier ones even when they were written after a later message.
 */
export function onBranch(branch: readonly Entry[], entries: readonly Entry[]): Instruction[] {
  const byMessage = new Map<string, Instruction>();
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== INSTRUCTION_ENTRY) continue;
    const data = entry.data as Record<string, unknown> | null;
    if (data && typeof data === 'object' && typeof data.text === 'string' && typeof data.at === 'string' && typeof data.message === 'string' && !byMessage.has(data.message))
      byMessage.set(data.message, normalized(data.text, data.at, data.truncated === true));
  }
  return branch.flatMap(entry => entry.type === 'message' && entry.id !== undefined && byMessage.has(entry.id) ? [byMessage.get(entry.id)!] : []);
}

/**
 * pi sends `@file` arguments as file blocks in front of the first message argument, and puts that text back in the
 * editor when the user returns to the message with `/tree` or `/fork`. The blocks are never what the person typed: only
 * the text after the last one is, and an input that is file blocks alone is not an instruction.
 */
function typedPart(text: string): string {
  if (!text.startsWith(FILE_BLOCK)) return text;
  const end = text.lastIndexOf(FILE_END);
  return end < 0 ? '' : text.slice(end + FILE_END.length);
}

/**
 * Collects what a person typed in this session and writes it to the session log once pi has saved the user message it
 * became, naming that message.
 *
 * pi gives no link from an input to the message it becomes, so the two are paired by text among the messages saved after
 * the input arrived. Every input is followed, whoever sent it, so a message an extension or RPC sent is taken by its own
 * input and never by a person's. A template or skill reaches the log expanded, so it pairs with a message left once the
 * others have theirs. Only a person's inputs are written.
 */
export class InstructionCapture {
  private pending: Pending[] = [];
  private readonly claimed = new Set<string>();

  get waiting(): boolean { return this.pending.length > 0; }

  /** The branch moved: inputs not yet paired belong to where the session was. */
  forget(): void { this.pending = []; }

  /** One `input` event. Outside the interactive UI of a top-level session nothing is recorded or followed. */
  input(event: { text: string; source: string; images?: readonly unknown[] }, mode: string, delegated: boolean, branchLength: number): void {
    if (delegated || mode !== 'tui') return;
    const person = event.source === 'interactive';
    const typed = person ? typedPart(event.text) : event.text;
    const fromFile = typed !== event.text;
    // pi adds notes after the text when it resizes an attached image.
    const withImages = !!event.images?.length;
    const matches = fromFile ? (text: string) => text.includes(typed)
      : typed.startsWith('/') ? () => true
      : (text: string) => text === typed || withImages && text.startsWith(`${typed}\n\n`);
    const record = person && typed.trim() ? typed : undefined;
    this.pending.push({ ...(record !== undefined ? { record } : {}), since: branchLength, matches, exact: fromFile || !typed.startsWith('/') });
  }

  /**
   * Write the instructions whose user message is now on the branch. When the agent has stopped with nothing queued, an
   * input still unpaired never became a message (withdrawn, refused, or handled by another extension) and is dropped.
   */
  flush(branch: readonly Entry[], append: (data: InstructionRecord) => void, idle = false, now = new Date()): void {
    try {
      const messages = branch.flatMap((entry, index) => entry.type === 'message' && entry.message?.role === 'user' && entry.id !== undefined && !this.claimed.has(entry.id)
        ? [{ index, id: entry.id, text: messageText(entry.message.content) }] : []);
      const pairs: { item: Pending; index: number; id: string }[] = [];
      for (const exact of [true, false]) {
        for (const item of this.pending) {
          if (item.exact !== exact) continue;
          const found = messages.find(message => message.index >= item.since && !this.claimed.has(message.id) && item.matches(message.text));
          if (!found) continue;
          this.claimed.add(found.id);
          pairs.push({ item, index: found.index, id: found.id });
        }
      }
      // pi puts an entry in the branch before it writes the file, so an append that throws may still have landed: each
      // pair is settled first and never written twice.
      this.pending = this.pending.filter(item => !pairs.some(pair => pair.item === item));
      for (const pair of pairs.sort((a, b) => a.index - b.index))
        if (pair.item.record !== undefined) append({ ...normalized(pair.item.record, now.toISOString()), message: pair.id });
    } finally {
      if (idle) this.pending = [];
    }
  }
}

/** The instructions in a `--hiraishi-grants` value. The bridge writes them; the shape is checked all the same. */
export function parseInstructionSet(value: unknown): InstructionSet {
  const fail = () => new Error('Invalid --hiraishi-grants: instructions must be { items: [{ text, at }], omitted }');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail();
  const { items, omitted, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || !Array.isArray(items) || !Number.isSafeInteger(omitted) || (omitted as number) < 0) throw fail();
  return {
    items: items.map(item => {
      const record = item as Record<string, unknown> | null;
      if (!record || typeof record !== 'object' || typeof record.text !== 'string' || typeof record.at !== 'string' ||
          Buffer.byteLength(record.text, 'utf8') > INSTRUCTION_BYTES || Object.keys(record).some(key => !['text', 'at', 'truncated'].includes(key)) ||
          (record.truncated !== undefined && record.truncated !== true)) throw fail();
      return { text: record.text, at: record.at, ...(record.truncated ? { truncated: true as const } : {}) };
    }),
    omitted: omitted as number,
  };
}
