import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { RunSource, RunValue, StartupSource } from './types';
import { RUN_SOURCES, STARTUP_SOURCES } from './types';
import { readRegistryValues, registryValueToString } from '../system/win-registry';
import type { RegistryValue } from '../system/win-registry';
import { deleteRegistryValue, writeRegistryValue } from '../system/win-registry-write';

export const RUN_REGISTRY_KEYS: Record<RunSource, string> = {
  'hkcu-run': 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  'hklm-run': 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  'hklm-run-wow64': 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run',
};

export const BACKUP_REGISTRY_KEYS: Record<RunSource, string> = {
  'hkcu-run': 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run-Dust-Disabled',
  'hklm-run': 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run-Dust-Disabled',
  'hklm-run-wow64': 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run-Dust-Disabled',
};

const APPROVED_REGISTRY_KEYS: Record<StartupSource, string> = {
  'hkcu-run': 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  'hklm-run': 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  'hklm-run-wow64': 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32',
  'startup-folder-user':
    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder',
  'startup-folder-common':
    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder',
};

export interface RegistrySnapshot {
  run: Record<RunSource, RunValue[]>;
  backups: Array<{ source: RunSource; raw: string }>;
  windowsDisabled: Record<StartupSource, string[]>;
}

export interface RegistryStore {
  readSnapshot(): Promise<RegistrySnapshot>;
  readRunValue(source: RunSource, name: string): Promise<string | null>;
  writeRunValue(source: RunSource, name: string, command: string): Promise<void>;
  deleteRunValue(source: RunSource, name: string): Promise<void>;
  readBackupValue(source: RunSource, id: string): Promise<string | null>;
  writeBackupValue(source: RunSource, id: string, raw: string): Promise<void>;
  deleteBackupValue(source: RunSource, id: string): Promise<void>;
  writeApprovedEnabled(source: StartupSource, name: string): Promise<void>;
  /** Turns an entry off the way Task Manager does. Without it, shortcuts are moved to the backup folder instead. */
  writeApprovedDisabled?(source: StartupSource, name: string, at: number): Promise<void>;
  /** Forget what was read: something outside this store changed the registry. */
  invalidate?(): void;
}

/** The value Task Manager writes for a disabled entry: 3, then the time it was turned off as a FILETIME. */
export function approvedDisabledValue(at: number): Buffer {
  const value = Buffer.alloc(12);
  value.writeUInt32LE(3, 0);
  value.writeBigUInt64LE(BigInt(Math.max(0, Math.trunc(at)) + 11_644_473_600_000) * 10_000n, 4);
  return value;
}

const APPROVED_ENABLED_VALUE = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

const QUERY_TIMEOUT_MS = 20_000;
const SNAPSHOT_TTL_MS = 30_000;

export const READ_SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  'function Read-Run([string]$path) {',
  '  $props = Get-ItemProperty -Path $path',
  '  if ($null -eq $props) { return @() }',
  "  $skip = @('PSPath','PSParentPath','PSChildName','PSDrive','PSProvider')",
  '  $items = @()',
  '  foreach ($p in $props.PSObject.Properties) {',
  '    if ($skip -contains $p.Name) { continue }',
  '    $items += [pscustomobject]@{ name = [string]$p.Name; command = [string]$p.Value }',
  '  }',
  '  return @($items)',
  '}',
  'function Read-Approved([string]$path) {',
  '  $props = Get-ItemProperty -Path $path',
  '  if ($null -eq $props) { return @() }',
  "  $skip = @('PSPath','PSParentPath','PSChildName','PSDrive','PSProvider')",
  '  $names = @()',
  '  foreach ($p in $props.PSObject.Properties) {',
  '    if ($skip -contains $p.Name) { continue }',
  '    $value = $p.Value',
  '    if ($value -is [byte[]] -and $value.Length -gt 0 -and ($value[0] % 2) -eq 1) { $names += [string]$p.Name }',
  '  }',
  '  return @($names)',
  '}',
  'function Read-Backup([string]$path) {',
  '  $items = Read-Run $path',
  '  $raw = @()',
  '  foreach ($item in @($items)) { $raw += [string]$item.command }',
  '  return @($raw)',
  '}',
  '$result = [pscustomobject]@{',
  '  run = [pscustomobject]@{',
  `    'hkcu-run' = Read-Run '${RUN_REGISTRY_KEYS['hkcu-run']}'`,
  `    'hklm-run' = Read-Run '${RUN_REGISTRY_KEYS['hklm-run']}'`,
  `    'hklm-run-wow64' = Read-Run '${RUN_REGISTRY_KEYS['hklm-run-wow64']}'`,
  '  }',
  '  backups = [pscustomobject]@{',
  `    'hkcu-run' = Read-Backup '${BACKUP_REGISTRY_KEYS['hkcu-run']}'`,
  `    'hklm-run' = Read-Backup '${BACKUP_REGISTRY_KEYS['hklm-run']}'`,
  `    'hklm-run-wow64' = Read-Backup '${BACKUP_REGISTRY_KEYS['hklm-run-wow64']}'`,
  '  }',
  '  windowsDisabled = [pscustomobject]@{',
  ...STARTUP_SOURCES.map((source) => `    '${source}' = Read-Approved '${APPROVED_REGISTRY_KEYS[source]}'`),
  '  }',
  '}',
  'ConvertTo-Json -InputObject $result -Compress -Depth 5',
].join('\n');

