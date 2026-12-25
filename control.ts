import { networkRank, narrowerMode, type NetworkMode } from './policy.ts';

export type Stop = { readonly kind: 'running' } | { readonly kind: 'stopped'; readonly heldByParent: boolean };
export interface Settings { readonly mode: NetworkMode; readonly ceiling: NetworkMode }
export type Choice = Exclude<NetworkMode, 'off'> | 'on';

/** `chosen` is what the user asked for; `early` holds choices and moves made before the ceiling was known. */
export interface Control {
  readonly settings?: Settings;
  readonly chosen?: Choice;
  readonly early: readonly (Choice | 'moved')[];
  readonly stop: Stop;
  readonly stops: number;
}

export type ControlEvent =
  | { type: 'off'; by: 'user' | 'parent' }
  | { type: 'choose'; choice: Choice }
  | { type: 'lifted'; stops: number }
  | { type: 'parent-on' }
  | { type: 'configured'; settings: Settings }
  | { type: 'moved' };

export const initialControl: Control = { early: [], stop: { kind: 'running' }, stops: 0 };
export const isStopped = (control: Control): boolean => control.stop.kind === 'stopped';
export const heldByParent = (control: Control): boolean => control.stop.kind === 'stopped' && control.stop.heldByParent;
export const offSince = (before: Control, now: Control): boolean => before.stops !== now.stops;
export const stoppedSince = (before: Control, now: Control): boolean => offSince(before, now) || isStopped(now);

const within = (mode: NetworkMode, ceiling: NetworkMode): boolean => networkRank(mode) <= networkRank(ceiling);

export const resumeMode = (control: Control): NetworkMode => {
  if (control.chosen !== undefined && control.chosen !== 'on') return control.chosen;
  const mode = control.settings?.mode ?? 'off';
  return mode !== 'off' ? mode : narrowerMode('allowlist', control.settings?.ceiling ?? 'off');
};

export const effectiveMode = (control: Control): NetworkMode =>
  isStopped(control) ? 'off' : control.chosen === undefined ? control.settings?.mode ?? 'off' : resumeMode(control);

/** A bare `on` only opens a session with no choice, and a move keeps only a choice within the configured mode. */
const apply = (control: Control, step: Choice | 'moved'): Control => {
  if (!control.settings) return { ...control, early: [...control.early, step] };
  if (step === 'on') return control.chosen === undefined ? { ...control, chosen: 'on' } : control;
  if (step !== 'moved') return within(step, control.settings.ceiling) ? { ...control, chosen: step } : control;
  return control.chosen !== undefined && control.chosen !== 'on' && within(control.chosen, control.settings.mode)
    ? control
    : { ...control, chosen: undefined };
};

export interface Command { readonly choice: Choice; readonly stops: number }
export type Turn = { readonly mode: NetworkMode } | { readonly refused: 'parent-off' | 'later-off' | 'ceiling' };

export const turn = (control: Control, command: Command): Turn => {
  if (heldByParent(control)) return { refused: 'parent-off' };
  if (control.stops !== command.stops) return { refused: 'later-off' };
  const mode = command.choice === 'on' ? resumeMode(control) : command.choice;
  return within(mode, control.settings?.ceiling ?? 'off') ? { mode } : { refused: 'ceiling' };
};

export const next = (control: Control, event: ControlEvent): Control => {
  switch (event.type) {
    case 'off':
      return { ...control, stops: control.stops + 1,
        stop: { kind: 'stopped', heldByParent: event.by === 'parent' || heldByParent(control) } };
    case 'choose': return heldByParent(control) ? control : apply(control, event.choice);
    case 'lifted':
      return heldByParent(control) || control.stops !== event.stops ? control : { ...control, stop: { kind: 'running' } };
    case 'parent-on': return heldByParent(control) ? { ...control, stop: { kind: 'stopped', heldByParent: false } } : control;
    case 'configured': return control.early.reduce(apply, { ...control, settings: event.settings, early: [] });
    case 'moved': return apply(control, 'moved');
  }
};
