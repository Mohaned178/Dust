import { describe, expect, it } from 'vitest';
import {
  ELEVATED_TASK_PREFIX,
  encodeMessage,
  encodeTaskArgument,
  hasTaskArgument,
  isPlainDrivePath,
  itemsThatFit,
  MAX_TASK_ARGUMENT_CHARS,
  parseMessage,
  parseTaskArgument,
  validateTask,
} from '../src/main/elevated/protocol';
import type { ElevatedTask, MachineItemResult } from '../src/main/elevated/protocol';

const ids = { v: 1 as const, pipe: 'a'.repeat(32), nonce: 'b'.repeat(32) };
const clean = (path = 'C:\\Windows\\Minidump', ruleId = 'system-crash-dumps'): ElevatedTask => ({
  ...ids,
  kind: 'clean-machine-items',
  items: [{ ruleId, path }],
});
const toggle: ElevatedTask = { ...ids, kind: 'startup-toggle', id: '0123456789abcdef', action: 'disable' };
const encodeRaw = (value: unknown): string =>
  ELEVATED_TASK_PREFIX + Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

describe('the task on the command line', () => {
  it('survives the way there', () => {
    const windows: ElevatedTask = { ...ids, kind: 'windows-cleanup', parts: ['updates', 'previous-windows'] };
    for (const task of [clean(), clean('C:\\ProgramData\\żółć\\a b'), toggle, windows]) {
      expect(parseTaskArgument(['Dust.exe', encodeTaskArgument(task)!])).toEqual(task);
    }
  });

  it.each([
    'relative\\path',
    'C:',
    'C:\\',
    'C:relative',
    '\\Windows\\Temp',
    '\\\\server\\share\\x',
    '\\\\?\\C:\\Windows\\Temp',
    '\\\\.\\C:\\Windows\\Temp',
    '\\??\\C:\\Windows',
    'C:\\Windows\\..\\Users',
    'C:\\Windows\\.\\Temp',
    'C:\\Windows\\\\Temp',
    'C:\\Windows\\Temp\\',
    'C:/Windows/Temp',
    'C:\\Windows\\Temp:stream',
    'C:\\Windows\\Temp.',
    'C:\\Windows\\Temp ',
    'C:\\Windows\\*',
    'C:\\Windows\\a\u0000b',
    'C:\\Windows\\a\nb',
    `C:\\${'a'.repeat(1_100)}`,
  ])('refuses the path %j', (path) => {
    expect(isPlainDrivePath(path)).toBe(false);
    expect(encodeTaskArgument(clean(path))).toBeNull();
    expect(parseTaskArgument([encodeRaw(clean(path))])).toBeNull();
  });

  it('refuses anything that is not exactly a known task', () => {
    const item = { ruleId: 'x', path: 'C:\\Windows\\x' };
    const bad: unknown[] = [
      null,
      [],
      'text',
      {},
      { ...clean(), extra: 1 },
      { ...clean(), v: 2 },
      { ...clean(), pipe: '..\\evil' },
      { ...clean(), nonce: 'B'.repeat(32) },
      { ...clean(), kind: 'run-program' },
      { ...clean(), kind: 'toString' },
      { ...ids, kind: 'windows-cleanup' },
      { ...ids, kind: 'windows-cleanup', parts: [] },
      { ...ids, kind: 'windows-cleanup', parts: 'updates' },
      { ...ids, kind: 'windows-cleanup', parts: ['updates', 'updates'] },
      { ...ids, kind: 'windows-cleanup', parts: ['DownloadsFolder'] },
      { ...ids, kind: 'windows-cleanup', parts: ['updates'], slot: 1 },
      { ...clean(), items: [] },
      { ...clean(), items: [{ ...item, force: true }] },
      { ...clean(), items: [{ path: item.path }] },
      { ...clean(), items: [{ ...item, ruleId: '../x' }] },
      { ...clean(), items: [item, { ...item, path: 'c:\\WINDOWS\\X' }] },
      { ...clean(), items: Array.from({ length: 201 }, (_, i) => ({ ...item, path: `C:\\Windows\\${i}` })) },
      { ...toggle, action: 'delete' },
      { ...toggle, id: '0123456789ABCDEF' },
      { ...toggle, items: [] },
    ];
    for (const value of bad) {
      expect(validateTask(value)).toBeNull();
      expect(parseTaskArgument([encodeRaw(value)])).toBeNull();
    }
    expect(parseTaskArgument([])).toBeNull();
    expect(parseTaskArgument([`${ELEVATED_TASK_PREFIX}not base64!`])).toBeNull();
    expect(parseTaskArgument([encodeRaw('{"v":1')])).toBeNull();
    const argument = encodeTaskArgument(toggle)!;
    expect(parseTaskArgument([argument, argument])).toBeNull();
    expect(parseTaskArgument([ELEVATED_TASK_PREFIX + 'A'.repeat(MAX_TASK_ARGUMENT_CHARS)])).toBeNull();
  });

  it('is recognised even when it is broken, so such a process never becomes a normal window', () => {
    expect(hasTaskArgument(['Dust.exe', '--dust-elevated-task'])).toBe(true);
    expect(hasTaskArgument(['Dust.exe', '--DUST-elevated-task=x'])).toBe(true);
    expect(hasTaskArgument(['Dust.exe', '--dust-elevated'])).toBe(false);
  });

  it('takes as many items as fit and leaves out what cannot be sent', () => {
    const long = Array.from({ length: 100 }, (_, i) => ({
      ruleId: 'error-reports',
      path: `C:\\ProgramData\\${'x'.repeat(400)}${i}`,
    }));
    const fitting = itemsThatFit(long);
    expect(fitting.length).toBeGreaterThan(10);
    expect(fitting.length).toBeLessThan(100);
    expect(encodeTaskArgument({ ...ids, kind: 'clean-machine-items', items: fitting })).not.toBeNull();
    expect(itemsThatFit([{ ruleId: 'x', path: '\\\\server\\x\\y' }, long[0]!])).toEqual([long[0]]);
  });
});

