import type { Config, NetworkMode, SandboxPathSets } from './policy.ts';
export interface RunnerInit {
  cwd: string; configPath: string; config: Config; mode: NetworkMode; runtimeRoot: string; srtRoot: string;
  paths: SandboxPathSets; temp: string; home: string; agentDir: string; delegated?: boolean;
}
export type FileOperation = 'read' | 'sample' | 'write' | 'mkdir' | 'access-read' | 'access-edit';
export type FileRequest = { op: FileOperation; path: string; content?: string };
export type Request = { id: number; op: 'bash'; command: string; timeout?: number } |
  ({ id: number } & FileRequest) |
  { id: number; op: 'cancel'; target: number } | { id: number; op: 'shutdown' };
/** A network refusal the sandbox reported, with the destination it was for. */
export type NetworkDenial = { kind: 'network' | 'network-host'; target: string };
/** The refusals of one request, counted. They travel with the request's result, so the host needs no arrival order. */
export type DenialCount = NetworkDenial & { count: number };
export type Response = { type: 'spawned'; id: number; pid: number } | { type: 'reaped'; id: number } | { type: 'ready' } | { type: 'fatal'; error: string } | { type: 'data'; id: number; data: string } |
  // A refusal that belongs to no request (nothing was running, or several commands were).
  { type: 'denial'; denial: NetworkDenial } |
  { type: 'result'; id: number; exitCode?: number; data?: string; error?: string; networkDenied?: boolean; denials?: DenialCount[] };
