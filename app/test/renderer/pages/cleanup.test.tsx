import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../../../renderer/src/app/App';
import { useNavStore } from '../../../renderer/src/app/nav';
import { useCleanStore } from '../../../renderer/src/stores/clean';
import { useScanStore } from '../../../renderer/src/stores/scan';
import type {
  CategorySummaryRow,
  CleanItemPreview,
  CleanPreview,
  DiskShrinkResult,
  WindowsCleanupResult,
  CleanReport,
  DustApi,
  ResultRow,
  ResultsSummaryState,
} from '../../../src/shared/ipc';
import {
  makeApi,
  makeCleanPreview,
  makeCleanReport,
  makeInspection,
  makeOwner,
  makeResultsRows,
} from '../../renderer/fakes';

const MB = 1024 ** 2;
const GB = 1024 ** 3;

function resultRow(
  path: string,
  bytes: number,
  category: 'temp' | 'app-caches' | 'recycle-bin' | 'large-files',
  grade: 'safe' | 'review' = 'safe',
): ResultRow {
  return {
    ...makeResultsRows()[3]!,
    path,
    name: path.split(/[\\/]/).pop() ?? path,
    bytes,
    grade,
    action: { ruleId: `${category}-rule`, category, grade, evidence: `Why ${path}` },
  };
}

const TEMP_A = resultRow('C:\\Users\\x\\AppData\\Local\\Temp', 2 * GB, 'temp');
// A folder under Windows is graded system-critical as a folder, but its rule still lists its contents as safe.
const TEMP_B: ResultRow = {
  ...resultRow('C:\\Windows\\SystemTemp', 1 * GB, 'temp'),
  grade: 'danger',
  gradeReason: 'System-critical — read-only',
};
const CACHE_SAFE = resultRow('C:\\Users\\x\\AppData\\Local\\Chrome', 500 * MB, 'app-caches');
const CACHE_REVIEW = resultRow('C:\\Users\\x\\AppData\\Local\\Unknown', 300 * MB, 'app-caches', 'review');
const BIN = resultRow('C:\\$Recycle.Bin', 800 * MB, 'recycle-bin', 'review');

function categoryRow(category: CategorySummaryRow['category'], bytes: number, items: number): CategorySummaryRow {
  return { category, label: category, bytes, items, ruleIds: [] };
}

function summary(overrides: Partial<ResultsSummaryState> = {}): ResultsSummaryState {
  return {
    source: 'snapshot',
    root: 'C:\\',
    finishedAt: Date.now() - 5 * 60_000,
    status: 'complete',
    rulesStale: false,
    depthLimited: false,
    categories: [
      categoryRow('temp', 3 * GB, 2),
      categoryRow('recycle-bin', 800 * MB, 1),
      categoryRow('app-caches', 800 * MB, 2),
      categoryRow('npm-projects', 5 * GB, 4),
    ],
    contributors: {
      temp: [TEMP_A, TEMP_B],
      'recycle-bin': [BIN],
      logs: [],
      'app-caches': [CACHE_SAFE, CACHE_REVIEW],
      'large-files': [],
      'npm-projects': [],
    },
    notes: [],
    unreadable: 0,
    unchecked: [],
    ...overrides,
  };
}

function previewItem(row: ResultRow, overrides: Partial<CleanItemPreview> = {}): CleanItemPreview {
  return {
    ...makeCleanPreview().items[0]!,
    ruleId: row.action!.ruleId,
    category: row.action!.category,
    path: row.path,
    name: row.name,
    bytes: row.bytes,
    grade: row.action!.grade,
    ...overrides,
  };
}

function previewFor(items: CleanItemPreview[], overrides: Partial<CleanPreview> = {}): CleanPreview {
  const bytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const review = items.filter((item) => item.grade === 'review');
  return makeCleanPreview({
    items,
    totals: {
      bytes,
      items: items.length,
      reviewBytes: review.reduce((sum, item) => sum + item.bytes, 0),
      reviewItems: review.length,
    },
    ...overrides,
  });
}

function reportFor(items: CleanItemPreview[], overrides: Partial<CleanReport> = {}): CleanReport {
  return makeCleanReport({
    scope: 'row',
    items: items.map((item) => ({
      ruleId: item.ruleId,
      path: item.path,
      category: item.category,
      action: item.action,
      status: 'done',
      plannedBytes: item.bytes,
      deletedBytes: item.bytes,
      skippedLocked: 0,
      errorCount: 0,
      restoreCommand: null,
      heldBytes: 0,
    })),
    deletedBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    ...overrides,
  });
}

async function openResults(overrides: Partial<DustApi> = {}, params: { category?: 'temp' } = {}) {
  const api = makeApi({ getResultsSummary: async () => summary(), ...overrides });
  render(<App api={api} />);
  act(() => {
    useNavStore.getState().navigate('cleanup', { view: 'results', root: 'C:\\', ...params });
  });
  await screen.findByRole('list', { name: 'Items that can be cleaned' });
  return api;
}

const footer = () => document.querySelector<HTMLElement>('p[aria-live="polite"]')!;

