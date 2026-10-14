import { useEffect, useState } from 'react';
import { useApi } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { refreshHolding, useHoldingStore } from '../../stores/holding';
import { Button } from '../../ui/Button';
import { Card, CardHeader } from '../../ui/Card';
import { SegmentedControl } from '../../ui/SegmentedControl';

const DEFAULT_CHOICES = [1, 3, 7, 30];

/** How long a clean stays undoable, and a way to free that space now. */
export function HoldingCard() {
  const api = useApi();
  const holding = useHoldingStore((state) => state.state);
  const setState = useHoldingStore((state) => state.setState);
  const [emptying, setEmptying] = useState(false);

  useEffect(() => {
    void refreshHolding(api);
  }, [api]);

  const choices = holding?.retentionChoices ?? DEFAULT_CHOICES;
  const days = holding?.retentionDays ?? 3;
  const keptBytes = holding?.totalBytes ?? 0;

  const choose = (value: string) => {
    void api.setHoldingRetention(Number(value)).then(setState, () => {});
  };

  const empty = async () => {
    setEmptying(true);
    try {
      await api.emptyHolding(null);
    } catch {
      /* the amount stays, so the user can try again */
    }
    await refreshHolding(api);
    setEmptying(false);
  };

  return (
    <Card role="region" aria-labelledby="settings-undo">
      <CardHeader title={<span id="settings-undo">Undo after cleaning</span>} />
      <div className="flex flex-col gap-3 px-4 pb-4">
        <p className="text-body text-ink-2">
          Items marked Review are kept for a while after a clean, so you can undo it. Caches and other items that come
          back on their own are deleted right away.
        </p>
        <SegmentedControl
          label="Keep cleaned items for"
          options={choices.map((choice) => ({
            value: String(choice),
            label: `${choice} ${choice === 1 ? 'day' : 'days'}`,
          }))}
          value={String(days)}
          onChange={choose}
        />
        <div className="flex items-center justify-between gap-4">
          <p className="text-body text-ink-2" role="status">
            {keptBytes === 0 ? 'Nothing is kept right now.' : `${formatBytes(keptBytes)} is kept right now.`}
          </p>
          <Button variant="secondary" loading={emptying} disabled={keptBytes === 0} onClick={() => void empty()}>
            Empty now
          </Button>
        </div>
      </div>
    </Card>
  );
}
