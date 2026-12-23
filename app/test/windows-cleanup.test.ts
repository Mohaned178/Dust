import { describe, expect, it, vi } from 'vitest';
import { cleanWithWindows, HANDLERS, supportedParts } from '../src/main/elevated/windows-cleanup';
import type { WindowsCleanupTools } from '../src/main/elevated/windows-cleanup';
import { createWindowsCleanup } from '../src/main/host/windows-cleanup';

// Disk Cleanup is always replaced here, and so is the registry.

const OTHERS = ['DownloadsFolder', 'Recycle Bin', 'Temporary Files', 'Windows ESD installation files'];

function fakeWindows(overrides: Partial<WindowsCleanupTools> = {}) {
  const registry = new Map(
    [...Object.values(HANDLERS).flat(), ...OTHERS].map((name) => [name, new Map<string, number>()]),
  );
  /** What Disk Cleanup would clean, by looking at the registry the way it does. */
  const cleaned: string[][] = [];
  const tools: WindowsCleanupTools = {
    handlers: () => [...registry.keys()],
    read: (handler, name) => registry.get(handler)?.get(name) ?? null,
    write: (handler, name, value) => void registry.get(handler)!.set(name, value),
    clear: (handler, name) => void registry.get(handler)!.delete(name),
    restartNeeded: () => false,
    available: () => true,
    run: vi.fn(async (slot: number) => {
      cleaned.push([...registry].filter(([, values]) => values.get(`StateFlags${slot}`) === 2).map(([name]) => name));
      return 0;
    }),
    cleanComponents: vi.fn(async () => 0),
    ...overrides,
  };
  const leftOver = () => [...registry.values()].reduce((sum, values) => sum + values.size, 0);
  return { registry, cleaned, tools, leftOver };
}

describe('cleaning with Disk Cleanup', () => {
  it('selects only the handlers of the chosen parts and takes the settings back', async () => {
    const { tools, cleaned, leftOver } = fakeWindows();
    expect(await cleanWithWindows(['updates', 'previous-windows'], tools)).toEqual({ ok: true });
    expect(cleaned).toEqual([[...HANDLERS.updates, ...HANDLERS['previous-windows']]]);
    expect(leftOver()).toBe(0);
  });

  it('uses DISM for replaced system files, only when updates were picked and Disk Cleanup went well', async () => {
    const drivers = fakeWindows();
    await cleanWithWindows(['drivers'], drivers.tools);
    expect(drivers.tools.cleanComponents).not.toHaveBeenCalled();
    const restart = fakeWindows({ cleanComponents: vi.fn(async () => 3010) });
    expect(await cleanWithWindows(['updates'], restart.tools)).toEqual({ ok: true });
    expect(restart.tools.cleanComponents).toHaveBeenCalledOnce();
    const broken = fakeWindows({ cleanComponents: async () => 87 });
    expect(await cleanWithWindows(['updates'], broken.tools)).toEqual({ ok: false, reason: 'stopped' });
    const early = fakeWindows({ run: async () => 1 });
    await cleanWithWindows(['updates'], early.tools);
    expect(early.tools.cleanComponents).not.toHaveBeenCalled();
  });

  it('can never select personal files or what a reset needs', () => {
    const all = Object.values(HANDLERS).flat();
    expect(all.filter((name) => /download(s|ed)|recycle|esd|temporary files|thumbnail/i.test(name))).toEqual([]);
  });

  it('never uses settings that somebody else saved', async () => {
    const { registry, tools, cleaned } = fakeWindows();
    registry.get('DownloadsFolder')!.set('StateFlags7310', 2);
    expect(await cleanWithWindows(['drivers'], tools)).toEqual({ ok: true });
    expect(tools.run).toHaveBeenCalledExactlyOnceWith(7311);
    expect(cleaned).toEqual([HANDLERS.drivers]);
    expect(registry.get('DownloadsFolder')!.get('StateFlags7310')).toBe(2);
  });

  it('does not start when the settings are not exactly as written', async () => {
    const changed = fakeWindows();
    const { read } = changed.tools;
    changed.tools.read = (handler, name) => {
      const value = read(handler, name);
      return handler === 'DownloadsFolder' && value === 0 ? 2 : value;
    };
    expect(await cleanWithWindows(['updates'], changed.tools)).toEqual({ ok: false, reason: 'failed' });
    expect(changed.tools.run).not.toHaveBeenCalled();
    expect(changed.leftOver()).toBe(0);

    const refused = fakeWindows();
    const { write } = refused.tools;
    refused.tools.write = (handler, name, value) => {
      if (handler === 'Recycle Bin') throw new Error('Access is denied');
      write(handler, name, value);
    };
    expect(await cleanWithWindows(['updates'], refused.tools)).toEqual({ ok: false, reason: 'failed' });
    expect(refused.tools.run).not.toHaveBeenCalled();
    expect(refused.leftOver()).toBe(0);
  });

  it('waits for a restart, and tells an early end from a failed start', async () => {
    const restart = fakeWindows({ restartNeeded: () => true });
    expect(await cleanWithWindows(['updates'], restart.tools)).toEqual({ ok: false, reason: 'restart-needed' });
    expect(restart.tools.run).not.toHaveBeenCalled();
    const early = fakeWindows({ run: async () => 1 });
    expect(await cleanWithWindows(['updates'], early.tools)).toEqual({ ok: false, reason: 'stopped' });
    expect(early.leftOver()).toBe(0);
    const missing = fakeWindows({ run: async () => null });
    expect(await cleanWithWindows(['updates'], missing.tools)).toEqual({ ok: false, reason: 'failed' });
    expect(supportedParts(fakeWindows({ available: () => false }).tools)).toEqual([]);
  });
});

describe('the Windows clean-up service', () => {
  it('offers an earlier Windows only when there is one, and measures what was freed', async () => {
    const { tools } = fakeWindows();
    let free = 100;
    const clean = vi.fn(async () => {
      free = 350;
      return { ok: true } as const;
    });
    const seen: string[] = [];
    const make = (old: boolean) =>
      createWindowsCleanup({
        windowsDir: 'C:\\Windows',
        clean,
        tools,
        freeBytes: () => free,
        exists: (path) => (seen.push(path), old),
      });
    expect(make(false).state()).toMatchObject({ root: 'C:\\', parts: ['updates', 'drivers'], running: false });
    expect(seen).toContain('C:\\Windows.old');

    const service = make(true);
    expect(service.state().parts).toEqual(['updates', 'drivers', 'previous-windows']);
    const refused = { ok: false, reason: 'unavailable', freedBytes: 0 };
    expect(await service.run([])).toEqual(refused);
    expect(await service.run(['updates', 'DownloadsFolder'])).toEqual(refused);
    expect(clean).not.toHaveBeenCalled();

    const first = service.run(['drivers']);
    expect(service.state().running).toBe(true);
    expect(await service.run(['updates'])).toMatchObject({ ok: false, reason: 'busy' });
    expect(await first).toEqual({ ok: true, freedBytes: 250 });
    expect(service.state()).toMatchObject({ running: false, last: { ok: true, freedBytes: 250 } });
    expect(clean).toHaveBeenCalledExactlyOnceWith(['drivers']);
  });
});
