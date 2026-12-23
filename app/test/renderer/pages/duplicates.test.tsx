import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../../../renderer/src/app/App';
import { useNavStore } from '../../../renderer/src/app/nav';
import type { DuplicatesState, DustApi, FindDuplicatesResult } from '../../../src/shared/ipc';
import { makeApi, makeCleanPreview, makeCleanReport, makeDuplicateResult } from '../fakes';

const ROOT = 'C:\\';
const NEWEST = 'C:\\Users\\x\\Videos\\trip.mp4';
const MIDDLE = 'C:\\Users\\x\\Desktop\\trip.mp4';
const OLDEST = 'C:\\Users\\x\\Downloads\\trip (1).mp4';
const ISO_OLD = 'C:\\Users\\x\\Downloads\\disk.iso';

const done = (): DuplicatesState => ({ running: null, result: makeDuplicateResult() });
const searching = (files: number): DuplicatesState => ({
  running: { root: ROOT, progress: { phase: 'listing', files, doneBytes: 0, totalBytes: 0 } },
  result: null,
});

async function open(overrides: Partial<DustApi> = {}) {
  const api = makeApi(overrides);
  render(<App api={api} />);
  act(() => useNavStore.getState().navigate('cleanup', { view: 'duplicates', root: ROOT }));
  await screen.findByRole('heading', { level: 1, name: 'Duplicate files' });
  return api;
}

const box = (path: string) =>
  screen.getByRole('checkbox', { name: (name) => name === `Delete ${path}` || name.startsWith(`Delete ${path}.`) });
const boxes = () => screen.getAllByRole('checkbox');

