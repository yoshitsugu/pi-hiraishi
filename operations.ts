import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const SCRIPT_BYTES = 16 * 1024;
export const validDefinitionScript = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && !/[^\P{Cc}\t\n]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) && Buffer.byteLength(value, 'utf8') <= SCRIPT_BYTES;
export const MAX_TIMEOUT_SECONDS = 600;
export const DEFAULT_TIMEOUT_SECONDS = 120;
export const ARG_TYPES = ['text', 'name', 'int'] as const;
export type ArgType = typeof ARG_TYPES[number];
// What a value of each type may be: the pattern that checks it, and the same rule in words for the agent and the auditor.
const ARG_TYPE_RULES: Record<ArgType, { pattern: RegExp; meaning: string }> = {
  text: { pattern: /^[^\0]*$/, meaning: 'any text without NUL; it may hold spaces and line breaks and may start with "-".' },
  name: {
    pattern: /^(?![-./])(?!.*\.\.)(?!.*\/\.)[A-Za-z0-9._/-]+$/,
    meaning: 'letters, digits, ".", "_", "/" and "-", not starting with "-", "." or "/", with no part after a "/" starting with ".", without "..": a branch or a file name. It can also name a path relative to the working directory.',
  },
  int: { pattern: /^(?:0|[1-9][0-9]*)$/, meaning: 'a decimal integer of zero or more, without a sign or a leading zero.' },
};
export const ARG_TYPE_MEANINGS = Object.fromEntries(ARG_TYPES.map(type => [type, ARG_TYPE_RULES[type].meaning])) as Record<ArgType, string>;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;
// Every run gets these from Hiraishi itself, so a definition can neither name them nor take them as arguments.
const FIXED_VARIABLES = new Set(['PATH', 'HOME', 'LANG']);
// Variables that bash, the C library or the dynamic loader act on before the script's first line: one of them as an argument would let
// the agent's value run code, or change how the reviewed script is read, whatever the script does with it.
const SHELL_VARIABLES = new Set(['ENV', 'SHELLOPTS', 'IFS', 'PS4', 'CDPATH', 'GLOBIGNORE', 'POSIXLY_CORRECT', 'EXECIGNORE', 'PROMPT_COMMAND', 'GCONV_PATH', 'GLIBC_TUNABLES']);
const shellVariable = (name: string) => SHELL_VARIABLES.has(name) || /^(?:BASH|LD|DYLD)_|^BASHOPTS$/.test(name);
// Hiraishi sets these on every run so that git never uses a bare repository it finds on its own: one planted in the
// working directory would bring its own configuration, and with it code to run on the host.
export const GIT_RUN_CONFIG: Readonly<Record<string, string>> = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' };
const gitConfigVariable = (name: string) => /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(name);
// Variables that many programs read to find code, configuration, trusted certificates or a proxy, or to start a helper,
// the tokens gh reads to choose the account it acts as, and DEBUG, which makes gh print every response it gets.
// The host's own value is fine as an env name, but a value the agent chose would point the script's programs at files
// the sandbox wrote or at a program of its choice.
const LOADING_VARIABLES = new Set(['XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'OPENSSL_CONF',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'LOCPATH', 'NLSPATH',
  'TEXTDOMAINDIR', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'MALLOC_TRACE', 'TMPDIR', 'TZ', 'TZDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5LIB', 'PERL5OPT',
  'RUBYLIB', 'RUBYOPT', 'GNUPGHOME', 'EDITOR', 'VISUAL', 'PAGER', 'SSH_ASKPASS', 'PERLLIB', 'PYTHONHOME', 'PYTHONUSERBASE',
  'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', 'LUA_INIT', 'LUA_PATH', 'LUA_CPATH', 'KUBECONFIG', 'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE', 'HGRCPATH', 'CURL_HOME', 'WGETRC', 'GEM_HOME', 'GEM_PATH', 'GOFLAGS', 'CARGO_HOME',
  'RUSTC_WRAPPER', 'LESSOPEN', 'MANPAGER', 'BROWSER', 'NO_PROXY', 'LANGUAGE', 'GITHUB_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'DEBUG']);
// git reads every GIT_ variable as its own setting (a directory, a helper to run, a configuration file), gh every GH_
// variable (GH_REPO and GH_HOST choose the repository it acts on), npm every NPM_CONFIG_ variable, and the C library
// the LC_ variables to find locale files.
const loadingVariable = (name: string) => LOADING_VARIABLES.has(name) || /^(?:GIT_|GH_|NPM_CONFIG_|LC_)/.test(name);
/** The arguments of one run, together, in UTF-8: names and values. */
export const RUN_ARG_BYTES = 4096;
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
  if (!validDefinitionScript(script))
    return { error: `script must be text of at most ${SCRIPT_BYTES} bytes in UTF-8, with no control characters other than tabs and line breaks` };
  if (!record(args) || Object.keys(args).length > VARIABLE_LIMIT) return { error: `args must map at most ${VARIABLE_LIMIT} variable names to a type` };
  for (const [name, type] of Object.entries(args)) {
    if (!VARIABLE.test(name) || FIXED_VARIABLES.has(name)) return { error: `argument ${JSON.stringify(name)} must be an upper-case variable name other than PATH, HOME and LANG` };
    if (gitConfigVariable(name)) return { error: `argument ${name} is set by Hiraishi on every run; choose another name` };
    if (shellVariable(name)) return { error: `argument ${name} is a variable that bash, the C library or the loader reads on its own; choose another name` };
    if (loadingVariable(name)) return { error: `argument ${name} is a variable that programs read to find code, configuration, certificates, a proxy or an account, to start a helper, or to log what they receive; choose another name` };
    if (!ARG_TYPES.includes(type as ArgType)) return { error: `argument ${name} must have the type ${ARG_TYPES.join(', ')}` };
  }
  if (!Array.isArray(env) || env.length > VARIABLE_LIMIT) return { error: `env must list at most ${VARIABLE_LIMIT} variable names` };
  for (const name of env) {
    if (typeof name !== 'string' || !VARIABLE.test(name) || FIXED_VARIABLES.has(name)) return { error: `env ${JSON.stringify(name)} must be an upper-case variable name other than PATH, HOME and LANG` };
    if (shellVariable(name)) return { error: `env ${name} is a variable that bash, the C library or the loader reads on its own` };
    if (gitConfigVariable(name)) return { error: `env ${name} is set by Hiraishi on every run` };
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

/**
 * The values of one run, checked against the operation: every argument it declares and no other, each of its type, and
 * at most RUN_ARG_BYTES together. The error names what is wrong, never the value.
 */
export function checkArgs(operation: Definition, value: unknown): Record<string, string> | { error: string } {
  const given = value ?? {};
  if (!record(given)) return { error: 'args must map each argument name to a string' };
  const extra = onlyKeys(given, Object.keys(operation.args));
  if (extra !== undefined) return { error: `unknown argument ${JSON.stringify(extra.slice(0, 64))}` };
  let bytes = 0;
  for (const [name, type] of Object.entries(operation.args)) {
    const text = given[name];
    if (typeof text !== 'string') return { error: `argument ${name} is missing or not a string` };
    if (!ARG_TYPE_RULES[type].pattern.test(text)) return { error: `argument ${name} is not of the type ${type}: ${ARG_TYPE_MEANINGS[type]}` };
    bytes += Buffer.byteLength(name, 'utf8') + Buffer.byteLength(text, 'utf8');
  }
  if (bytes > RUN_ARG_BYTES) return { error: `the arguments take ${bytes} bytes together; at most ${RUN_ARG_BYTES}` };
  return Object.fromEntries(Object.keys(operation.args).map(name => [name, given[name] as string]));
}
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