const READ_VALUE_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$value = $null',
  'if (Test-Path -LiteralPath $env:DUST_STARTUP_KEY) {',
  '  $props = Get-ItemProperty -Path $env:DUST_STARTUP_KEY',
  '  if ($null -ne $props -and ($props.PSObject.Properties.Name -contains $env:DUST_STARTUP_NAME)) {',
  '    $value = [string]$props.$($env:DUST_STARTUP_NAME)',
  '  }',
  '}',
  'ConvertTo-Json -InputObject @{ value = $value } -Compress',
].join('\n');

const WRITE_VALUE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'if (-not (Test-Path -LiteralPath $env:DUST_STARTUP_KEY)) { New-Item -Path $env:DUST_STARTUP_KEY -Force | Out-Null }',
  'Set-ItemProperty -Path $env:DUST_STARTUP_KEY -Name $env:DUST_STARTUP_NAME -Value $env:DUST_STARTUP_COMMAND -Type String',
].join('\n');

const DELETE_VALUE_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  'Remove-ItemProperty -Path $env:DUST_STARTUP_KEY -Name $env:DUST_STARTUP_NAME',
].join('\n');

const WRITE_APPROVED_ENABLED_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'if (-not (Test-Path -LiteralPath $env:DUST_STARTUP_KEY)) { New-Item -Path $env:DUST_STARTUP_KEY -Force | Out-Null }',
  'Set-ItemProperty -Path $env:DUST_STARTUP_KEY -Name $env:DUST_STARTUP_NAME -Value ([byte[]](0x02,0,0,0,0,0,0,0,0,0,0,0)) -Type Binary',
].join('\n');

function powershellExecutable(): string {
  const candidate =
    process.platform === 'win32' && process.env.SystemRoot
      ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
      : 'powershell.exe';
  return existsSync(candidate) ? candidate : 'powershell.exe';
}

function runPowerShell(script: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      powershellExecutable(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        timeout: QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, ...env },
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

const PROVIDER_PROPERTIES = new Set(['pspath', 'psparentpath', 'pspchildname', 'psdrive', 'psprovider']);

function splitKey(key: string): [hive: 'HKLM' | 'HKCU', path: string] {
  const match = /^(HKLM|HKCU):\\(.*)$/.exec(key);
  if (match === null) throw new Error(`Unsupported registry key ${key}`);
  return [match[1] as 'HKLM' | 'HKCU', match[2] ?? ''];
}

function readNativeValues(key: string): Array<[string, RegistryValue]> {
  const values = readRegistryValues(...splitKey(key));
  if (values === null) return [];
  return [...values]
    .filter(([name]) => !PROVIDER_PROPERTIES.has(name.toLowerCase()))
    .map(([name, value]) => [name.length === 0 ? '(default)' : name, value]);
}

export function readNativeRegistrySnapshot(): RegistrySnapshot {
  const run = {} as Record<RunSource, RunValue[]>;
  const backups: Array<{ source: RunSource; raw: string }> = [];
  for (const source of RUN_SOURCES) {
    run[source] = readNativeValues(RUN_REGISTRY_KEYS[source]).map(([name, value]) => ({
      name,
      command: registryValueToString(value),
    }));
    for (const [, value] of readNativeValues(BACKUP_REGISTRY_KEYS[source])) {
      backups.push({ source, raw: registryValueToString(value) });
    }
  }
  const windowsDisabled = {} as Record<StartupSource, string[]>;
  for (const source of STARTUP_SOURCES) {
    windowsDisabled[source] = readNativeValues(APPROVED_REGISTRY_KEYS[source])
      .filter(([, value]) => value.type === 'binary' && (value.value as Buffer)[0]! % 2 === 1)
      .map(([name]) => name);
  }
  return { run, backups, windowsDisabled };
}

function asArray<T>(value: unknown): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? (value as T[]) : [value as T];
}

function parseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseRunValues(value: unknown): RunValue[] {
  return asArray<Record<string, unknown>>(value)
    .map((entry) => ({
      name: typeof entry?.name === 'string' ? entry.name : '',
      command: typeof entry?.command === 'string' ? entry.command : '',
    }))
    .filter((entry) => entry.name.length > 0);
}

function parseNameList(value: unknown): string[] {
  return asArray<unknown>(value).filter((entry): entry is string => typeof entry === 'string');
}

export function parseRegistrySnapshot(raw: string): RegistrySnapshot | null {
  const parsed = parseJson(raw) as Record<string, unknown> | null;
  if (parsed === null || typeof parsed !== 'object') return null;
  const run = (parsed.run ?? {}) as Record<string, unknown>;
  const backups = (parsed.backups ?? {}) as Record<string, unknown>;
  const windowsDisabled = (parsed.windowsDisabled ?? {}) as Record<string, unknown>;

  const runRecord = {} as Record<RunSource, RunValue[]>;
  for (const source of RUN_SOURCES) runRecord[source] = parseRunValues(run[source]);

  const backupEntries: Array<{ source: RunSource; raw: string }> = [];
  for (const source of RUN_SOURCES) {
    for (const rawValue of parseNameList(backups[source])) {
      backupEntries.push({ source, raw: rawValue });
    }
  }

  const disabledRecord = {} as Record<StartupSource, string[]>;
  for (const source of STARTUP_SOURCES) disabledRecord[source] = parseNameList(windowsDisabled[source]);

  return { run: runRecord, backups: backupEntries, windowsDisabled: disabledRecord };
}

