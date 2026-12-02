'use client';

/**
 * The text box every credential in the settings panels is typed into: masked
 * by default, with a show/hide toggle that reveals only what is being typed
 * (a saved key is never sent back to the browser), and cleaned of what a paste
 * brings along (see `normalizeSecretInput`).
 *
 * It does not save anything and does not render the storage hint: a panel that
 * uses it renders `<CredentialStorageHint />` once for all of its fields.
 */
import { useState, type ComponentProps } from 'react';
import { Eye, EyeOff } from 'lucide-react';

import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/hooks/use-i18n';
import { normalizeSecretInput } from '@/lib/model-settings/secret-input';
import { cn } from '@/lib/utils';

export interface SecretInputProps extends Omit<
  ComponentProps<'input'>,
  'type' | 'value' | 'onChange' | 'children'
> {
  value: string;
  onValueChange: (value: string) => void;
  /** Classes for the box around the input and its toggle (layout in a row). */
  wrapperClassName?: string;
}

export function SecretInput({
  value,
  onValueChange,
  wrapperClassName,
  className,
  autoComplete = 'new-password',
  ...props
}: SecretInputProps) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  const [wasEmpty, setWasEmpty] = useState(value === '');

  // A field that was cleared (typed away or emptied after a save) is masked
  // again, so the next key does not appear in the clear by accident.
  const empty = value === '';
  if (empty !== wasEmpty) {
    setWasEmpty(empty);
    if (empty) setShow(false);
  }

  return (
    <div className={cn('relative', wrapperClassName)}>
      <Input
        {...props}
        type={show ? 'text' : 'password'}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        // Keep password managers from offering to save or fill a service key.
        data-1p-ignore=""
        data-lpignore="true"
        data-form-type="other"
        value={value}
        onChange={(event) => onValueChange(normalizeSecretInput(event.target.value))}
        className={cn('pr-9', className)}
      />
      <button
        type="button"
        onClick={() => setShow(!show)}
        aria-pressed={show}
        aria-label={t(show ? 'settings.serverConfig.hideKey' : 'settings.serverConfig.showKey')}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {show ? (
          <EyeOff className="h-4 w-4" aria-hidden="true" />
        ) : (
          <Eye className="h-4 w-4" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
