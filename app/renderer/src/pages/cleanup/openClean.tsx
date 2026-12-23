import { Suspense, lazy } from 'react';
import type { useDialogs } from '../../app/dialogs';
import type { CleanDialogProps } from './CleanDialog';
import type { ShrinkDialogProps } from './ShrinkDialog';
import type { WindowsDialogProps } from './WindowsDialog';

// The dialog is its own chunk: it is fetched the first time someone starts a clean, not with the app.
const CleanDialog = lazy(() => import('./CleanDialog').then((m) => ({ default: m.CleanDialog })));

const WindowsDialog = lazy(() => import('./WindowsDialog').then((m) => ({ default: m.WindowsDialog })));
const ShrinkDialog = lazy(() => import('./ShrinkDialog').then((m) => ({ default: m.ShrinkDialog })));

/** Opens the Clean dialog through the dialog host. */
export function openCleanDialog(
  dialogs: ReturnType<typeof useDialogs>,
  props: Omit<CleanDialogProps, 'open' | 'onClose'>,
): void {
  dialogs.open(({ open, close }) => (
    <Suspense fallback={null}>
      <CleanDialog {...props} open={open} onClose={close} />
    </Suspense>
  ));
}

export function openShrinkDialog(
  dialogs: ReturnType<typeof useDialogs>,
  props: Omit<ShrinkDialogProps, 'open' | 'onClose'>,
): void {
  dialogs.open(({ open, close }) => (
    <Suspense fallback={null}>
      <ShrinkDialog {...props} open={open} onClose={close} />
    </Suspense>
  ));
}

export function openWindowsDialog(
  dialogs: ReturnType<typeof useDialogs>,
  props: Omit<WindowsDialogProps, 'open' | 'onClose'>,
): void {
  dialogs.open(({ open, close }) => (
    <Suspense fallback={null}>
      <WindowsDialog {...props} open={open} onClose={close} />
    </Suspense>
  ));
}
