import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ScanSession } from '../src/scanner/session';
import { createNodeFsProbe } from '../src/rules/probe';
import type { RuleEnv } from '../src/rules/paths';
import type { RuleContext } from '../src/rules/types';
import type { InstalledApp } from '../src/system/installed-apps';
import type { Fixture } from './fixtures';

/** A made-up user profile laid out like a real one. */
export function profileEnv(fixture: Fixture): RuleEnv {
  return {
    temp: fixture.dir('user/AppData/Local/Temp'),
    localAppData: fixture.dir('user/AppData/Local'),
    appData: fixture.dir('user/AppData/Roaming'),
    userProfile: fixture.dir('user'),
    windowsDir: fixture.dir('Windows'),
    programData: fixture.dir('ProgramData'),
  };
}

export async function scannedContext(fixture: Fixture, apps?: InstalledApp[]): Promise<RuleContext> {
  const result = await new ScanSession({ root: fixture.root, pool: false, mft: false }).start();
  return {
    root: result.root,
    tree: result.tree,
    markers: result.markers,
    notableFiles: result.notableFiles,
    probe: createNodeFsProbe(),
    installs: apps === undefined ? undefined : { apps, trusted: true },
  };
}

const hex = (value: string): Buffer => Buffer.from(value, 'hex');
/** Names like the ones made by hashing: `digits` characters, different for every seed. */
export function hashName(seed: number, digits = 40): string {
  let out = '';
  for (let value = seed + 1; out.length < digits; value = (value * 48271) % 2147483647) out += value.toString(16);
  return out.slice(0, digits);
}

export function put(fixture: Fixture, rel: string, content: string | Buffer, ageDays = 0): string {
  const path = join(fixture.root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  const at = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(path, at, at);
  return path;
}

/** The layouts below have the file names and first bytes of the real formats. */
export const layouts = {
  blockCache(fixture: Fixture, rel: string): void {
    put(fixture, `${rel}/index`, Buffer.concat([hex('c3ca03c1'), Buffer.alloc(60)]));
    put(fixture, `${rel}/data_0`, Buffer.concat([hex('c3ca04c1'), Buffer.alloc(60)]));
    put(fixture, `${rel}/data_1`, 'x');
    // A web cache holds pictures too. Here that says nothing against it.
    put(fixture, `${rel}/f_000001`, hex('ffd8ffe000104a464946'));
  },
  entryCache(fixture: Fixture, rel: string): void {
    put(fixture, `${rel}/index`, hex('305c72a71b6dfbfc0900000000000000'));
    put(fixture, `${rel}/index-dir/the-real-index`, 'x');
    put(fixture, `${rel}/${hashName(1, 16)}_0`, 'script');
  },
  hashedEntries(fixture: Fixture, rel: string): void {
    put(fixture, `${rel}/index`, 'x');
    for (let i = 0; i < 4; i += 1) put(fixture, `${rel}/entries/${hashName(i).toUpperCase()}`, 'page');
  },
  hashedStore(fixture: Fixture, rel: string, content: string | Buffer = 'x'): void {
    for (let i = 0; i < 4; i += 1) {
      const name = hashName(i, 64);
      put(fixture, `${rel}/${name.slice(0, 2)}/${name.slice(2, 4)}/${name.slice(4)}`, content);
    }
  },
  tagged(fixture: Fixture, rel: string): void {
    put(fixture, `${rel}/CACHEDIR.TAG`, 'Signature: 8a477f597d28d172789f06886806bc55\n');
    put(fixture, `${rel}/v1/data/entry`, 'x');
  },
  dumps(fixture: Fixture, rel: string, ageDays = 30): void {
    put(fixture, `${rel}/a.dmp`, 'MDMP\x93\xa7', ageDays);
  },
} satisfies Record<string, (fixture: Fixture, rel: string) => void>;

/** A web engine's profile: caches beside the data that must never be touched. Answers with the caches. */
export function chromiumProfile(fixture: Fixture, rel: string): string[] {
  layouts.blockCache(fixture, `${rel}/Cache/Cache_Data`);
  layouts.entryCache(fixture, `${rel}/Code Cache/js`);
  layouts.blockCache(fixture, `${rel}/GPUCache`);
  // Offline sites keep files in the cache format, and sign-ins and drafts live in the databases.
  layouts.entryCache(fixture, `${rel}/Service Worker/CacheStorage/${hashName(7)}/${hashName(8, 8)}`);
  put(fixture, `${rel}/Network/Cookies`, 'secret');
  put(fixture, `${rel}/History`, 'secret');
  put(fixture, `${rel}/Login Data`, 'secret');
  put(fixture, `${rel}/Local Storage/leveldb/000003.log`, 'secret');
  put(fixture, `${rel}/IndexedDB/site/000003.log`, 'secret');
  return ['Cache/Cache_Data', 'Code Cache', 'GPUCache'].map((name) => join(fixture.root, rel, name));
}