describe('Clean up results', () => {
  const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(name) });

  it('preselects only safe items and lists the others apart', async () => {
    await openResults();
    expect(screen.getByRole('heading', { level: 2, name: /Ready to clean/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: /Take a look first/ })).toBeInTheDocument();
    expect(box('of Temp,')).toBeChecked();
    expect(box('of SystemTemp,')).toBeChecked();
    expect(box('of Chrome,')).toBeChecked();
    expect(box('of Unknown,')).not.toBeChecked();
    expect(box('Recycle')).not.toBeChecked();

    // 2 GB + 1 GB + 500 MB: the review items are not in the figure.
    expect(footer()).toHaveTextContent('3 items · 3.5 GB selected');
    // Developer dependencies are not part of this list, only a link to their own section.
    expect(screen.queryByText('Project folders')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Developer projects 5\.0 GB/ })).toBeInTheDocument();
  });

  it('says how many items the list leaves out when it was capped', async () => {
    await openResults({
      getResultsSummary: async () =>
        summary({ categories: [categoryRow('temp', 9 * GB, 450), categoryRow('npm-projects', 0, 0)] }),
    });
    expect(screen.getByText('448 smaller items are not listed')).toBeInTheDocument();
  });

  it('keeps the items of one program together, and opens and ticks them as one', async () => {
    const user = userEvent.setup();
    const chrome = { key: 'app:chrome', name: 'Google Chrome', kind: 'app' as const, appId: 'chrome', within: '' };
    await openResults({
      getItemOwners: async (paths) =>
        paths.map((path) => {
          if (path === CACHE_SAFE.path) return { ...chrome, within: 'Default\\Cache' };
          return path === TEMP_A.path ? { ...chrome, within: 'Update\\Temp' } : makeOwner(path);
        }),
    });
    const row = await screen.findByRole('button', { name: /Google Chrome\s*2 items/ });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    // Each item says where it is itself, not where the first one of the group is.
    expect(screen.getByTitle(CACHE_SAFE.path)).toHaveTextContent('Default\\Cache');
    expect(screen.getByTitle(TEMP_A.path)).toHaveTextContent('Update\\Temp');

    await user.click(box('Select everything of Google Chrome'));
    expect(footer()).toHaveTextContent('1 item · 1.0 GB selected');
  });

  it('leaves an item out of the figure until Undo', async () => {
    const user = userEvent.setup();
    await openResults();
    await user.click(await screen.findByTitle(TEMP_B.path));
    await user.click(await screen.findByRole('button', { name: 'Leave out' }));
    expect(footer()).toHaveTextContent('2 items · 2.5 GB selected');
    expect(screen.queryByTitle(TEMP_B.path)).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(footer()).toHaveTextContent('3.5 GB selected'));
  });

  it('lets the user untick one item and tick a review item', async () => {
    const user = userEvent.setup();
    await openResults();
    await user.click(box('of Temp,'));
    expect(footer()).toHaveTextContent('2 items · 1.5 GB selected');
    await user.click(box('Recycle'));
    expect(footer()).toHaveTextContent('3 items · 2.3 GB selected');
  });

  it('sorts by a column, searches, and filters by kind', async () => {
    const user = userEvent.setup();
    await openResults();
    const shown = () =>
      screen.getAllByRole('checkbox').map((entry) => / of (.*), /.exec(entry.getAttribute('aria-label')!)![1]);
    expect(shown().slice(0, 3)).toEqual(['Temp', 'SystemTemp', 'Chrome']);
    await user.click(screen.getByRole('button', { name: 'Sort by name' }));
    expect(shown().slice(0, 3)).toEqual(['Chrome', 'SystemTemp', 'Temp']);

    await user.type(screen.getByRole('searchbox', { name: 'Search items' }), 'chrome');
    await waitFor(() => expect(shown()).toEqual(['Chrome']));
    // What is out of sight stays selected, and the figure says so.
    expect(footer()).toHaveTextContent('3.5 GB selected');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));

    await user.click(screen.getByRole('button', { name: /^Recycle Bin/ }));
    expect(shown()).toEqual(['$Recycle.Bin']);
  });

  it('moves through the list with the arrow keys and shows each item', async () => {
    const user = userEvent.setup();
    await openResults();
    await user.click(screen.getByTitle(TEMP_A.path));
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(screen.getByTitle(TEMP_B.path)).toHaveFocus());
    expect(screen.getByTitle(TEMP_B.path)).toHaveAttribute('aria-current', 'true');
    expect(await screen.findByRole('article')).toHaveTextContent(TEMP_B.path);
  });

  it('shows measured facts, the checks and what follows, and never calls a review item safe', async () => {
    const user = userEvent.setup();
    const explained = (row: ResultRow, about: NonNullable<ResultRow['action']>['about']): ResultRow => ({
      ...row,
      action: { ...row.action!, about },
    });
    const data = summary();
    data.contributors['app-caches'] = [
      explained(CACHE_SAFE, { kind: 'web-data', files: 1200 }),
      explained(CACHE_REVIEW, { kind: 'named-cache', files: 3 }),
    ];
    const revealPath = vi.fn(async () => {});
    const inspectItem = vi.fn<DustApi['inspectItem']>(async (_root, path) => ({
      ok: true,
      inspection:
        path === CACHE_SAFE.path
          ? makeInspection({
              path,
              files: 1200,
              format: { kind: 'web-cache', engine: 'chromium', version: '3.0', entries: 640 },
              content: { looked: 100, kinds: [{ kind: 'images', files: 100 }] },
              checks: [{ id: 'names', ok: true, total: 1200 }],
              beside: { folder: 'C:\\Users\\x\\Profile', names: ['Login Data'] },
            })
          : makeInspection({ path, checks: [{ id: 'name-only', ok: false }] }),
    }));
    await openResults({ getResultsSummary: async () => data, revealPath, inspectItem });

    await user.click(screen.getByTitle(CACHE_SAFE.path));
    const pane = await screen.findByRole('article', { name: 'Details of Web cache' });
    expect(await within(pane).findByText('640')).toBeVisible();
    expect(inspectItem).toHaveBeenCalledWith('C:\\', CACHE_SAFE.path);
    expect(pane).toHaveTextContent('Chromium cache, version 3.0');
    expect(pane).toHaveTextContent('Every file name follows that format');
    expect(pane).toHaveTextContent('Saved passwords are in “Profile”, outside this item');
    expect(pane).toHaveTextContent('cannot be undone');
    await user.click(within(pane).getByRole('button', { name: 'Show in Explorer' }));
    expect(revealPath).toHaveBeenCalledWith(CACHE_SAFE.path);

    await user.click(screen.getByTitle(CACHE_REVIEW.path));
    const review = await screen.findByRole('article', { name: 'Details of Unknown' });
    expect(await within(review).findByText(/Only the name says what it is/)).toBeVisible();
    expect(review).toHaveTextContent('so that you can undo');
    expect(review).not.toHaveTextContent(/\bsafe\b/i);
  });

  it('says so when an item is gone or cannot be read, and still shows what the scan saw', async () => {
    const user = userEvent.setup();
    const inspectItem = vi
      .fn<DustApi['inspectItem']>()
      .mockResolvedValueOnce({ ok: true, inspection: makeInspection({ readable: false, gone: true }) })
      .mockRejectedValue(new Error('boom'));
    await openResults({ inspectItem });
    await user.click(screen.getByTitle(TEMP_A.path));
    expect(await screen.findByText(/It is no longer there/)).toBeVisible();
    await user.click(screen.getByTitle(TEMP_B.path));
    expect(await screen.findByText(/Dust cannot open it now/)).toBeVisible();
    expect(screen.getByText(`Why ${TEMP_B.path}`)).toBeVisible();
  });

  it('starts with the category named by a link from Home', async () => {
    await openResults({}, { category: 'temp' });
    expect(await screen.findByRole('button', { name: /^Temporary files/, pressed: true })).toBeInTheDocument();
    expect(screen.queryByTitle(CACHE_SAFE.path)).not.toBeInTheDocument();
  });

  it('lists the user’s own large files apart: not in All, not selected, and not in the total to clean', async () => {
    const film = resultRow('C:\\Users\\x\\Videos\\film.mkv', 40 * GB, 'large-files', 'review');
    film.action!.about = { kind: 'large-file', files: 1 };
    const disk = { path: 'C:\\wsl\\ext4.vhdx', bytes: 33 * GB, kind: 'virtual-disk' as const };
    const user = userEvent.setup();
    await openResults({
      getResultsSummary: async () =>
        summary({ contributors: { ...summary().contributors, 'large-files': [film] }, notes: [disk] }),
    });
    expect(await screen.findByRole('button', { name: /^All\s?4\.\d GB$/, pressed: true })).toBeInTheDocument();
    expect(screen.queryByTitle(film.path)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /ext4\.vhdx/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Large files\s?40 GB$/ }));
    expect(screen.getByRole('heading', { name: /^Your large files/ })).toBeInTheDocument();
    expect(screen.getByTitle(film.path)).toHaveTextContent('film.mkv');
    expect(screen.getByRole('checkbox', { name: /^Select film\.mkv/ })).not.toBeChecked();
  });

  it('shrinks a virtual disk only when asked, and reports the measured size', async () => {
    const user = userEvent.setup();
    const path = 'C:\\wsl\\ext4.vhdx';
    let finish!: (result: DiskShrinkResult) => void;
    const shrinkDisk = vi.fn(() => new Promise<DiskShrinkResult>((resolve) => (finish = resolve)));
    const stopDiskShrink = vi.fn(async () => {});
    const checkDisk = vi
      .fn<DustApi['checkDisk']>()
      .mockResolvedValueOnce({ ok: true, bytes: 33 * GB, freeBytes: 30 * GB })
      .mockResolvedValueOnce({ ok: false, reason: 'in-use' })
      .mockResolvedValue({ ok: true, bytes: 33 * GB, freeBytes: 30 * GB });
    await openResults({
      getResultsSummary: async () => summary({ notes: [{ path, bytes: 33 * GB, kind: 'virtual-disk' }] }),
      checkDisk,
      shrinkDisk,
      stopDiskShrink,
    });
    await user.click(await screen.findByRole('button', { name: /ext4\.vhdx.*30 GB of it is empty/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Shrink virtual disk' });
    expect(await within(dialog).findByText(/The disk is in use/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Check again' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Free up 30 GB' }));
    expect(shrinkDisk).toHaveBeenCalledExactlyOnceWith('C:\\', path);
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    expect(stopDiskShrink).toHaveBeenCalledOnce();
    act(() => finish({ ok: true, stopped: false, bytesBefore: 33 * GB, bytesAfter: 4 * GB }));
    const done = await screen.findByRole('dialog', { name: 'Disk shrunk' });
    expect(within(done).getByText('29 GB')).toBeInTheDocument();
  });

  it('lets Windows remove its own files only for what was picked, and reports the measured space', async () => {
    const user = userEvent.setup();
    let finish!: (result: WindowsCleanupResult) => void;
    const runWindowsCleanup = vi.fn(() => new Promise<WindowsCleanupResult>((resolve) => (finish = resolve)));
    const state = { root: 'C:\\', restartNeeded: false, running: false, last: null };
    await openResults({
      getResultsSummary: async () =>
        summary({ notes: [{ path: 'C:\\Windows.old', bytes: 20 * GB, kind: 'old-windows' }] }),
      getWindowsCleanup: async () => ({ ...state, parts: ['updates', 'drivers', 'previous-windows'] }),
      runWindowsCleanup,
    });
    await user.click(await screen.findByRole('button', { name: 'Windows files' }));
    const dialog = await screen.findByRole('dialog', { name: 'Windows files' });
    const go = await within(dialog).findByRole('button', { name: 'Let Windows remove these' });
    for (const box of within(dialog).getAllByRole('checkbox')) expect(box).not.toBeChecked();
    expect(go).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Earlier version of Windows (20 GB)' }));
    await user.click(go);
    expect(runWindowsCleanup).toHaveBeenCalledExactlyOnceWith(['previous-windows']);
    expect(within(dialog).getByText(/Windows is cleaning up/)).toBeInTheDocument();
    act(() => finish({ ok: true, freedBytes: 19 * GB }));
    const done = await screen.findByRole('dialog', { name: 'Windows is done' });
    expect(within(done).getByText(/19 GB more free space/)).toBeInTheDocument();
  });

  it('asks for a restart first when Windows has an update to finish', async () => {
    const user = userEvent.setup();
    await openResults({
      getWindowsCleanup: async () => ({
        root: 'C:\\',
        parts: ['updates'],
        restartNeeded: true,
        running: false,
        last: null,
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'Windows files' }));
    expect(await screen.findByText(/Restart your PC, then try again/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Let Windows remove these' })).not.toBeInTheDocument();
  });

  it('says so when there is nothing to clean', async () => {
    const api = makeApi({
      getResultsSummary: async () =>
        summary({
          contributors: {
            temp: [],
            'recycle-bin': [],
            logs: [],
            'app-caches': [],
            'large-files': [],
            'npm-projects': [],
          },
        }),
    });
    render(<App api={api} />);
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'results', root: 'C:\\' });
    });
    expect(await screen.findByText('C:\\ is in good shape')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review and clean' })).not.toBeInTheDocument();
  });
});

