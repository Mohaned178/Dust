import { useCallback, useEffect, useMemo, useState } from 'react';
import type { StartupEntry, StartupListState, StartupToggleRefusal } from '../../../../src/shared/ipc';
import { useDialogs } from '../../app/dialogs';
import { useApi } from '../../lib/api';
import { filterEntries, moveEntry, patchEntry, summaryText, withDetails } from '../../lib/startup';
import type { StartupFilter } from '../../lib/startup';
import { useStartupStore } from '../../stores/startup';
import { Card } from '../../ui/Card';
import { EmptyState, ErrorState } from '../../ui/EmptyState';
import { Notice } from '../../ui/Notice';
import { PageHeader } from '../../ui/PageHeader';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Skeleton } from '../../ui/Skeleton';
import { useToast } from '../../ui/toast-store';
import { StartupEnableDialog } from './StartupDialogs';
import { StartupRow } from './StartupRow';

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
] as const;

const EMPTY_TEXT: Record<StartupFilter, string> = {
  all: 'No apps start with Windows.',
  on: 'Nothing is turned on.',
  off: 'Nothing is turned off.',
};

const REFUSAL_TEXT: Record<StartupToggleRefusal, string> = {
  'not-found': 'That entry is gone. The list was refreshed.',
  protected: 'Dust protects this entry, so it cannot be turned off.',
  'needs-admin': 'This entry can only be changed when Dust is started as administrator. You can do that from Settings.',
  conflict: 'Windows or another app changed this entry. The list was refreshed.',
  'windows-disabled': 'You turned this off in Windows settings.',
  failed: 'Windows did not allow this change.',
  declined: 'Nothing was changed. This app starts for everyone on this PC, so Windows asks for approval first.',
};

export function StartupPage() {
  const api = useApi();
  const dialogs = useDialogs();
  const toast = useToast();
  const list = useStartupStore((state) => state.list);
  const details = useStartupStore((state) => state.details);
  const load = useStartupStore((state) => state.load);
  const [filter, setFilter] = useState<StartupFilter>('all');
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [refusal, setRefusal] = useState<StartupToggleRefusal | null>(null);

  // Shows the last list at once and reads it again behind it; a hidden page stops doing this.
  useEffect(() => {
    void load(api);
  }, [api, load]);

  const state = list.data?.ok === true ? list.data.state : null;
  const failure = list.data?.ok === false ? list.data.message : list.error;
  // The list stays as the backend sent it; publishers and icons are laid over it only for display.
  const shown = useMemo(() => (state === null ? null : withDetails(state, details)), [state, details]);
  const entries = useMemo(() => (shown === null ? [] : filterEntries(shown.entries, filter)), [shown, filter]);

  const setBusyFor = useCallback((id: string, on: boolean) => {
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const current = () => {
    const result = useStartupStore.getState().list.data;
    return result?.ok === true ? result.state : null;
  };
  const apply = (next: StartupListState) => useStartupStore.getState().setState(next);

  const undo = useCallback(
    async (entry: StartupEntry) => {
      setBusyFor(entry.id, true);
      setRefusal(null);
      try {
        const result = await api.enableStartupEntry(entry.id);
        if (result.ok) {
          useStartupStore.getState().setState(result.state);
          toast({ title: `${entry.name} turned on` });
        } else {
          setRefusal(result.reason);
        }
      } catch {
        setRefusal('failed');
      } finally {
        setBusyFor(entry.id, false);
      }
    },
    [api, setBusyFor, toast],
  );

  const openEnableDialog = useCallback(
    (entry: StartupEntry) =>
      dialogs.open(({ open, close }) => (
        <StartupEnableDialog
          open={open}
          onClose={close}
          entry={entry}
          onConfirm={async () => {
            const result = await api.enableStartupEntry(entry.id);
            if (!result.ok) return REFUSAL_TEXT[result.reason];
            useStartupStore.getState().setState(result.state);
            toast({ title: `${entry.name} turned on`, description: 'It starts at your next sign-in.' });
            return null;
          }}
        />
      )),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, dialogs.open, toast],
  );

  const runToggle = useCallback(
    async (entry: StartupEntry, next: boolean) => {
      // Undo only this entry, so details and other changes that arrived meanwhile stay.
      const revert = () => {
        const latest = current();
        if (latest !== null)
          apply(patchEntry(latest, entry.id, { state: entry.state, disabledKind: entry.disabledKind }));
      };
      setBusyFor(entry.id, true);
      setRefusal(null);
      const before = current();
      if (before !== null) apply(moveEntry(before, entry.id, next));
      try {
        const result = next ? await api.enableStartupEntry(entry.id) : await api.disableStartupEntry(entry.id);
        if (result.ok) {
          apply(result.state);
          if (next) {
            toast({ title: `${entry.name} turned on` });
          } else {
            toast({
              title: `${entry.name} turned off`,
              description: 'It will not start with Windows.',
              action: { label: 'Undo', onAction: () => void undo(entry) },
            });
          }
          return;
        }
        revert();
        switch (result.reason) {
          case 'windows-disabled':
            openEnableDialog({ ...entry, disabledKind: 'windows' });
            break;
          case 'not-found':
          case 'conflict':
            setRefusal(result.reason);
            void load(api, true);
            break;
          default:
            setRefusal(result.reason);
        }
      } catch {
        revert();
        setRefusal('failed');
      } finally {
        setBusyFor(entry.id, false);
      }
    },
    [api, load, openEnableDialog, setBusyFor, toast, undo],
  );

  const onToggle = useCallback(
    (entry: StartupEntry, next: boolean) => {
      if (entry.protected) return;
      if (entry.disabledKind === 'windows') {
        if (next) openEnableDialog(entry);
        return;
      }
      void runToggle(entry, next);
    },
    [openEnableDialog, runToggle],
  );

  let body;
  if (shown === null) {
    body =
      failure != null ? (
        <ErrorState
          title="Dust could not read your startup apps"
          description="Check that Windows is working normally, then try again."
          onRetry={() => void load(api, true)}
        />
      ) : (
        <div className="flex flex-col gap-2 p-4" aria-busy="true">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-10 w-full" />
          ))}
        </div>
      );
  } else if (shown.counts.total === 0) {
    body = <EmptyState title="No apps start with Windows" description="Nothing is set to run when you sign in." />;
  } else if (entries.length === 0) {
    body = <EmptyState title={EMPTY_TEXT[filter]} />;
  } else {
    body = (
      <ul aria-label="Startup apps" className="divide-y divide-border">
        {entries.map((entry) => (
          <StartupRow key={entry.id} entry={entry} busy={busy.has(entry.id)} onToggle={onToggle} />
        ))}
      </ul>
    );
  }

  return (
    <>
      <PageHeader
        title="Startup"
        subtitle={shown === null ? 'Choose what starts with Windows.' : summaryText(shown.counts)}
        actions={
          shown !== null && shown.counts.total > 0 ? (
            <SegmentedControl label="Show startup apps" options={FILTERS} value={filter} onChange={setFilter} />
          ) : null
        }
      />
      <div className="flex flex-col gap-4">
        {refusal !== null ? (
          // Saying No to Windows is a choice, not a problem.
          <Notice variant={refusal === 'declined' ? 'info' : 'warning'}>{REFUSAL_TEXT[refusal]}</Notice>
        ) : null}
        {failure != null && shown !== null ? (
          <Notice variant="warning">Dust could not refresh the list. These are the apps it saw last.</Notice>
        ) : null}
        <Card className="overflow-hidden">{body}</Card>
      </div>
    </>
  );
}
