import type { Rule, RuleContext } from '../rules/types';
import { buildPlan } from './plan';
import type { BuildPlanOptions, CleanupPlan } from './plan';
import { canonicalizePath } from './guard';
import type { ContainedDeps } from './contained';
import { defaultEmptyRecycleBinAsync, executeItemAsync, guardDenial, refusal } from './executor';
import { holdOldChildrenAsync } from './old-children';
import type { EmptyRecycleBinResult, ItemResult } from './executor';
import type { HoldingStore } from './holding';
import { hasManagedInside } from './managed-live';
import type { ReparseReader } from './managed-live';
import type { PlanItem } from './plan';
import type { DeleteWatch } from './remove';

export type PlanTokenErrorCode = 'unknown-plan' | 'consumed-plan' | 'unacknowledged-review' | 'rule-not-in-plan';

export class PlanTokenError extends Error {
  constructor(
    public readonly code: PlanTokenErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PlanTokenError';
  }
}

export type CleanerOptions = BuildPlanOptions & {
  runEmptyRecycleBin?: () => EmptyRecycleBinResult | Promise<EmptyRecycleBinResult>;
  /** When set, review-grade paths are moved here (undoable) instead of deleted. */
  holding?: HoldingStore;
  /**
   * Delete through open handles only, so that no link can redirect a delete. For a process with administrator rights.
   * When Windows does not offer the calls for it, items are refused; they are never deleted by path instead.
   */
  contained?: boolean | ContainedDeps;
  /** How Windows is asked whether another program looks after an entry. Replaced in tests. */
  reparse?: ReparseReader;
};

export interface ExecuteOptions {
  acknowledge?: string[];
  /** Items of the plan to leave alone this time. They are not deleted, reported or in need of acknowledgement. */
  skip?: readonly string[];
  onItem?: (result: ItemResult) => void;
  /** Called before each item. */
  onStart?: (item: PlanItem) => void;
  /** Called for every deleted file. Must be cheap. */
  onFile?: (path: string, bytes: number) => void;
  /** Stops before the next file. Items that were not started are left out of the report. */
  signal?: AbortSignal;
}

export interface CleanupReport {
  planId: string;
  startedAt: number;
  finishedAt: number;
  items: ItemResult[];
  deletedBytes: number;
  skippedLocked: number;
  itemErrors: number;
  /** Entries of a Temp folder that were kept because something in them is new or could not be read. Not errors. */
  keptRecent?: number;
  /** Bytes moved to the holding area; freed when the session is emptied or expires. */
  heldBytes: number;
  /** Holding session to undo or empty, or null when nothing was held. */
  holdSessionId: string | null;
  /** The person stopped it before everything was done. */
  stopped?: boolean;
}

interface PlanEntry {
  plan: CleanupPlan;
  ruleIds: Set<string>;
  consumed: boolean;
}

export class Cleaner {
  private readonly plans = new Map<string, PlanEntry>();

  constructor(private readonly options: CleanerOptions = {}) {}

  async preview(rules: Rule[], ctx: RuleContext): Promise<CleanupPlan> {
    const plan = await buildPlan(rules, ctx, this.options);
    this.plans.set(plan.id, { plan, ruleIds: new Set(rules.map((rule) => rule.id)), consumed: false });
    return plan;
  }