describe('answers from the pipe', () => {
  const result: MachineItemResult = {
    index: 0,
    status: 'done',
    deletedBytes: 5,
    skippedLocked: 0,
    errorCount: 0,
    keptRecent: 1,
    folderKept: true,
    code: null,
  };
  const line = (message: Parameters<typeof encodeMessage>[1], nonce = ids.nonce) =>
    encodeMessage(nonce, message).trim();

  it('are read when they belong to the task', () => {
    expect(parseMessage(line({ type: 'item', result }), clean())).toEqual({ type: 'item', result });
    expect(parseMessage(line({ type: 'startup', ok: false, reason: 'protected' }), toggle)).toEqual({
      type: 'startup',
      ok: false,
      reason: 'protected',
    });
    expect(parseMessage(line({ type: 'done' }), toggle)).toEqual({ type: 'done' });
  });

  it.each([
    'CONTAINED-DELETE-UNAVAILABLE',
    'VOLUME-UNAVAILABLE',
    'NOT-A-LOCAL-PATH',
    'CHANGED',
    'HOLD-NOT-CONTAINED',
    'NT-C0000022',
    'ELINK',
  ])('may carry the code %s', (code) => {
    const failed = { ...result, status: 'failed' as const, errorCount: 1, code };
    expect(parseMessage(line({ type: 'item', result: failed }), clean())).toEqual({ type: 'item', result: failed });
  });

  it('are refused when anything is off', () => {
    const item = (patch: object) => line({ type: 'item', result: { ...result, ...patch } });
    const refused = [
      'garbage',
      'null',
      '[]',
      line({ type: 'done' }, 'c'.repeat(32)),
      item({ index: 1 }),
      item({ index: -1 }),
      item({ status: 'deleted' }),
      item({ deletedBytes: -1 }),
      item({ deletedBytes: 1.5 }),
      item({ deletedBytes: '5' }),
      item({ code: '<b>text</b>' }),
      item({ extra: true }),
      line({ type: 'startup', ok: true }),
      JSON.stringify({ v: 1, nonce: ids.nonce, type: 'done', extra: 1 }),
    ];
    for (const text of refused) expect(parseMessage(text, clean())).toBeNull();
    expect(parseMessage(line({ type: 'item', result }), toggle)).toBeNull();
    expect(
      parseMessage(JSON.stringify({ v: 1, nonce: ids.nonce, type: 'startup', ok: false, reason: 'because' }), toggle),
    ).toBeNull();
  });
});
