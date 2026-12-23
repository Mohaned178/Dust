import { cn } from '../lib/cn';
import { InfoIcon, SuccessIcon } from './icons';

export type StepState = 'waiting' | 'active' | 'done' | 'partial';

const WORDS: Record<StepState, string> = {
  waiting: 'Waiting',
  active: 'In progress',
  done: 'Done',
  partial: 'Partly done',
};

/** Where one step of a longer job stands. The word is there for screen readers. */
export function StepIcon({ state, className }: { state: StepState; className?: string }) {
  return (
    <span className={cn('flex size-5 shrink-0 items-center justify-center', className)}>
      <span className="sr-only">{WORDS[state]}: </span>
      {state === 'done' ? <SuccessIcon className="size-5 text-safe" aria-hidden="true" /> : null}
      {state === 'partial' ? <InfoIcon className="size-5 text-review" aria-hidden="true" /> : null}
      {state === 'active' ? (
        <span
          className="flex size-4 items-center justify-center rounded-full border-2 border-accent"
          aria-hidden="true"
        >
          <span className="dust-pulse size-1.5 rounded-full bg-accent" />
        </span>
      ) : null}
      {state === 'waiting' ? (
        <span className="size-4 rounded-full border-2 border-border-strong" aria-hidden="true" />
      ) : null}
    </span>
  );
}
