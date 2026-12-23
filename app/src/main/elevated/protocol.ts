import { randomBytes } from 'node:crypto';

// What Dust and its administrator helper say to each other. The request is one command-line argument, so it is fixed
// at the moment the user agrees to the Windows prompt. The answers come back over a named pipe. Both sides treat what
// they receive as untrusted: anything that is not exactly in the expected form is refused.

export const ELEVATED_TASK_PREFIX = '--dust-elevated-task=';

/** Well below the 32,767 characters Windows allows for a whole command line. */
export const MAX_TASK_ARGUMENT_CHARS = 24_000;
export const MAX_TASK_ITEMS = 200;
const MAX_PATH_CHARS = 1_024;

export interface MachineCleanItem {
  ruleId: string;
  path: string;
}

export type StartupToggleAction = 'enable' | 'disable';

/** What Windows' own Disk Cleanup can be asked to remove. */
export const WINDOWS_PARTS = ['updates', 'drivers', 'previous-windows'] as const;
export type WindowsPart = (typeof WINDOWS_PARTS)[number];

export type ElevatedJob =
  | { kind: 'windows-cleanup'; parts: WindowsPart[] }
  | { kind: 'clean-machine-items'; items: MachineCleanItem[] }
  | { kind: 'startup-toggle'; id: string; action: StartupToggleAction };

export type ElevatedTask = ElevatedJob & {
  v: 1;
  /** Random part of the pipe name. */
  pipe: string;
  /** Repeated in every answer, so an answer from another program is recognised. */
  nonce: string;
};

const HEX_128 = /^[0-9a-f]{32}$/;
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STARTUP_ID = /^[0-9a-f]{16}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** One path segment: no separators, wildcards, stream names or control characters. */
// eslint-disable-next-line no-control-regex
const SEGMENT = /^[^\\/:*?"<>|\u0000-\u001f]+$/;

export function newTaskIds(): { pipe: string; nonce: string } {
  return { pipe: randomBytes(16).toString('hex'), nonce: randomBytes(16).toString('hex') };
}

export function pipePath(task: { pipe: string }): string {
  return `\\\\.\\pipe\\dust-elevated-${task.pipe}`;
}

/** A complete path on a drive letter, written the way Windows itself would: C:\Folder\file. */
export function isPlainDrivePath(path: string): boolean {
  if (path.length > MAX_PATH_CHARS || !/^[A-Za-z]:\\./.test(path)) return false;
  return path
    .slice(3)
    .split('\\')
    .every((part) => SEGMENT.test(part) && !/[. ]$/.test(part));
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseItems(value: unknown): MachineCleanItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TASK_ITEMS) return null;
  const items: MachineCleanItem[] = [];
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!hasExactKeys(entry, ['ruleId', 'path'])) return null;
    const { ruleId, path } = entry;
    if (typeof ruleId !== 'string' || !RULE_ID.test(ruleId)) return null;
    if (typeof path !== 'string' || !isPlainDrivePath(path)) return null;
    if (seen.has(path.toLowerCase())) return null;
    seen.add(path.toLowerCase());
    items.push({ ruleId, path });
  }
  return items;
}

function parseParts(value: unknown): WindowsPart[] | null {
  if (!Array.isArray(value) || value.length === 0 || new Set(value).size !== value.length) return null;
  const parts = WINDOWS_PARTS.filter((part) => value.includes(part));
  return parts.length === value.length ? parts : null;
}

const JOB_KEYS: Record<ElevatedJob['kind'], readonly string[]> = {
  'clean-machine-items': ['items'],
  'startup-toggle': ['id', 'action'],
  'windows-cleanup': ['parts'],
};

export function validateTask(value: unknown): ElevatedTask | null {
  const kind = (value as { kind?: unknown } | null | undefined)?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(JOB_KEYS, kind)) return null;
  const own = JOB_KEYS[kind as ElevatedJob['kind']];
  if (!hasExactKeys(value, ['v', 'pipe', 'nonce', 'kind', ...own])) return null;
  const { v, pipe, nonce } = value;
  if (v !== 1 || typeof pipe !== 'string' || typeof nonce !== 'string') return null;
  if (!HEX_128.test(pipe) || !HEX_128.test(nonce)) return null;
  if (kind === 'clean-machine-items') {
    const items = parseItems(value.items);
    return items === null ? null : { v, pipe, nonce, kind, items };
  }
  if (kind === 'windows-cleanup') {
    const parts = parseParts(value.parts);
    return parts === null ? null : { v, pipe, nonce, kind, parts };
  }
  const { id, action } = value;
  if (typeof id !== 'string' || !STARTUP_ID.test(id)) return null;
  if (action !== 'enable' && action !== 'disable') return null;
  return { v, pipe, nonce, kind: 'startup-toggle', id, action };
}

/** Null when the task is invalid or too long for a command line. */
export function encodeTaskArgument(task: ElevatedTask): string | null {
  if (validateTask(task) === null) return null;
  const argument = ELEVATED_TASK_PREFIX + Buffer.from(JSON.stringify(task), 'utf8').toString('base64url');
  return argument.length > MAX_TASK_ARGUMENT_CHARS ? null : argument;
}

/** True as soon as the argument is there, valid or not: such a process must never become a normal Dust window. */
export function hasTaskArgument(argv: readonly string[]): boolean {
  return argv.some((entry) => entry.toLowerCase().startsWith(ELEVATED_TASK_PREFIX.slice(0, -1)));
}