  async execute(planId: string, options: ExecuteOptions = {}): Promise<CleanupReport> {
    const entry = this.plans.get(planId);
    if (!entry) {
      throw new PlanTokenError('unknown-plan', `unknown plan token: ${planId}`);
    }
    if (entry.consumed) {
      throw new PlanTokenError('consumed-plan', `plan token already consumed: ${planId}`);
    }

    const acknowledged = new Set((options.acknowledge ?? []).map((path) => canonicalizePath(path).toLowerCase()));
    const skipped = new Set((options.skip ?? []).map((path) => canonicalizePath(path).toLowerCase()));
    const planned = entry.plan.items.filter((item) => !skipped.has(canonicalizePath(item.path).toLowerCase()));
    const missing = planned
      .filter((item) => item.grade === 'review')
      .filter((item) => !acknowledged.has(canonicalizePath(item.path).toLowerCase()))
      .map((item) => item.path);
    if (missing.length > 0) {
      throw new PlanTokenError(
        'unacknowledged-review',
        `review-grade items require explicit acknowledgement: ${missing.join(', ')}`,
      );
    }

    entry.consumed = true;

    const startedAt = (this.options.now ?? Date.now)();
    const items: ItemResult[] = [];
    let deletedBytes = 0;
    let skippedLocked = 0;
    let itemErrors = 0;
    let heldBytes = 0;
    let keptRecent = 0;

    const hasRecycleBinItem = planned.some((item) => item.action.kind === 'empty-recycle-bin');
    const recycleBinResult = hasRecycleBinItem
      ? await (this.options.runEmptyRecycleBin ?? defaultEmptyRecycleBinAsync)()
      : null;

    const { signal } = options;
    // A UI observer's throw must never affect deletion semantics; swallow it.
    const observe = (call: () => void): void => {
      try {
        call();
      } catch {
        /* ignore observer errors */
      }
    };
    const watch: DeleteWatch = {
      stopped: () => signal?.aborted === true,
      ...(options.onFile ? { onFile: (path, bytes) => observe(() => options.onFile?.(path, bytes)) } : {}),
    };

    let started = 0;
    for (const item of planned) {
      // The Recycle Bin was already emptied, so its result is always reported.
      if (signal?.aborted === true && item.action.kind !== 'empty-recycle-bin') continue;
      started += 1;
      observe(() => options.onStart?.(item));
      if (!entry.ruleIds.has(item.ruleId)) {
        const result: ItemResult = {
          ruleId: item.ruleId,
          path: item.path,
          action: item.action.kind,
          plannedBytes: item.bytes,
          status: 'failed',
          deletedBytes: 0,
          skippedLocked: 0,
          errors: [{ path: item.path, code: 'RULE-NOT-IN-PLAN' }],
        };
        items.push(result);
        itemErrors += 1;
        // A UI observer's throw must never affect deletion semantics; swallow it.
        try {
          options.onItem?.(result);
        } catch {
          /* ignore observer errors */
        }
        continue;
      }

      const result =
        this.options.holding && item.grade === 'review' && item.action.kind === 'delete-path'
          ? await this.holdItem(item, planId, this.options.holding)
          : await executeItemAsync(item, {
              guard: this.options.guard,
              now: this.options.now,
              contained: this.options.contained,
              reparse: this.options.reparse,
              watch,
              ...(recycleBinResult === null ? {} : { runEmptyRecycleBin: () => recycleBinResult }),
            });
      items.push(result);
      deletedBytes += result.deletedBytes;
      heldBytes += result.heldBytes ?? 0;
      keptRecent += result.keptRecent ?? 0;
      skippedLocked += result.skippedLocked;
      itemErrors += result.errors.length;
      // A UI observer's throw must never affect deletion semantics; swallow it.
      try {
        options.onItem?.(result);
      } catch {
        /* ignore observer errors */
      }
    }

    return {
      planId,
      startedAt,
      finishedAt: (this.options.now ?? Date.now)(),
      items,
      deletedBytes,
      skippedLocked,
      itemErrors,
      ...(keptRecent > 0 ? { keptRecent } : {}),
      heldBytes,
      holdSessionId: heldBytes > 0 ? planId : null,
      ...(started < planned.length || items.some((item) => item.stopped === true) ? { stopped: true } : {}),
    };
  }

  private async holdItem(item: PlanItem, sessionId: string, holding: HoldingStore): Promise<ItemResult> {
    const base = { ruleId: item.ruleId, path: item.path, action: item.action.kind, plannedBytes: item.bytes };
    const denied = guardDenial(item, this.options.guard, this.options.reparse);
    if (denied) return denied;
    // Moving to the holding area goes by path.
    if (this.options.contained) return refusal(item, 'HOLD-NOT-CONTAINED');
    if (item.action.kind === 'delete-path' && item.action.keepNewerThanMs !== undefined) {
      // The folder stays, so its old contents are held one by one.
      const outcome = await holdOldChildrenAsync(
        item.path,
        item.action.keepNewerThanMs,
        { now: this.options.now, guard: this.options.guard, reparse: this.options.reparse },
        (children) => holding.holdMany(sessionId, children),
      );
      return { ...base, ...outcome, folderKept: outcome.status !== 'already-gone' };
    }
    if (await hasManagedInside(item.path, this.options.reparse)) return refusal(item, 'MANAGED');
    const held = holding.hold(sessionId, item.path, item.bytes);
    if (held.status === 'held') {
      return { ...base, status: 'done', deletedBytes: 0, heldBytes: item.bytes, skippedLocked: 0, errors: [] };
    }
    if (held.status === 'already-gone') {
      return { ...base, status: 'already-gone', deletedBytes: 0, skippedLocked: 0, errors: [] };
    }
    const code = held.code ?? 'HOLD-FAILED';
    return {
      ...base,
      status: 'failed',
      deletedBytes: 0,
      skippedLocked: code === 'HOLD-IN-USE' ? 1 : 0,
      errors: code === 'HOLD-IN-USE' ? [] : [{ path: item.path, code }],
    };
  }
}
