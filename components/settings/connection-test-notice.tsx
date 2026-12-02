'use client';

/**
 * The result of testing a service's credentials, shown under its key field:
 * one look for every settings panel, readable in light and dark themes, and
 * announced to assistive technology (a failure interrupts, a success waits).
 */
import { CheckCircle2, XCircle } from 'lucide-react';

import { cn } from '@/lib/utils';

export function ConnectionTestNotice({
  status,
  message,
  className,
}: {
  /** Anything but `success` and `error` shows the message without a verdict. */
  status: string;
  message?: string | null;
  className?: string;
}) {
  if (!message) return null;
  const success = status === 'success';
  const failure = status === 'error';
  return (
    <div
      role={failure ? 'alert' : 'status'}
      className={cn(
        'overflow-hidden rounded-lg border border-transparent p-3 text-sm',
        success &&
          'border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-950/50 dark:text-green-400',
        failure &&
          'border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/50 dark:text-red-400',
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        {success && <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
        {failure && <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
        <p className="min-w-0 flex-1 break-all">{message}</p>
      </div>
    </div>
  );
}
