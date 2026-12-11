import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const SCRIPT_BYTES = 16 * 1024;
export const MAX_TIMEOUT_SECONDS = 600;
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const ARG_TYPES = ['text', 'name', 'int'] as const;
export type ArgType = typeof ARG_TYPES[number];
/** What a value of each type may be, as the agent and the auditor read it. */
export const ARG_TYPE_MEANINGS: Record<ArgType, string> = {
  text: 'any text without NUL; it may hold spaces and line breaks and may start with "-".',
  name: 'letters, digits, ".", "_", "/" and "-", not starting with "-" or ".", without "..": a branch, a remote or a file name.',
  int: 'a decimal integer.',
};
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;
// Every run gets these from Hiraishi itself, so a definition can neither name them nor take them as arguments.
const FIXED_VARIABLES = new Set(['PATH', 'HOME', 'LANG']);
export const DESCRIPTION_LIMIT = 300;
const VARIABLE_LIMIT = 16;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

export interface Definition { description: string; script: string; args: Record<string, ArgType>; env: string[]; timeoutSeconds: number }
export interface Operation extends Definition { sha256: string; definedAt: string; projects: string[] }
export type Dictionary = Map<string, Operation>;

/** The hash of the whole definition, so that an argument type or an env name changed in the file is noticed as well. */
export const digest = (definition: Definition) => createHash('sha256').update(JSON.stringify([
  definition.description, definition.script, definition.args, definition.env, definition.timeoutSeconds,
]), 'utf8').digest('hex');
/** The hash of a script alone: a script the user refused is recognized whatever the rest of the definition says. */
export const scriptDigest = (script: string) => createHash('sha256').update(script, 'utf8').digest('hex');
export const validName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value);

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const byName = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : 1;
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).find(key => !allowed.includes(key));