describe('notices', () => {
  it('explains a cancelled scan', async () => {
    await openResults({ getResultsSummary: async () => summary({ status: 'cancelled' }) });
    expect(screen.getByText('Scan cancelled. Showing what was found.')).toBeInTheDocument();
  });

  it.each([
    [1, '1 place on this drive could not be read, so its size is not included.'],
    [1111, '1,111 places on this drive could not be read, so their sizes are not included.'],
  ])('says that %i could not be read', async (unreadable, text) => {
    await openResults({ getResultsSummary: async () => summary({ unreadable }) });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('says nothing when everything was read', async () => {
    await openResults();
    expect(screen.queryByText(/could not be read/)).not.toBeInTheDocument();
  });

  it('says that the Recycle Bin could not be checked', async () => {
    await openResults({ getResultsSummary: async () => summary({ unchecked: ['recycle-bin'] }) });
    expect(screen.getByText('The Recycle Bin could not be checked, so it is not in this list.')).toBeInTheDocument();
  });

  it('says nothing about the Recycle Bin when it was checked', async () => {
    await openResults();
    expect(screen.queryByText(/could not be checked/)).not.toBeInTheDocument();
  });

  it('offers a first scan when none exists', async () => {
    const api = makeApi({ getResultsSummary: async () => summary({ source: 'empty' }) });
    render(<App api={api} />);
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'results', root: 'C:\\' });
    });
    expect(await screen.findByRole('button', { name: 'Scan C:\\' })).toBeInTheDocument();
  });

  it('retries a failed read', async () => {
    const user = userEvent.setup();
    const getResultsSummary = vi
      .fn<DustApi['getResultsSummary']>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(summary());
    const api = makeApi({ getResultsSummary });
    render(<App api={api} />);
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'results', root: 'C:\\' });
    });
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('list', { name: 'Items that can be cleaned' })).toBeInTheDocument();
  });
});