describe('Duplicate files: searching', () => {
  it('is reachable from Clean up', async () => {
    const user = userEvent.setup();
    render(<App api={makeApi()} />);
    act(() => useNavStore.getState().navigate('cleanup', { view: 'results', root: ROOT }));
    await user.click(await screen.findByRole('button', { name: 'Duplicate files' }));
    expect(await screen.findByRole('button', { name: 'Find duplicates' })).toBeInTheDocument();
  });

  it('starts, shows both kinds of progress, and stops', async () => {
    const user = userEvent.setup();
    let finish: (value: FindDuplicatesResult) => void = () => {};
    let state: DuplicatesState = { running: null, result: null };
    const stopDuplicates = vi.fn(async () => {});
    await open({
      findDuplicates: () => {
        state = searching(1234);
        return new Promise((resolve) => (finish = resolve));
      },
      getDuplicates: async () => state,
      stopDuplicates,
    });
    await user.click(await screen.findByRole('button', { name: 'Find duplicates' }));
    expect(await screen.findByText('Looking through your folders, 1,234 files so far')).toBeInTheDocument();
    state = {
      running: { root: ROOT, progress: { phase: 'comparing', files: 2000, doneBytes: 1024, totalBytes: 4096 } },
      result: null,
    };
    expect(await screen.findByText('Comparing 1.0 KB of 4.0 KB')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Comparing files' })).toHaveAttribute('aria-valuenow', '25');
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(stopDuplicates).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true, result: makeDuplicateResult({ stopped: true, skipped: 2 }) }));
    expect(screen.getByText('You stopped the search, so there can be more copies.')).toBeInTheDocument();
    expect(screen.getByText('2 files could not be read, so they were not compared.')).toBeInTheDocument();
  });

  it('picks up a running search, and does not poll while the page is hidden', async () => {
    let state = searching(5);
    const getDuplicates = vi.fn(async () => state);
    await open({ getDuplicates });
    expect(await screen.findByText('Looking through your folders, 5 files so far')).toBeInTheDocument();
    await waitFor(() => expect(getDuplicates.mock.calls.length).toBeGreaterThan(2));
    act(() => useNavStore.getState().navigate('home'));
    const calls = getDuplicates.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(getDuplicates.mock.calls.length).toBe(calls);
    state = done();
    act(() => useNavStore.getState().navigate('cleanup'));
    expect(await screen.findByText('450 MB would come free if only one copy of each file stayed')).toBeInTheDocument();
  });

  it('says when nothing was found', async () => {
    await open({ getDuplicates: async () => ({ running: null, result: makeDuplicateResult({ groups: [] }) }) });
    expect(await screen.findByText('No duplicates found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Search again' })).toBeInTheDocument();
  });

  it('says when there was nothing to compare, as on a drive with only games', async () => {
    const result = makeDuplicateResult({ groups: [], files: 0 });
    await open({ getDuplicates: async () => ({ running: null, result }) });
    expect(await screen.findByText('Nothing to compare')).toBeInTheDocument();
    expect(screen.queryByText('No duplicates found')).not.toBeInTheDocument();
  });

  it.each([
    ['busy', 'Dust is busy'],
    ['failed', 'Dust could not look for duplicates'],
  ] as const)('explains a search that is %s', async (reason, title) => {
    const user = userEvent.setup();
    await open({ findDuplicates: async () => ({ ok: false, reason }) });
    await user.click(await screen.findByRole('button', { name: 'Find duplicates' }));
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('Duplicate files: choosing', () => {
  it('starts with nothing ticked, and every copy stays', async () => {
    await open({ getDuplicates: async () => done() });
    await screen.findByRole('tree', { name: 'Identical files' });
    expect(boxes()).toHaveLength(5);
    for (const checkbox of boxes()) expect(checkbox).not.toBeChecked();
    expect(screen.getAllByText('Stays')).toHaveLength(5);
    expect(screen.getByText('200 MB each · 3 copies')).toBeInTheDocument();
    expect(screen.getByText('400 MB can be freed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review and clean' })).toBeDisabled();
  });

  it('cannot tick the last copy with the mouse, the keyboard or the bulk action', async () => {
    const user = userEvent.setup();
    await open({ getDuplicates: async () => done() });
    await screen.findByRole('tree');
    await user.click(box(MIDDLE));
    await user.click(box(OLDEST));
    expect(box(NEWEST)).toBeDisabled();
    expect(box(NEWEST)).toHaveAccessibleName(`Delete ${NEWEST}. One copy always stays`);
    expect(screen.getByText('One copy always stays')).toBeInTheDocument();
    await user.click(box(NEWEST));
    expect(box(NEWEST)).not.toBeChecked();

    const row = screen.getByRole('treeitem', { name: `${NEWEST}, stays` });
    act(() => row.focus());
    fireEvent.keyDown(row, { key: ' ' });
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(box(NEWEST)).not.toBeChecked();
    // The same keys do work on a copy that can be changed.
    const other = screen.getByRole('treeitem', { name: `${MIDDLE}, will be deleted` });
    act(() => other.focus());
    fireEvent.keyDown(other, { key: ' ' });
    expect(box(MIDDLE)).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await user.click(box(NEWEST));
    await user.click(screen.getByRole('button', { name: 'Select all but the newest' }));
    expect(box(NEWEST)).not.toBeChecked();
    expect(box(MIDDLE)).toBeChecked();
    expect(box(OLDEST)).toBeChecked();
    expect(box(ISO_OLD)).toBeChecked();
    expect(screen.getByRole('button', { name: 'Review and clean' }).parentElement).toHaveTextContent(
      '3 copies, 450 MB selected',
    );
  });

  it('shows a copy in its folder and keeps the ticks when the page is left', async () => {
    const user = userEvent.setup();
    const revealPath = vi.fn(async () => {});
    await open({ getDuplicates: async () => done(), revealPath });
    await screen.findByRole('tree');
    await user.click(screen.getByRole('button', { name: `Show in folder: ${OLDEST}` }));
    expect(revealPath).toHaveBeenCalledWith(OLDEST);
    await user.click(box(OLDEST));
    act(() => useNavStore.getState().navigate('home'));
    act(() => useNavStore.getState().navigate('cleanup'));
    expect(box(OLDEST)).toBeChecked();
  });

  it('asks to clean exactly the ticked paths and drops the ticks of deleted files', async () => {
    const user = userEvent.setup();
    let state = done();
    const item = {
      ...makeCleanPreview().items[0]!,
      ruleId: 'duplicate-files',
      category: 'large-files' as const,
      path: OLDEST,
      name: 'trip (1).mp4',
      grade: 'review' as const,
      recovery: { kind: 'junk' as const, text: `An identical copy stays at ${NEWEST}` },
    };
    const previewClean = vi.fn<DustApi['previewClean']>(async () => ({
      ok: true,
      preview: makeCleanPreview({ items: [item] }),
    }));
    await open({
      getDuplicates: async () => state,
      previewClean,
      executeClean: async () => {
        const result = makeDuplicateResult();
        result.groups[0]!.files = result.groups[0]!.files.filter((file) => file.path !== OLDEST);
        state = { running: null, result };
        return { ok: true, report: makeCleanReport({ scope: 'duplicates', items: [] }) };
      },
    });
    await screen.findByRole('tree');
    await user.click(box(OLDEST));
    await user.click(box(ISO_OLD));
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete duplicate files' });
    expect(previewClean).toHaveBeenCalledWith({ scope: 'duplicates', root: ROOT, paths: [OLDEST, ISO_OLD] });
    expect(await within(dialog).findByText(`An identical copy stays at ${NEWEST}`)).toBeInTheDocument();
    expect(within(dialog).getByText('Duplicate files')).toBeInTheDocument();
    expect(within(dialog).getByText('Each copy is checked again right before it is deleted.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: 'I have checked the items marked Review.' }));
    await user.click(within(dialog).getByRole('button', { name: /^Delete/ }));
    await user.click(await within(dialog).findByRole('button', { name: 'Done' }));
    await waitFor(() => expect(boxes()).toHaveLength(4));
    expect(box(ISO_OLD)).toBeChecked();
    expect(box(MIDDLE)).not.toBeChecked();
  });

  it('reads the list again after Undo, when the backend has dropped it', async () => {
    const user = userEvent.setup();
    let state = done();
    await open({
      getDuplicates: async () => state,
      executeClean: async () => ({
        ok: true,
        report: makeCleanReport({ scope: 'duplicates', items: [], heldBytes: 1024, holdSessionId: 's1' }),
      }),
      undoHolding: async () => {
        state = { running: null, result: null };
        return { ok: true, restored: 1, conflicts: [], failed: 0 };
      },
    });
    await screen.findByRole('tree');
    await user.click(box(OLDEST));
    await user.click(screen.getByRole('button', { name: 'Review and clean' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete duplicate files' });
    await user.click(await within(dialog).findByRole('button', { name: /^Delete/ }));
    await user.click(await within(dialog).findByRole('button', { name: 'Undo' }));
    expect(await within(dialog).findByText(/Search again to see them in Duplicate files\./)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'Find duplicates' })).toBeInTheDocument();
  });
});
