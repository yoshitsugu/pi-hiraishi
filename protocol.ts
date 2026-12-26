import type { Config, NetworkGrant, NetworkMode, NetworkRefusal, SandboxPathSets } from './policy.ts';
export interface RunnerInit {
  cwd: string; configPath: string; config: Config; mode: NetworkMode; runtimeRoot: string; srtRoot: string;
  paths: SandboxPathSets; temp: string; home: string; agentDir: string; delegated?: boolean;
  /** PATH for the commands in the sandbox, when the runner's own PATH leaves out directories that they may look in. */
  path?: string;
}
export type FileOperation = 'read' | 'sample' | 'write' | 'mkdir' | 'access-read' | 'access-edit';
export type FileRequest = { op: FileOperation; path: string; content?: string };
/** `reads` are what `readOnly` and the read grants open for this one request: real paths, checked by the host just before it was sent. */
export type Request = { id: number; op: 'bash'; command: string; timeout?: number; reads?: string[] } |
  ({ id: number; reads?: string[] } & FileRequest) |
  { id: number; op: 'cancel'; target: number } | { id: number; op: 'shutdown' };
/** A network refusal the sandbox reported, with the destination and the classification of the rule that refused it. */
export type NetworkDenial = NetworkRefusal & { kind: 'network' | 'network-host' };
/** A grant the host hands to a live runner. Request messages carry no `type`, so this cannot be mistaken for one. */
export type GrantMessage = { type: 'grant'; grant: NetworkGrant };
/** A refusal the user made; the runner refuses it in every mode until the session ends. `send` closes only the methods
 * other than GET and HEAD, `host` closes the destination. */
export type DenyMessage = { type: 'deny'; host: string; scope: 'host' | 'send' };
/** How much one request used a grant. `connections` counts, `lastUsedAt` is the last use of either kind. */
export type NetworkUse = { host: string; connections: number; lastUsedAt: number };
/** The refusals of one request, counted. They travel with the request's result, so the host needs no arrival order. */
export type DenialCount = NetworkDenial & { count: number };
export type Response = { type: 'spawned'; id: number; pid: number } | { type: 'reaped'; id: number } | { type: 'ready' } | { type: 'fatal'; error: string } | { type: 'data'; id: number; data: string } |
  // A refusal that belongs to no request (nothing was running, or several commands were).
  { type: 'denial'; denial: NetworkDenial } |
  { type: 'result'; id: number; exitCode?: number; data?: string; error?: string; networkDenied?: boolean; denials?: DenialCount[]; uses?: NetworkUse[] };