describe('Clean dialog', () => {
  const planItems = [previewItem(TEMP_A), previewItem(TEMP_B), previewItem(CACHE_SAFE)];

  it('plans exactly the selected rows, names the amount, and focuses Cancel', async () => {
    const user = userEvent.setup();
    const previewClean = vi.fn<DustApi['previewClean']>(async () => ({ ok: true, preview: previewFor(planItems) }));
    await openResults({ previewClean });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));

    const dialog = await screen.findByRole('dialog');
    expect(previewClean).toHaveBeenCalledWith({
      scope: 'row',
      root: 'C:\\',
      paths: [TEMP_A.path, TEMP_B.path, CACHE_SAFE.path],
    });
    const confirm = await within(dialog).findByRole('button', { name: 'Delete 3.5 GB' });
    expect(confirm).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    // No acknowledgement for safe items only.
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();
    const now = within(dialog).getByRole('list', { name: 'Deleted right away, by program' });
    expect(within(now).getAllByRole('group')).toHaveLength(3);
    expect(within(dialog).queryByRole('region', { name: /^Kept for/ })).not.toBeInTheDocument();
  });

  it('holds back the confirm button until irreversible items are acknowledged, and sends them', async () => {
    const user = userEvent.setup();
    const items = [...planItems, previewItem(BIN, { action: 'empty-recycle-bin' })];
    const executeClean = vi.fn<DustApi['executeClean']>(async () => ({ ok: true, report: reportFor(items) }));
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(items) }),
      executeClean,
    });
    await user.click(screen.getByRole('checkbox', { name: /Recycle/ }));
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));

    const dialog = await screen.findByRole('dialog');
    const confirm = await within(dialog).findByRole('button', { name: 'Delete 4.3 GB' });
    expect(confirm).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /cannot be recovered/ }));
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() => expect(executeClean).toHaveBeenCalled());
    expect(executeClean.mock.calls[0]![0]).toMatchObject({ planId: 'plan-1', acknowledge: [BIN.path] });
  });

  it('shows progress, then a summary with the drive read again, and clears the selection', async () => {
    const user = userEvent.setup();
    let finish: (report: CleanReport) => void = () => {};
    const executeClean = vi.fn<DustApi['executeClean']>(
      () => new Promise((resolve) => (finish = (report) => resolve({ ok: true, report }))),
    );
    let used = 800 * MB;
    const base = makeApi();
    const getDashboard = vi.fn<DustApi['getDashboard']>(async () => {
      const state = await base.getDashboard();
      return {
        ...state,
        volumes: state.volumes.map((volume) =>
          volume.role === 'system' ? { ...volume, totalBytes: GB, freeBytes: GB - used } : volume,
        ),
      };
    });
    await openResults({
      getDashboard,
      previewClean: async () => ({ ok: true, preview: previewFor(planItems) }),
      executeClean,
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Delete 3.5 GB' }));

    await waitFor(() => expect(executeClean).toHaveBeenCalled());
    const { cleanId } = executeClean.mock.calls[0]![0];
    // While deleting the window cannot be dismissed.
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    act(() => {
      useCleanStore.getState().applyBatch(new Map([[cleanId, reportFor(planItems).items.slice(0, 1)]]), new Map());
    });
    expect(await within(dialog).findByText(/1 of 3 items done/)).toBeInTheDocument();
    expect(within(dialog).getByText('2.0 GB', { selector: '.text-title' })).toBeInTheDocument();
    // Weighted by size: 2 of the 3.5 GB.
    expect(within(dialog).getByRole('progressbar', { name: 'Deleting' })).toHaveAttribute('aria-valuenow', '57');

    // Half of the next item, reported file by file.
    act(() => {
      useCleanStore.getState().applyBatch(
        new Map(),
        new Map(),
        new Map([
          [
            cleanId,
            {
              itemPath: TEMP_B.path,
              currentPath: `${TEMP_B.path}\\big.tmp`,
              files: 1234,
              bytes: 2.5 * GB,
              plannedBytes: 3.5 * GB,
            },
          ],
        ]),
      );
    });
    expect(within(dialog).getByRole('progressbar', { name: 'Deleting' })).toHaveAttribute('aria-valuenow', '72');
    expect(within(dialog).getByText(/1,234 files deleted/)).toBeInTheDocument();
    const states = within(within(dialog).getByRole('list', { name: 'Progress by program' }))
      .getAllByRole('listitem')
      .map((row) => row.getAttribute('data-state'));
    expect(states).toEqual(['done', 'active', 'waiting']);

    used = 300 * MB;
    await act(async () => finish(reportFor(planItems)));
    expect(await within(dialog).findByText('3.5 GB', { selector: '.text-hero' })).toBeInTheDocument();
    expect(within(dialog).getByText('freed')).toBeInTheDocument();
    // The "now" figure is the one the backend reported after the clean.
    expect(await within(dialog).findByText('724 MB')).toBeInTheDocument();
    expect(within(dialog).getByText('224 MB')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Done' })).toHaveFocus();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it('stops on request, and says what was and was not done', async () => {
    const user = userEvent.setup();
    let finish: (report: CleanReport) => void = () => {};
    const executeClean = vi.fn<DustApi['executeClean']>(
      () => new Promise((resolve) => (finish = (report) => resolve({ ok: true, report }))),
    );
    const stopClean = vi.fn(async () => {});
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(planItems) }),
      executeClean,
      stopClean,
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Delete 3.5 GB' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Stop' }));
    expect(stopClean).toHaveBeenCalledWith(executeClean.mock.calls[0]![0].cleanId);
    expect(within(dialog).getByRole('button', { name: 'Stopping' })).toBeDisabled();

    const report = reportFor(planItems.slice(0, 1), { stopped: true });
    report.items[0] = { ...report.items[0]!, status: 'partial', deletedBytes: GB, reason: 'stopped' };
    report.deletedBytes = GB;
    await act(async () => finish(report));
    expect(await screen.findByRole('dialog', { name: 'Cleanup stopped' })).toBeInTheDocument();
    expect(within(dialog).getByText('1.0 GB', { selector: '.text-hero' })).toBeInTheDocument();
    expect(within(dialog).getByText(/2 items were not touched/)).toBeInTheDocument();
    // Stopping is what the user asked for, not a problem.
    expect(within(dialog).queryByText(/could not be fully cleaned/)).not.toBeInTheDocument();
  });

  it('names the files that were in use', async () => {
    const user = userEvent.setup();
    const items = [previewItem(TEMP_A)];
    const report = reportFor(items);
    report.items[0] = {
      ...report.items[0]!,
      status: 'partial',
      skippedLocked: 7,
      locked: [`${TEMP_A.path}\\one.tmp`, `${TEMP_A.path}\\sub\\two.log`],
    };
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(items) }),
      executeClean: async () => ({ ok: true, report }),
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: /^Delete / }));
    expect(await within(dialog).findByText('In use: one.tmp, two.log and 5 more')).toBeInTheDocument();
    expect(within(dialog).getByText(/7 files were in use, so they were left/)).toBeInTheDocument();
  });

  it('reports what could not be cleaned in plain words', async () => {
    const user = userEvent.setup();
    const items = [previewItem(TEMP_A), previewItem(CACHE_SAFE)];
    const report = reportFor(items);
    report.items[1] = { ...report.items[1]!, status: 'failed', deletedBytes: 0, errorCount: 1 };
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(items) }),
      executeClean: async () => ({ ok: true, report }),
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: /^Delete / }));
    expect(await within(dialog).findByText('1 item could not be fully cleaned')).toBeInTheDocument();
    expect(within(dialog).getByText(/Could not be cleaned/)).toBeInTheDocument();
  });

  describe('items that need an administrator', () => {
    const adminItem = previewItem(TEMP_B, { adminRequired: true });
    const items = [previewItem(TEMP_A), adminItem];

    async function openPlan(overrides: Partial<DustApi>, planned = items) {
      const user = userEvent.setup();
      await openResults({ previewClean: async () => ({ ok: true, preview: previewFor(planned) }), ...overrides });
      await user.click(screen.getByRole('button', { name: 'Review and clean' }));
      const dialog = await screen.findByRole('dialog');
      const group = await within(dialog).findByRole('region', { name: 'Needs administrator' });
      return { user, dialog, group };
    }

    it('start unticked and are left out of the amount and the clean', async () => {
      const executeClean = vi.fn<DustApi['executeClean']>(async () => ({ ok: true, report: reportFor([items[0]!]) }));
      const { user, dialog, group } = await openPlan({ executeClean });
      expect(within(group).getByRole('checkbox', { name: TEMP_B.path })).not.toBeChecked();
      await user.click(within(dialog).getByRole('button', { name: 'Delete 2.0 GB' }));
      await within(dialog).findByText('freed');
      expect(executeClean.mock.calls[0]![0].adminPaths).toEqual([]);
    });

    it('are sent when ticked, and a No to Windows is reported calmly', async () => {
      const report = reportFor(items);
      report.items[1] = {
        ...report.items[1]!,
        status: 'failed',
        deletedBytes: 0,
        errorCount: 1,
        reason: 'admin-declined',
      };
      report.deletedBytes = TEMP_A.bytes;
      const executeClean = vi.fn<DustApi['executeClean']>(async () => ({ ok: true, report }));
      const { user, dialog, group } = await openPlan({ executeClean });
      await user.click(within(group).getByRole('checkbox', { name: TEMP_B.path }));
      await user.click(within(dialog).getByRole('button', { name: 'Delete 3.0 GB' }));
      expect(await within(dialog).findByText(/1 item was left alone/)).toBeInTheDocument();
      expect(within(dialog).queryByText(/could not be fully cleaned/)).not.toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: /administrator/ })).not.toBeInTheDocument();
      expect(executeClean.mock.calls[0]![0].adminPaths).toEqual([TEMP_B.path]);
    });

    it('need the confirmation again when one marked Review is ticked, and never show a size of zero', async () => {
      const dump = { ...adminItem, path: 'C:\\Windows\\Minidump', bytes: 0, grade: 'review' as const };
      const { user, dialog, group } = await openPlan({}, [dump]);
      expect(within(group).getByText('Size not known yet')).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: /^Delete / })).toBeDisabled();
      await user.click(within(group).getByRole('checkbox', { name: dump.path }));
      expect(within(dialog).getByRole('button', { name: 'Delete 1 item' })).toBeDisabled();
      await user.click(within(dialog).getByRole('checkbox', { name: /marked Review/ }));
      expect(within(dialog).getByRole('button', { name: 'Delete 1 item' })).toBeEnabled();
    });
  });

  it.each([
    [12, '12 recent items were kept because they may still be in use.'],
    [1, '1 recent item was kept because it may still be in use.'],
    [0, null],
  ])('says how many recent items were kept (%i)', async (keptRecent, line) => {
    const user = userEvent.setup();
    const items = [previewItem(TEMP_A)];
    const report = reportFor(items);
    report.items[0] = { ...report.items[0]!, folderKept: true, keptRecent };
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(items) }),
      executeClean: async () => ({ ok: true, report }),
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: /^Delete / }));

    expect(await within(dialog).findByText('freed')).toBeInTheDocument();
    if (line === null) expect(within(dialog).queryByText(/recent item/)).not.toBeInTheDocument();
    else expect(within(dialog).getByText(line)).toBeInTheDocument();
  });

  it('explains every item in the plan, in place', async () => {
    const user = userEvent.setup();
    const items = [previewItem(TEMP_A, { about: { kind: 'temp' } })];
    await openResults({ previewClean: async () => ({ ok: true, preview: previewFor(items) }) });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog', { name: 'Review and clean' });
    const list = await within(dialog).findByRole('list', { name: 'Deleted right away, by program' });
    const row = within(list).getByRole('group');
    expect(row).toHaveTextContent('Temporary files');
    expect(row).toHaveTextContent(TEMP_A.path);
    expect(row).toHaveTextContent('Something you saved in this folder yourself would be lost.');
  });

  it('says review items are kept for undo, and undoes the clean from the summary', async () => {
    const user = userEvent.setup();
    const items = [previewItem(TEMP_A), previewItem(CACHE_REVIEW)];
    const report = reportFor(items, {
      deletedBytes: TEMP_A.bytes,
      heldBytes: CACHE_REVIEW.bytes,
      holdSessionId: 'plan-1',
    });
    report.items[1] = { ...report.items[1]!, deletedBytes: 0, heldBytes: CACHE_REVIEW.bytes };
    const undoHolding = vi.fn<DustApi['undoHolding']>(async () => ({
      ok: true,
      restored: 1,
      conflicts: [],
      failed: 0,
    }));
    await openResults({
      previewClean: async () => ({ ok: true, preview: previewFor(items) }),
      executeClean: async () => ({ ok: true, report }),
      getHolding: async () => ({
        sessions: [
          { id: 'plan-1', createdAt: Date.now(), expiresAt: Date.now() + 3 * 86_400_000, bytes: 300 * MB, items: 1 },
        ],
        totalBytes: 300 * MB,
        retentionDays: 3,
        retentionChoices: [1, 3, 7, 30],
      }),
      undoHolding,
    });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    const kept = await within(dialog).findByRole('region', { name: 'Kept for 3 days' });
    expect(kept).toHaveTextContent('Moved aside so you can undo');
    expect(kept).toHaveTextContent('300 MB');
    await user.click(within(dialog).getByRole('checkbox', { name: 'I have checked the items marked Review.' }));
    await user.click(within(dialog).getByRole('button', { name: /^Delete / }));

    expect(await within(dialog).findByText(/is kept until .* so you can undo this clean/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Undo' }));
    expect(undoHolding).toHaveBeenCalledWith('plan-1');
    expect(await within(dialog).findByText(/Restored 1 item to where it was/)).toBeInTheDocument();
  });

  it('explains a refused plan and can try again', async () => {
    const user = userEvent.setup();
    const previewClean = vi
      .fn<DustApi['previewClean']>()
      .mockResolvedValueOnce({ ok: false, reason: 'busy', running: 'analyze' })
      .mockResolvedValue({ ok: true, preview: previewFor(planItems) });
    await openResults({ previewClean });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/A scan is running right now/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByRole('button', { name: 'Delete 3.5 GB' })).toBeInTheDocument();
    expect(previewClean).toHaveBeenCalledTimes(2);
  });

  it('keeps the list when the dialog is cancelled', async () => {
    const user = userEvent.setup();
    const executeClean = vi.fn<DustApi['executeClean']>();
    await openResults({ previewClean: async () => ({ ok: true, preview: previewFor(planItems) }), executeClean });
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(executeClean).not.toHaveBeenCalled();
    expect(footer()).toHaveTextContent('3.5 GB selected');
    // Focus goes back to the button that opened it.
    expect(screen.getByRole('button', { name: 'Review and clean' })).toHaveFocus();
  });
});

