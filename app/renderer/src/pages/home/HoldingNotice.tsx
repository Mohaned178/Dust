import { useEffect, useState } from 'react';
import { useApi } from '../../lib/api';
import { formatBytes, formatDay } from '../../lib/format';
import { refreshHolding, useHoldingStore } from '../../stores/holding';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';

/** One line on Home while past cleans can still be undone; hidden when nothing is kept. */
export function HoldingNotice() {
  const api = useApi();
  const holding = useHoldingStore((state) => state.state);
  const [emptying, setEmptying] = useState(false);

  useEffect(() => {
    void refreshHolding(api);
  }, [api]);

  if (holding === null || holding.totalBytes === 0) return null;
  const lastExpiry = Math.max(...holding.sessions.map((session) => session.expiresAt));

  const empty = async () => {
    setEmptying(true);
    try {
      await api.emptyHolding(null);
    } catch {
      /* the line stays, so the user can try again */
    }
    await refreshHolding(api);
    setEmptying(false);
  };

  return (
    <Notice
      action={
        <Button variant="secondary" loading={emptying} onClick={() => void empty()}>
          Empty now
        </Button>
      }
    >
      {formatBytes(holding.totalBytes)} from recent cleans is kept until {formatDay(lastExpiry)} so you can undo. It is
      freed then, or now if you empty it.
    </Notice>
  );
}
