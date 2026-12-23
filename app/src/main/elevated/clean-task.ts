import { AggregateTree, Cleaner, createInventoryRules, createNodeFsProbe, volumeRootOf } from '@dust/core';
import type { FsProbe, GuardOptions, ItemResult, MachineFolders, Rule, RuleEnv, RuleMatch } from '@dust/core';
import { lstatSync } from 'node:fs';
import type { CleanRefusal, MachineCleanItem, MachineItemResult } from './protocol';

// Runs with administrator rights. The request only says which items the user ticked; it is never trusted to say what
// may be deleted. The helper looks for clean-up items itself, with the normal rules, and deletes a requested item
// only when it found the same one, through the same plan, guard and delete code as every other clean.

export interface MachineCleanDeps {
  /** From Windows itself, never from the request or the environment. */
  folders: MachineFolders;
  createRules?: (env: RuleEnv) => Rule[];
  probe?: FsProbe;
  guard?: GuardOptions;
}

function key(path: string): string {
  return path.replace(/\\+$/, '').toLowerCase();
}

export function isInsideMachineFolder(path: string, folders: MachineFolders): boolean {
  return [folders.windowsDir, folders.programData].some((root) => key(path).startsWith(`${key(root)}\\`));
}

/** True when the path, or any folder on the way to it, is a link or cannot be checked. */
export function passesThroughLink(path: string): boolean {
  const parts = path.split('\\');
  for (let end = 2; end <= parts.length; end += 1) {
    try {
      if (lstatSync(parts.slice(0, end).join('\\')).isSymbolicLink()) return true;
    } catch (error) {
      // Something that is gone is reported as gone by the clean itself.
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }
  return false;
}

/** Nothing here belongs to one user, so the places of a user are left empty and their rules find nothing. */
function machineRules(folders: MachineFolders, create: MachineCleanDeps['createRules']): Rule[] {
  const env: RuleEnv = {
    temp: '',
    localAppData: '',
    appData: '',
    userProfile: '',
    windowsDir: folders.windowsDir,
    programData: folders.programData,
  };
  // The default way to look into the Recycle Bin starts another program, which the helper never does.
  const emptyBin = { fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null };
  const rules = create?.(env) ?? createInventoryRules(env, { recycleBin: { enumerate: () => emptyBin } });
  return rules.filter((rule) => rule.action.kind === 'delete-path');
}

function refused(index: number, code: CleanRefusal): MachineItemResult {
  return {
    index,
    status: 'failed',
    deletedBytes: 0,
    skippedLocked: 0,
    errorCount: 1,
    keptRecent: 0,
    folderKept: false,
    code,
  };
}

function toResult(index: number, item: ItemResult): MachineItemResult {
  // Only one code is sent back, and why something was left alone matters more than what else failed.
  const first = item.errors.find((error) => error.code === 'MANAGED') ?? item.errors[0];
  const code = (first?.code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '-')
    .slice(0, 40);
  return {
    index,
    status: item.status,
    deletedBytes: item.deletedBytes,
    skippedLocked: item.skippedLocked,
    errorCount: item.errors.length,
    keptRecent: item.keptRecent ?? 0,
    folderKept: item.folderKept === true,
    code: code === '' ? null : code,
  };
}

export async function cleanMachineItems(
  items: readonly MachineCleanItem[],
  deps: MachineCleanDeps,
  onResult: (result: MachineItemResult) => void,
): Promise<void> {
  const { folders } = deps;
  const rules = machineRules(folders, deps.createRules);
  const idOf = (ruleId: string, path: string): string => `${ruleId}\0${key(path)}`;

  /** Requested items without a result yet, and what is known about why. */
  const waiting = new Map<string, number>();
  const reasons = new Map<string, CleanRefusal>();
  const wanted = new Set<string>();
  items.forEach((item, index) => {
    if (!rules.some((rule) => rule.id === item.ruleId)) return onResult(refused(index, 'UNKNOWN-RULE'));
    if (!isInsideMachineFolder(item.path, folders)) return onResult(refused(index, 'OUTSIDE-MACHINE-FOLDERS'));
    waiting.set(idOf(item.ruleId, item.path), index);
    wanted.add(item.ruleId);
  });

  // Only what the rules find now, on this PC, and was asked for, and may be deleted without a way back.
  const allowed = (rule: Rule, match: RuleMatch): boolean => {
    const id = idOf(rule.id, match.path);
    if (!waiting.has(id) || !isInsideMachineFolder(match.path, folders)) return false;
    const reason = passesThroughLink(match.path) ? 'LINK' : match.grade !== 'safe' ? 'KEPT-FOR-REVIEW' : null;
    if (reason !== null) reasons.set(id, reason);
    return reason === null;
  };
  const checkedRules = rules
    .filter((rule) => wanted.has(rule.id))
    .map((rule): Rule => ({
      ...rule,
      match: async (ctx) => (await rule.match(ctx)).filter((match) => allowed(rule, match)),
    }));

  const cleaner = new Cleaner({
    guard: {
      ...deps.guard,
      systemRoot: folders.windowsDir,
      programData: folders.programData,
      programFiles: folders.programFiles,
    },
    // Ordinary programs can write to some of these folders, so nothing may be deleted by path here.
    contained: true,
  });
  const probe = deps.probe ?? createNodeFsProbe();
  const roots = new Map<string, string>();
  for (const folder of [folders.windowsDir, folders.programData]) {
    const root = volumeRootOf(folder);
    if (root !== null) roots.set(root.toLowerCase(), root);
  }
  for (const root of roots.values()) {
    const plan = await cleaner.preview(checkedRules, { tree: new AggregateTree(), markers: [], probe, root });
    for (const entry of plan.refused) reasons.set(idOf(entry.ruleId, entry.path), 'GUARD');
    const review = plan.items.filter((item) => item.grade !== 'safe');
    if (review.length > 0) {
      // The plan can raise a grade, and nothing marked Review may be deleted here.
      for (const item of review) reasons.set(idOf(item.ruleId, item.path), 'KEPT-FOR-REVIEW');
      continue;
    }
    if (plan.items.length === 0) continue;
    await cleaner.execute(plan.id, {
      onItem: (item) => {
        const id = idOf(item.ruleId, item.path);
        const index = waiting.get(id);
        if (index === undefined) return;
        waiting.delete(id);
        onResult(toResult(index, item));
      },
    });
  }
  for (const [id, index] of waiting) onResult(refused(index, reasons.get(id) ?? 'NOT-OFFERED'));
}