describe('Quick clean', () => {
  it('builds a quick plan from Home, shows its scope, and cancels the scan if closed early', async () => {
    const user = userEvent.setup();
    const cancelScan = vi.fn(async () => {});
    const previewClean = vi.fn<DustApi['previewClean']>(() => new Promise(() => {}));
    const api = makeApi({
      cancelScan,
      previewClean,
      getResultCategories: async () => ({
        source: 'snapshot',
        root: 'C:\\',
        finishedAt: Date.now() - 60_000,
        status: 'complete',
        rulesStale: false,
        depthLimited: false,
        categories: [categoryRow('temp', GB, 2)],
      }),
    });
    render(<App api={api} />);
    await user.click(await screen.findByRole('button', { name: 'Quick clean' }));
    expect(previewClean).toHaveBeenCalledWith({ scope: 'quick' });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/never touches project folders/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(cancelScan).toHaveBeenCalled();
  });

  it('asks for the quick plan once, even when the dialog mounts twice', async () => {
    const user = userEvent.setup();
    const previewClean = vi.fn<DustApi['previewClean']>(async () => ({
      ok: true,
      preview: previewFor([previewItem(TEMP_A)], { source: 'targeted' }),
    }));
    const api = makeApi({
      previewClean,
      getResultCategories: async () => ({
        source: 'snapshot',
        root: 'C:\\',
        finishedAt: Date.now() - 60_000,
        status: 'complete',
        rulesStale: false,
        depthLimited: false,
        categories: [categoryRow('temp', GB, 2)],
      }),
    });
    // Development builds run every effect twice; a second quick scan would be refused as busy.
    render(
      <StrictMode>
        <App api={api} />
      </StrictMode>,
    );
    await user.click(await screen.findByRole('button', { name: 'Quick clean' }));
    expect(await screen.findByRole('button', { name: 'Delete 2.0 GB' })).toBeInTheDocument();
    expect(previewClean).toHaveBeenCalledTimes(1);
  });
});