export function createPowerShellRegistryStore(): RegistryStore {
  let snapshotCache: { at: number; snapshot: RegistrySnapshot } | null = null;
  let snapshotInFlight: Promise<RegistrySnapshot> | null = null;

  function invalidate(): void {
    snapshotCache = null;
  }

  async function loadSnapshot(): Promise<RegistrySnapshot> {
    try {
      return readNativeRegistrySnapshot();
    } catch {
      // Falls through to the PowerShell read.
    }
    const raw = await runPowerShell(READ_SNAPSHOT_SCRIPT);
    const snapshot = parseRegistrySnapshot(raw);
    if (snapshot === null) throw new Error('Could not read startup entries');
    return snapshot;
  }

  async function readValue(key: string, name: string): Promise<string | null> {
    const raw = await runPowerShell(READ_VALUE_SCRIPT, {
      DUST_STARTUP_KEY: key,
      DUST_STARTUP_NAME: name,
    });
    const parsed = parseJson(raw) as { value?: unknown } | null;
    if (parsed === null || parsed.value === null || parsed.value === undefined) return null;
    return typeof parsed.value === 'string' ? parsed.value : String(parsed.value);
  }

  async function writeValue(key: string, name: string, command: string): Promise<void> {
    await runPowerShell(WRITE_VALUE_SCRIPT, {
      DUST_STARTUP_KEY: key,
      DUST_STARTUP_NAME: name,
      DUST_STARTUP_COMMAND: command,
    });
    invalidate();
  }

  return {
    async readSnapshot() {
      if (snapshotCache !== null && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) {
        return snapshotCache.snapshot;
      }
      if (snapshotInFlight !== null) return snapshotInFlight;
      const pending = loadSnapshot();
      snapshotInFlight = pending;
      try {
        const snapshot = await pending;
        snapshotCache = { at: Date.now(), snapshot };
        return snapshot;
      } finally {
        snapshotInFlight = null;
      }
    },
    readRunValue: (source, name) => readValue(RUN_REGISTRY_KEYS[source], name),
    writeRunValue: (source, name, command) => writeValue(RUN_REGISTRY_KEYS[source], name, command),
    deleteRunValue: (source, name) => writeDelete(RUN_REGISTRY_KEYS[source], name),
    readBackupValue: (source, id) => readValue(BACKUP_REGISTRY_KEYS[source], id),
    writeBackupValue: (source, id, raw) => writeValue(BACKUP_REGISTRY_KEYS[source], id, raw),
    deleteBackupValue: (source, id) => writeDelete(BACKUP_REGISTRY_KEYS[source], id),
    writeApprovedEnabled: async (source, name) => {
      await runPowerShell(WRITE_APPROVED_ENABLED_SCRIPT, {
        DUST_STARTUP_KEY: APPROVED_REGISTRY_KEYS[source],
        DUST_STARTUP_NAME: name,
      });
      invalidate();
    },
    writeApprovedDisabled: async (source, name, at) => {
      writeRegistryValue(...splitKey(APPROVED_REGISTRY_KEYS[source]), name, approvedDisabledValue(at));
      invalidate();
    },
    invalidate,
  };

  async function writeDelete(key: string, name: string): Promise<void> {
    await runPowerShell(DELETE_VALUE_SCRIPT, {
      DUST_STARTUP_KEY: key,
      DUST_STARTUP_NAME: name,
    });
    invalidate();
  }
}

/**
 * The registry side of machine-wide startup entries, for the administrator helper. It starts no other program, and
 * neither reads nor writes anything the signed-in user could have prepared: only HKEY_LOCAL_MACHINE counts here.
 */
export function createMachineRegistryStore(): RegistryStore {
  function machineKey(keys: Partial<Record<StartupSource, string>>, source: StartupSource): ['HKLM', string] {
    const [hive, path] = splitKey(keys[source] ?? '');
    if (hive !== 'HKLM') throw new Error('Only machine-wide startup entries can be changed here');
    return [hive, path];
  }

  function read(keys: Partial<Record<StartupSource, string>>, source: StartupSource, name: string): string | null {
    const values = readRegistryValues(...machineKey(keys, source));
    for (const [key, value] of values ?? []) {
      if (key.toLowerCase() === name.toLowerCase()) return registryValueToString(value);
    }
    return null;
  }

  return {
    async readSnapshot() {
      const all = readNativeRegistrySnapshot();
      return {
        run: { ...all.run, 'hkcu-run': [] },
        backups: all.backups.filter((backup) => backup.source !== 'hkcu-run'),
        windowsDisabled: { ...all.windowsDisabled, 'hkcu-run': [], 'startup-folder-user': [] },
      };
    },
    readRunValue: async (source, name) => read(RUN_REGISTRY_KEYS, source, name),
    writeRunValue: async (source, name, command) =>
      writeRegistryValue(...machineKey(RUN_REGISTRY_KEYS, source), name, command),
    deleteRunValue: async (source, name) => deleteRegistryValue(...machineKey(RUN_REGISTRY_KEYS, source), name),
    readBackupValue: async (source, id) => read(BACKUP_REGISTRY_KEYS, source, id),
    writeBackupValue: async (source, id, raw) =>
      writeRegistryValue(...machineKey(BACKUP_REGISTRY_KEYS, source), id, raw),
    deleteBackupValue: async (source, id) => deleteRegistryValue(...machineKey(BACKUP_REGISTRY_KEYS, source), id),
    writeApprovedEnabled: async (source, name) =>
      writeRegistryValue(...machineKey(APPROVED_REGISTRY_KEYS, source), name, APPROVED_ENABLED_VALUE),
    writeApprovedDisabled: async (source, name, at) =>
      writeRegistryValue(...machineKey(APPROVED_REGISTRY_KEYS, source), name, approvedDisabledValue(at)),
  };
}
