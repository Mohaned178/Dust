import koffi from 'koffi';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { LaunchedProcess } from '../src/index';
import {
  buildCommandLine,
  launchProgram,
  MAX_COMMAND_LINE_CHARS,
  prepareNativeCalls,
  quoteWindowsArgument,
} from '../src/index';

const onWindows = process.platform === 'win32';

/** Splits a command line with the function Windows programs use. */
function splitWithWindows(commandLine: string): string[] {
  const split = koffi
    .load('shell32.dll')
    .func('void * __stdcall CommandLineToArgvW(const char16_t *lpCmdLine, _Out_ int *pNumArgs)');
  const count = [0];
  const list = split(commandLine, count);
  const args = koffi.decode(list, koffi.array('char16_t *', count[0]!)) as string[];
  koffi.load('kernel32.dll').func('void * __stdcall LocalFree(void *hMem)')(list);
  return [...args];
}

describe('quoteWindowsArgument', () => {
  it('leaves plain arguments alone', () => {
    expect(quoteWindowsArgument('--dust-elevated')).toBe('--dust-elevated');
    expect(quoteWindowsArgument('C:\\Dust\\app')).toBe('C:\\Dust\\app');
  });

  it('quotes spaces, empty arguments, quotes and trailing backslashes', () => {
    expect(quoteWindowsArgument('')).toBe('""');
    expect(quoteWindowsArgument('C:\\My Dust')).toBe('"C:\\My Dust"');
    expect(quoteWindowsArgument('C:\\My Dust\\')).toBe('"C:\\My Dust\\\\"');
    expect(quoteWindowsArgument('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArgument('a\\"b')).toBe('"a\\\\\\"b"');
  });

  it('refuses a NUL character, which would cut the command line short', () => {
    expect(() => quoteWindowsArgument('a\0b')).toThrow();
  });

  it.runIf(onWindows)('gives every argument back when Windows splits the line', () => {
    const args = [
      '',
      ' ',
      '\t',
      'plain',
      'two words',
      'C:\\folder\\',
      'C:\\folder with space\\',
      'C:\\folder with space\\\\',
      '"',
      '\\"',
      '\\\\"quoted\\\\" and \\ more\\',
      '" --dust-elevated-task=evil "',
      '%PATH% & calc | more ^ < >',
      'line\nbreak',
      'żółć 掃除',
    ];
    expect(splitWithWindows(`dust.exe ${buildCommandLine(args)}`)).toEqual(['dust.exe', ...args]);
  });
});

// Only the "open" verb is used here. A test must never ask Windows for administrator rights.
describe.runIf(onWindows)('launchProgram without elevation', () => {
  let folder = '';
  let started: LaunchedProcess | null = null;

  beforeAll(() => prepareNativeCalls());

  afterEach(() => {
    started?.close();
    started = null;
    if (folder !== '') rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    folder = '';
  });

  async function exitCodeOf(launched: LaunchedProcess): Promise<number> {
    for (let i = 0; i < 400; i += 1) {
      const code = launched.exitCode();
      if (code !== null) return code;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the program did not finish');
  }

  it('passes the arguments through and reports the exit code', async () => {
    folder = mkdtempSync(join(tmpdir(), 'dust launch '));
    const script = join(folder, 'echo args.cjs');
    const output = join(folder, 'out.json');
    writeFileSync(
      script,
      "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3))); process.exit(7);",
    );
    const args = ['two words', 'C:\\ends with\\', 'a "quote"', ''];
    const result = await launchProgram({
      file: process.execPath,
      args: [script, output, ...args],
      directory: folder,
      elevate: false,
      hidden: true,
    });
    expect(result.status).toBe('started');
    if (result.status !== 'started') return;
    started = result.process;
    expect(started.pid).toBeGreaterThan(0);
    expect(await exitCodeOf(started)).toBe(7);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual(args);
  });

  it('reports the Windows error number when the program does not exist', async () => {
    const result = await launchProgram({
      file: join(tmpdir(), 'dust-no-such-program.exe'),
      args: [],
      directory: tmpdir(),
      elevate: false,
      hidden: true,
    });
    expect(result).toEqual({ status: 'failed', code: 2 });
  });

  it('refuses a command line that Windows would cut off', async () => {
    const result = await launchProgram({
      file: process.execPath,
      args: ['x'.repeat(MAX_COMMAND_LINE_CHARS)],
      directory: tmpdir(),
      elevate: false,
      hidden: true,
    });
    expect(result).toEqual({ status: 'failed', code: 206 });
  });
});
