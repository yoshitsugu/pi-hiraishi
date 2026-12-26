import type { BashOperations, ReadOperations, WriteOperations, EditOperations } from '@earendil-works/pi-coding-agent';
import { networkDenialGuidance, networkRefusalReport, type NetworkRefusal } from './policy.ts';
import type { DenialCount, FileOperation, NetworkUse } from './protocol.ts';
import type { SandboxSession } from './session.ts';

// A grant this close to its expiry is worth a line in the result: a long command can start inside it and be refused by
// the next connection.
const GRANT_WARNING_MS = 15 * 60_000;
const minutesLeft = (expiresAt: number) => Math.max(1, Math.ceil((expiresAt - Date.now()) / 60_000));
const minutesText = (expiresAt: number) => { const minutes = minutesLeft(expiresAt); return `${minutes} minute${minutes === 1 ? '' : 's'}`; };

/** A tool result with the refusals that belonged to no single command at the end of its content. */
export function attachRefusalNotes<T extends { content: readonly unknown[] }>(result: T, notes: string): T {
  return notes ? { ...result, content: [...result.content, { type: 'text' as const, text: notes }] } as T : result;
}

export function createOperations(session: SandboxSession, signal?: AbortSignal, onNetworkDenied?: () => void, onDenials?: (denials: DenialCount[]) => void,
  onUses?: (uses: NetworkUse[]) => void) {
  const epoch = session.epoch;
  // Refusals that belonged to no single running command, gathered by this tool call's requests. A file tool has nowhere
  // to print them while it runs, so the tool wrapper appends them to the result.
  const unattributed: NetworkRefusal[] = [];
  const file = async (op: FileOperation, path: string, content?: string) => {
    session.assertEpoch(epoch);
    if (content !== undefined && Buffer.byteLength(content) > 32 * 1024 * 1024) throw new Error('File exceeds 32 MiB');
    const result = await session.request({ op, path, ...(content !== undefined ? { content: Buffer.from(content).toString('base64') } : {}) }, { signal });
    if (result.unattributed?.length) unattributed.push(...result.unattributed);
    return Buffer.from(result.data ?? '', 'base64');
  };
  const readFile = (path: string) => file('read', path);
  const writeFile = async (path: string, content: string) => { await file('write', path, content); };
  const read: ReadOperations = { readFile, access: async path => { await file('access-read', path); }, detectImageMimeType: async path => {
    const b = await file('sample', path);
    if (b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
    if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg';
    if (['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6))) return 'image/gif';
    if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return undefined;
  } };
  const write: WriteOperations = { writeFile, mkdir: async path => { await file('mkdir', path); } };
  const edit: EditOperations = { readFile, writeFile, access: async path => { await file('access-edit', path); } };
  const bash: BashOperations = { exec: async (command, cwd, options) => {
    session.assertEpoch(epoch);
    if (cwd !== session.cwd) throw new Error('Working directory changed; start a new Hiraishi session');
    // One line while a grant is close to its expiry, so a long command can be planned (or split) before the next
    // connection is refused. A failed call needs it most, and pi's shell tool throws the streamed output away then, so
    // the line travels in the error message instead.
    const soon = () => {
      // The effect is named: a host can hold a get grant and a send grant with different expiries.
      const ending = [...session.activeGrants().map(grant => ({ name: `${grant.host} (${grant.effect})`, expiresAt: grant.expiresAt })),
        ...(session.stopped() ? [] : session.activeReads()).map(grant => ({ name: `${JSON.stringify(grant.path)} (read)`, expiresAt: grant.expiresAt }))]
        .filter(grant => grant.expiresAt - Date.now() < GRANT_WARNING_MS);
      if (!ending.length) return '';
      return ending.length === 1
        ? `[Hiraishi: the grant for ${ending[0]!.name} ends in ${minutesText(ending[0]!.expiresAt)}.]`
        : `[Hiraishi: grants end soon: ${ending.map(grant => `${grant.name} in ${minutesText(grant.expiresAt)}`).join(', ')}.]`;
    };
    try {
    const result = await session.request({ op: 'bash', command, timeout: options.timeout }, { signal: options.signal ?? signal, onData: options.onData, ...(onDenials ? { onDenials } : {}), ...(onUses ? { onUses } : {}) });
    // The destinations this command was refused, then the refusals that belonged to no single command. When neither is
    // known, the general guidance is all there is; when they are, the per-destination lines carry the routes.
    if (result.networkDenied) onNetworkDenied?.();
    const own = result.denials ?? [], shared = result.unattributed ?? [];
    // A refusal that belonged to no single command reaches this call even when this call itself was admitted, so the
    // report follows the refusals rather than the admission.
    if (own.length || shared.length || result.networkDenied) {
      const text = own.length || shared.length ? networkRefusalReport(own, shared, session.delegated) : networkDenialGuidance(session.delegated);
      options.onData(Buffer.from(`\n${text}\n`));
    }
    const line = soon();
    if (line) options.onData(Buffer.from(`\n${line}\n`));
    return { exitCode: result.exitCode ?? 1 };
    } catch (error) {
      const line = soon();
      throw line ? new Error(`${(error as Error).message}\n${line}`) : error;
    }
  } };
  const refusalNotes = () => unattributed.length ? networkRefusalReport([], unattributed, session.delegated) : '';
  return { read, write, edit, bash, refusalNotes };
}