export function parseTaskArgument(argv: readonly string[]): ElevatedTask | null {
  const found = argv.filter((entry) => entry.startsWith(ELEVATED_TASK_PREFIX));
  const argument = found[0];
  if (argument === undefined || found.length !== 1 || argument.length > MAX_TASK_ARGUMENT_CHARS) return null;
  const body = argument.slice(ELEVATED_TASK_PREFIX.length);
  if (!BASE64URL.test(body)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(body, 'base64url'));
    return validateTask(JSON.parse(text));
  } catch {
    return null;
  }
}

/** As many items as fit in one request, leaving out any that could never be sent, such as a network path. */
export function itemsThatFit(items: readonly MachineCleanItem[]): MachineCleanItem[] {
  const ids = { v: 1, pipe: '0'.repeat(32), nonce: '0'.repeat(32) } as const;
  const fitting: MachineCleanItem[] = [];
  for (const item of items) {
    if (fitting.length === MAX_TASK_ITEMS) break;
    const next = [...fitting, item];
    if (encodeTaskArgument({ ...ids, kind: 'clean-machine-items', items: next }) !== null) fitting.push(item);
  }
  return fitting;
}

/** Why the helper left an item alone. */
export type CleanRefusal =
  /** No rule with this id, or one that does not delete files. */
  | 'UNKNOWN-RULE'
  /** Not in the Windows or ProgramData folder. */
  | 'OUTSIDE-MACHINE-FOLDERS'
  /** The helper looked itself and the rule does not offer this. */
  | 'NOT-OFFERED'
  /** A folder on the way is a link. */
  | 'LINK'
  /** Marked Review: it may still be needed, and the helper has no safe place to keep an undoable copy. */
  | 'KEPT-FOR-REVIEW'
  | 'GUARD';

export interface MachineItemResult {
  /** Position in the request. */
  index: number;
  status: 'done' | 'partial' | 'failed' | 'already-gone';
  deletedBytes: number;
  skippedLocked: number;
  errorCount: number;
  keptRecent: number;
  folderKept: boolean;
  code: string | null;
}

const STARTUP_REASONS = ['not-found', 'protected', 'conflict', 'windows-disabled', 'needs-admin', 'failed'] as const;
export type StartupTaskReason = (typeof STARTUP_REASONS)[number];

const WINDOWS_REASONS = ['restart-needed', 'unavailable', 'stopped', 'failed'] as const;
export type WindowsCleanupReason = (typeof WINDOWS_REASONS)[number];

export type HelperMessage =
  | { type: 'windows'; ok: true }
  | { type: 'windows'; ok: false; reason: WindowsCleanupReason }
  | { type: 'item'; result: MachineItemResult }
  | { type: 'startup'; ok: true }
  | { type: 'startup'; ok: false; reason: StartupTaskReason }
  | { type: 'not-elevated' }
  | { type: 'done' };

export const MAX_ANSWER_BYTES = 256 * 1024;

export function encodeMessage(nonce: string, message: HelperMessage): string {
  return `${JSON.stringify({ v: 1, nonce, ...message })}\n`;
}

const RESULT_KEYS = [
  'index',
  'status',
  'deletedBytes',
  'skippedLocked',
  'errorCount',
  'keptRecent',
  'folderKept',
  'code',
];

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseItemResult(value: unknown, itemCount: number): MachineItemResult | null {
  if (!hasExactKeys(value, RESULT_KEYS)) return null;
  const { index, status, deletedBytes, skippedLocked, errorCount, keptRecent, folderKept, code } = value;
  if (!isCount(index) || index >= itemCount) return null;
  if (status !== 'done' && status !== 'partial' && status !== 'failed' && status !== 'already-gone') return null;
  if (!isCount(deletedBytes) || !isCount(skippedLocked) || !isCount(errorCount) || !isCount(keptRecent)) return null;
  if (typeof folderKept !== 'boolean') return null;
  if (code !== null && (typeof code !== 'string' || !/^[A-Z0-9_-]{1,40}$/.test(code))) return null;
  return { index, status, deletedBytes, skippedLocked, errorCount, keptRecent, folderKept, code };
}

/** One line from the pipe. Null when it is not exactly an answer to this task. */
export function parseMessage(line: string, task: ElevatedTask): HelperMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const envelope = value as Record<string, unknown> | null;
  if (envelope === null || typeof envelope !== 'object' || envelope.v !== 1 || envelope.nonce !== task.nonce) {
    return null;
  }
  const { type } = envelope;
  const has = (...keys: string[]): boolean => hasExactKeys(envelope, ['v', 'nonce', 'type', ...keys]);
  if (type === 'done' || type === 'not-elevated') return has() ? { type } : null;
  if (type === 'item' && task.kind === 'clean-machine-items' && has('result')) {
    const result = parseItemResult(envelope.result, task.items.length);
    return result === null ? null : { type, result };
  }
  if (type === 'windows' && task.kind === 'windows-cleanup') {
    if (envelope.ok === true) return has('ok') ? { type, ok: true } : null;
    if (envelope.ok !== false || !has('ok', 'reason')) return null;
    const reason = WINDOWS_REASONS.find((entry) => entry === envelope.reason);
    return reason === undefined ? null : { type, ok: false, reason };
  }
  if (type === 'startup' && task.kind === 'startup-toggle') {
    if (envelope.ok === true) return has('ok') ? { type, ok: true } : null;
    if (envelope.ok !== false || !has('ok', 'reason')) return null;
    const reason = STARTUP_REASONS.find((entry) => entry === envelope.reason);
    return reason === undefined ? null : { type, ok: false, reason };
  }
  return null;
}