/** A definition as the agent wrote it, checked field by field. The error says which field is wrong. */
export function parseDefinition(value: unknown): Definition | { error: string } {
  if (!record(value)) return { error: 'the definition must be an object' };
  const extra = onlyKeys(value, ['description', 'script', 'args', 'env', 'timeoutSeconds']);
  if (extra !== undefined) return { error: `unknown field ${JSON.stringify(extra)}` };
  const { description, script, args = {}, env = [], timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = value;
  // The description is a row of the approval dialog. A run of spaces would let the dialog wrap the rest of it onto a row
  // of its own, which could read as another field, so words are separated by single spaces.
  if (typeof description !== 'string' || !description.trim() || description.length > DESCRIPTION_LIMIT || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[^\S ]| {2}/u.test(description))
    return { error: `description must be one line of 1 to ${DESCRIPTION_LIMIT} characters, with single spaces between words` };
  // Control and format characters (escape sequences, bidirectional marks), lone surrogates and the Unicode line separators
  // can make the text that the auditor and the user read differ from what bash runs, so only tabs and line breaks are
  // admitted.
  if (typeof script !== 'string' || !script.trim() || /[^\P{Cc}\t\n]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(script) || Buffer.byteLength(script, 'utf8') > SCRIPT_BYTES)
    return { error: `script must be text of at most ${SCRIPT_BYTES} bytes in UTF-8, with no control characters other than tabs and line breaks` };
  if (!record(args) || Object.keys(args).length > VARIABLE_LIMIT) return { error: `args must map at most ${VARIABLE_LIMIT} variable names to a type` };
  for (const [name, type] of Object.entries(args)) {
    if (!VARIABLE.test(name) || FIXED_VARIABLES.has(name)) return { error: `argument ${JSON.stringify(name)} must be an upper-case variable name other than PATH, HOME and LANG` };
    if (!ARG_TYPES.includes(type as ArgType)) return { error: `argument ${name} must have the type ${ARG_TYPES.join(', ')}` };
  }
  if (!Array.isArray(env) || env.length > VARIABLE_LIMIT) return { error: `env must list at most ${VARIABLE_LIMIT} variable names` };
  for (const name of env) {
    if (typeof name !== 'string' || !VARIABLE.test(name) || FIXED_VARIABLES.has(name)) return { error: `env ${JSON.stringify(name)} must be an upper-case variable name other than PATH, HOME and LANG` };
    if (Object.hasOwn(args, name)) return { error: `${name} is both an argument and an env name` };
  }
  if (new Set(env).size !== env.length) return { error: 'env names must not repeat' };
  if (typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS)
    return { error: `timeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}` };
  const sortedArgs = Object.fromEntries(Object.entries(args as Record<string, ArgType>).sort(byName));
  return { description, script, args: sortedArgs, env: [...env as string[]].sort(), timeoutSeconds };
}

/** Two definitions are the same only when every field is: one changed character makes another definition. */
export const sameDefinition = (a: Definition, b: Definition) =>
  a.description === b.description && a.script === b.script && a.timeoutSeconds === b.timeoutSeconds &&
  JSON.stringify(a.args) === JSON.stringify(b.args) && JSON.stringify(a.env) === JSON.stringify(b.env);

export class DictionaryError extends Error {}

function parseOperation(name: string, value: unknown): Operation {
  if (!validName(name)) throw new DictionaryError(`invalid name ${JSON.stringify(name)}`);
  if (!record(value)) throw new DictionaryError(`${name} is not an object`);
  const extra = onlyKeys(value, ['description', 'script', 'args', 'env', 'timeoutSeconds', 'sha256', 'definedAt', 'projects']);
  if (extra !== undefined) throw new DictionaryError(`${name} has an unknown field ${JSON.stringify(extra)}`);
  const { sha256, definedAt, projects, ...rest } = value;
  const definition = parseDefinition(rest);
  if ('error' in definition) throw new DictionaryError(`${name}: ${definition.error}`);
  // The copy is what was reviewed: a definition changed in the file after its review is not that definition any more.
  if (sha256 !== digest(definition)) throw new DictionaryError(`${name}: the definition does not match its sha256`);
  if (typeof definedAt !== 'string' || !Array.isArray(projects) || projects.some(project => typeof project !== 'string'))
    throw new DictionaryError(`${name}: definedAt and projects are malformed`);
  return { ...definition, sha256, definedAt, projects: [...projects as string[]] };
}

function parseDictionary(text: string): Dictionary {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { throw new DictionaryError(`not JSON: ${(error as Error).message}`); }
  if (!record(value) || value.version !== 1 || !record(value.operations) || onlyKeys(value, ['version', 'operations']) !== undefined)
    throw new DictionaryError('expected {"version": 1, "operations": {...}}');
  return new Map(Object.entries(value.operations).map(([name, operation]) => [name, parseOperation(name, operation)]));
}

const serialize = (dictionary: Dictionary) =>
  `${JSON.stringify({ version: 1, operations: Object.fromEntries([...dictionary].sort(byName)) }, null, 2)}\n`;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * The dictionary of host operations, shared by every project: one file under pi's state directory, which the sandbox
 * can neither read nor write. A file that does not parse, or a script that no longer matches its hash, makes the whole
 * dictionary unreadable rather than quietly smaller, and nothing is written over it until the user repairs it.
 */
export class OperationStore {
  readonly file: string;
  constructor(file: string) { this.file = file; }

  /** For the tool description, which is built once when the extension loads, and for the /hiraishi screen. */
  readNow(): Dictionary {
    try { return parseDictionary(readFileSync(this.file, 'utf8')); } catch (error) { if (missing(error)) return new Map(); throw error; }
  }

  async read(): Promise<Dictionary> {
    try { return parseDictionary(await readFile(this.file, 'utf8')); } catch (error) { if (missing(error)) return new Map(); throw error; }
  }

  /**
   * Read, change and write the dictionary while holding the lock, so two pi sessions cannot undo each other's change (a
   * revoked definition must not come back because another session wrote what it had read before the revoke).
   */
  async update<T>(change: (dictionary: Dictionary) => { result: T; write: boolean }): Promise<T> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = `${this.file}.lock`;
    const started = Date.now();
    let handle;
    for (;;) {
      try { handle = await open(lock, 'wx', 0o600); break; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // A session that died holding the lock leaves the file behind. It is not taken over: two sessions doing that at
        // once can each remove the other's fresh lock.
        const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0);
        if (age > LOCK_STALE_MS) throw new Error(`the dictionary lock is ${Math.round(age / 1000)} seconds old; the user can remove ${lock} if no pi session is changing the dictionary`);
        if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`the dictionary is locked by another session: ${lock}`);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      const dictionary = await this.read();
      const { result, write } = change(dictionary);
      if (write) {
        const temporary = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
          await writeFile(temporary, serialize(dictionary), { mode: 0o600, flag: 'wx' });
          await rename(temporary, this.file);
        } catch (error) { await rm(temporary, { force: true }); throw error; }
      }
      return result;
    } finally {
      await handle.close();
      await rm(lock, { force: true });
    }
  }
}

/** One line per entry, for the tool description and the results that show the dictionary. The text is the agent's own. */
export function dictionaryLines(dictionary: Dictionary): string[] {
  return [...dictionary].sort(byName).map(([name, operation]) => {
    const args = Object.entries(operation.args).map(([arg, type]) => `${arg}: ${type}`).join(', ');
    return `- ${name}(${args}): ${operation.description}`;
  });
}