describe('Scan view', () => {
  function startRun(patch: Record<string, unknown> = {}) {
    act(() => {
      useScanStore.getState().applyPatches(
        new Map([
          [
            'run-1',
            {
              root: 'C:\\',
              startedAt: Date.now() - 65_000,
              progress: {
                filesScanned: 645_475,
                bytesSeen: 93 * GB,
                currentPath: `C:\\Users\\x\\AppData\\Local\\${'Deep\\'.repeat(30)}file.tmp`,
                dirsCompleted: 1,
                errors: 0,
                elapsedMs: 1000,
                areas: [
                  { name: 'Users', bytes: 60 * GB },
                  { name: 'Windows', bytes: 23 * GB },
                ],
              },
              categories: [categoryRow('temp', GB, 3)],
              ...patch,
            },
          ],
        ]),
      );
    });
  }

  it('shows how much of the drive is read, by folder, with the time and a shortened path', async () => {
    const api = makeApi({ getResultsSummary: async () => summary() });
    render(<App api={api} />);
    startRun();
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: 186 * GB });
    });
    expect(await screen.findByText(/645,475 files in 1 folders/)).toBeInTheDocument();
    expect(screen.getByText(/^01:0\d$|01:0\d/)).toBeInTheDocument();
    expect(screen.getByText('93 GB of 186 GB read')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Reading C:\\' })).toHaveAttribute('aria-valuenow', '50');
    const folders = screen.getByRole('list', { name: 'Read so far, by folder' });
    expect(folders).toHaveTextContent('Users60 GB');
    expect(folders).toHaveTextContent('Everything else10 GB');
    const path = document.querySelector('p[title^="C:\\\\Users"]')!;
    expect(path.textContent).toContain('…');
    expect(path.textContent!.length).toBeLessThanOrEqual(72);
  });

  it('lists what it finds while it finds it, and marks the finished step', async () => {
    render(<App api={makeApi()} />);
    startRun({
      finalizing: true,
      found: {
        items: 12,
        bytes: 4 * GB,
        latest: [
          { path: CACHE_SAFE.path, owner: 'Google Chrome', kind: 'web-data', bytes: 500 * MB, grade: 'safe' },
          { path: CACHE_REVIEW.path, owner: 'Unknown', kind: 'named-cache', bytes: 300 * MB, grade: 'review' },
        ],
      },
    });
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: 186 * GB });
    });
    const found = await screen.findByRole('list', { name: 'Latest items found' });
    expect(within(found).getByText('Google Chrome')).toBeInTheDocument();
    expect(within(found).getByText('Web cache')).toBeInTheDocument();
    expect(within(found).getAllByText('Take a look first')).toHaveLength(1);
    expect(screen.getByText('12 items, 4.0 GB')).toBeInTheDocument();
    const steps = within(screen.getByRole('list', { name: 'Steps of the scan' })).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent!.split(':')[0])).toEqual(['Done', 'In progress', 'Waiting']);
  });

  it('cancels the scan on request', async () => {
    const user = userEvent.setup();
    const cancelScan = vi.fn(async () => {});
    render(<App api={makeApi({ cancelScan })} />);
    startRun();
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: null });
    });
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(cancelScan).toHaveBeenCalled();
  });

  it('goes to the results of a cancelled scan with a notice, after reading them again', async () => {
    const getResultsSummary = vi.fn<DustApi['getResultsSummary']>(async () => summary({ status: 'cancelled' }));
    render(<App api={makeApi({ getResultsSummary })} />);
    startRun();
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: null });
    });
    await screen.findByText(/645,475 files/);
    startRun({ outcome: { type: 'finished', status: 'cancelled' } });
    expect(await screen.findByText('Scan cancelled. Showing what was found.')).toBeInTheDocument();
    expect(useNavStore.getState().params.cleanup).toEqual({ view: 'results', root: 'C:\\' });
    expect(getResultsSummary).toHaveBeenCalled();
  });

  it('opens a scan that is already finished when the page mounts', async () => {
    render(<App api={makeApi({ getResultsSummary: async () => summary() })} />);
    startRun({ outcome: { type: 'finished', status: 'complete' } });
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: null });
    });
    expect(await screen.findByRole('list', { name: 'Items that can be cleaned' })).toBeInTheDocument();
  });

  it('shows a failed scan in plain words with a way to retry', async () => {
    const startAnalyze = vi.fn(async () => ({ ok: true as const, runId: 'run-2' }));
    const user = userEvent.setup();
    render(<App api={makeApi({ startAnalyze })} />);
    startRun({ outcome: { type: 'failed', message: 'The drive went away.' } });
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'C:\\', runId: 'run-1', usedBytes: null });
    });
    expect(await screen.findByText('The scan did not finish')).toBeInTheDocument();
    expect(screen.getByText('The drive went away.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(startAnalyze).toHaveBeenCalledWith('C:\\');
  });

  it('says in plain words that a drive could not be read', async () => {
    render(<App api={makeApi()} />);
    startRun({ outcome: { type: 'failed', message: 'D:\\ could not be read', reason: 'unreadable' } });
    act(() => {
      useNavStore.getState().navigate('cleanup', { view: 'scan', root: 'D:\\', runId: 'run-1', usedBytes: null });
    });
    expect(await screen.findByText('Dust could not read D:. Nothing was changed.')).toBeInTheDocument();
  });

  it('opens the running scan from the sidebar', async () => {
    const user = userEvent.setup();
    render(<App api={makeApi()} />);
    startRun();
    await user.click(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Clean up' }),
    );
    // Home, kept behind this page, names the number of files too.
    expect(await screen.findByText(/645,475 files in/)).toBeInTheDocument();
  });
});
