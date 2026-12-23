import { lstatSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import { SYSTEM_TEMP_RULE_ID, TEMP_KEEP_NEWER_THAN_MS, actionForRule } from '../../cleaner/action';
import { canonicalizePath, gradeTempLocation, tempRootKeys } from '../../cleaner/guard';
import type { GuardOptions } from '../../cleaner/guard';
import { isOldEntry } from '../../cleaner/old-children';
import type { ActionGrade, FsProbe, Rule, RuleContext, RuleMatch } from '../types';
import type { RuleEnv } from '../paths';
import { ruleRecovery } from '../recovery';

type TempEnv = Pick<RuleEnv, 'temp' | 'windowsDir'> & Partial<RuleEnv>;

export interface SystemTempOptions {
  now?: () => number;
  /** More protected places, or fixture ones, for the check of a custom Temp folder. */
  guard?: GuardOptions;
}

interface Candidate {
  path: string;
  grade: ActionGrade;
  evidence: string;
  adminRequired: boolean;
}

const EVIDENCE_NOTE = 'only items nothing has changed for 24 hours; newer ones and the folder itself stay';

/** Looking at tens of thousands of entries is split up, so the window keeps responding. */
const YIELD_EVERY = 250;

/** During a scan the rule runs every few seconds; what is directly in the folder is read again after a minute. */
const LISTING_TTL_MS = 60_000;

export function systemTempRule(env: TempEnv, options: SystemTempOptions = {}): Rule {
  const now = options.now ?? Date.now;
  const guard: GuardOptions = {
    systemRoot: env.windowsDir || undefined,
    programData: env.programData || undefined,
    userProfile: env.userProfile || undefined,
    localAppData: env.localAppData || undefined,
    ...options.guard,
  };

  function candidates(): Candidate[] {
    const found: Candidate[] = [];
    const windowsTemp = env.windowsDir ? resolveFolder(join(env.windowsDir, 'Temp')) : null;
    if (windowsTemp !== null) {
      const evidence = 'Windows Temp directory';
      found.push({ path: windowsTemp, grade: 'safe', evidence, adminRequired: true });
    }
    const userTemp = resolveFolder(env.temp);
    if (userTemp !== null && userTemp.toLowerCase() !== windowsTemp?.toLowerCase()) {
      const grade = gradeTempLocation(userTemp, guard);
      const evidence = grade === 'review' ? 'TEMP directory in a custom place' : 'User TEMP directory';
      if (grade !== null) found.push({ path: userTemp, grade, evidence, adminRequired: false });
    }
    return found;
  }

  return {
    id: SYSTEM_TEMP_RULE_ID,
    category: 'temp',
    title: 'System temporary files',
    action: actionForRule(SYSTEM_TEMP_RULE_ID),
    async match(ctx: RuleContext): Promise<RuleMatch[]> {
      const matches: RuleMatch[] = [];
      for (const { path, grade, evidence, adminRequired } of candidates()) {
        if (!ctx.probe.exists(path)) continue;
        const bytes = await oldBytes(path, ctx, now, guard);
        const base = {
          path,
          grade,
          recovery: ruleRecovery(SYSTEM_TEMP_RULE_ID),
          ...(adminRequired ? { adminRequired } : {}),
        };
        if (bytes === null) {
          // Standard users may not list Windows' own Temp folder. It is still offered, for the administrator step,
          // with no size claimed.
          if (adminRequired) {
            matches.push({ ...base, bytes: 0, evidence: `${evidence}: its size is only visible to administrators` });
          }
        } else if (bytes > 0) {
          matches.push({ ...base, bytes, evidence: `${evidence}: ${EVIDENCE_NOTE}` });
        }
      }
      return matches;
    },
  };
}

/**
 * The real, long path of a Temp folder, as the scan names it. Null when it is missing, not a full drive path, not a
 * folder, or reached through a link: 8.3 short names are resolved, links are not followed.
 */
function resolveFolder(raw: string): string | null {
  const path = canonicalizePath(raw.trim());
  if (!/^[a-z]:[\\/]./i.test(path)) return null;
  try {
    const parts = path.split('\\');
    for (let end = 2; end <= parts.length; end += 1) {
      const stat = lstatSync(parts.slice(0, end).join('\\'));
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    }
    return canonicalizePath(realpathSync.native(path));
  } catch {
    return null;
  }
}

interface DirectChild {
  name: string;
  path: string;
  stat: Stats;
}

const listings = new WeakMap<FsProbe, Map<string, { at: number; children: Promise<DirectChild[] | null> }>>();

function directChildren(path: string, probe: FsProbe): Promise<DirectChild[] | null> {
  let perProbe = listings.get(probe);
  if (perProbe === undefined) {
    perProbe = new Map();
    listings.set(probe, perProbe);
  }
  const key = path.toLowerCase();
  const cached = perProbe.get(key);
  const at = Date.now();
  if (cached !== undefined && at >= cached.at && at - cached.at < LISTING_TTL_MS) return cached.children;
  const children = readDirectChildren(path, probe);
  perProbe.set(key, { at, children });
  return children;
}

async function readDirectChildren(path: string, probe: FsProbe): Promise<DirectChild[] | null> {
  let names: string[];
  try {
    names = probe.listDirectory(path).map((entry) => entry.name);
  } catch {
    return null;
  }
  const pause = createPause();
  const children: DirectChild[] = [];
  for (const name of names) {
    await pause();
    const childPath = join(path, name);
    const stat = probe.stat(childPath);
    if (stat !== null) children.push({ name, path: childPath, stat });
  }
  return children;
}

/**
 * An estimate of what cleaning would delete, or null when the folder cannot be listed. The delete decides again from
 * the disk. For a folder the scan already added up, its size and newest modified time are used; the scan does not
 * record created times, so the estimate can be a little high.
 */
async function oldBytes(
  path: string,
  ctx: RuleContext,
  now: () => number,
  guard: GuardOptions,
): Promise<number | null> {
  const children = await directChildren(path, ctx.probe);
  if (children === null) return null;
  const tempRoots = tempRootKeys(guard);
  const at = now();
  const isOld = (stat: Stats): boolean => isOldEntry(stat, at, TEMP_KEEP_NEWER_THAN_MS);
  // Without a scan there are no folder sizes to use, so the folders are read here. While a scan is still running, a
  // folder it has not finished counts as nothing yet.
  const node = ctx.tree.get(path);
  const walkFolders = ctx.tree.size() === 0 || (node?.complete === true && node.children.length === 0);
  const pause = createPause();

  const walk = async (folder: string): Promise<number | null> => {
    let names: string[];
    try {
      names = ctx.probe.listDirectory(folder).map((entry) => entry.name);
    } catch {
      return null;
    }
    let bytes = 0;
    for (const name of names) {
      await pause();
      const child = join(folder, name);
      const stat = ctx.probe.stat(child);
      if (stat === null || !isOld(stat)) return null;
      if (stat.isSymbolicLink()) continue;
      const childBytes = stat.isDirectory() ? await walk(child) : stat.size;
      if (childBytes === null) return null;
      bytes += childBytes;
    }
    return bytes;
  };

  let total = 0;
  for (const { path: childPath, stat } of children) {
    if (stat.isSymbolicLink() || !isOld(stat)) continue;
    if (!stat.isDirectory()) {
      total += stat.size;
      continue;
    }
    const key = childPath.toLowerCase();
    if (tempRoots.some((temp) => temp === key || temp.startsWith(`${key}\\`))) continue;
    const child = ctx.tree.get(childPath);
    if (child?.complete === true) {
      const unread = child.partial || child.errorCount > 0;
      if (!unread && at - child.newestMtimeMs >= TEMP_KEEP_NEWER_THAN_MS) total += child.bytes;
    } else if (walkFolders) {
      total += (await walk(childPath)) ?? 0;
    }
  }
  return total;
}

function createPause(): () => Promise<void> {
  let count = 0;
  return async () => {
    count += 1;
    if (count % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };
}
