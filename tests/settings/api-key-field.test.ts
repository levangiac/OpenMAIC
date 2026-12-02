import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ConnectionTestNotice } from '@/components/settings/connection-test-notice';
import { SecretInput } from '@/components/settings/secret-input';
import { ApiKeyField } from '@/components/settings/server-settings';
import type { ProviderView } from '@/lib/model-settings/client';

vi.mock('@/lib/hooks/use-i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options?.mask ? `${key}[${String(options.mask)}]` : key,
  }),
}));

const provider = (key: Partial<NonNullable<ProviderView['key']>>) =>
  ({ key: { set: true, mask: '••••a91f', ...key } }) as unknown as ProviderView;

describe('SecretInput', () => {
  it('masks the value and offers a labelled toggle that is not pressed', () => {
    const html = renderToStaticMarkup(
      createElement(SecretInput, { value: 'sk-abc', onValueChange: () => {}, name: 'k' }),
    );
    expect(html).toContain('type="password"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="settings.serverConfig.showKey"');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain('data-1p-ignore');
  });
});

describe('ApiKeyField', () => {
  const render = (providerView?: ProviderView) =>
    renderToStaticMarkup(
      createElement(ApiKeyField, {
        name: 'llm-api-key-x',
        provider: providerView,
        onSave: vi.fn(),
      }),
    );

  it('shows nothing under the field while no key is stored', () => {
    const html = render(undefined);
    expect(html).toContain('name="llm-api-key-x"');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('keyStored');
    expect(html).not.toContain('removeKey');
  });

  it('shows the mask of the stored key and never the key itself', () => {
    const html = render(provider({}));
    expect(html).toContain('settings.serverConfig.keyStored[••••a91f]');
    // The field starts empty: the stored key is never put back into it.
    expect(html).toContain('value=""');
  });

  it('asks for the key again when the stored one can no longer be read', () => {
    const html = render(provider({ unreadable: true }));
    expect(html).toContain('settings.serverConfig.keyUnreadable');
    expect(html).not.toContain('settings.serverConfig.keyStored[');
  });

  it('renders the credential storage hint once', () => {
    const html = render(provider({}));
    expect(html.match(/settings\.credentialStorageHint(?!Detail)/g)).toHaveLength(1);
  });
});

describe('ConnectionTestNotice', () => {
  it('renders nothing without a message', () => {
    expect(renderToStaticMarkup(createElement(ConnectionTestNotice, { status: 'error' }))).toBe('');
  });

  it('interrupts for a failure and waits for a success, in both themes', () => {
    const failure = renderToStaticMarkup(
      createElement(ConnectionTestNotice, { status: 'error', message: 'HTTP 401' }),
    );
    expect(failure).toContain('role="alert"');
    expect(failure).toContain('dark:bg-red-950/50');
    expect(failure).toContain('HTTP 401');

    const success = renderToStaticMarkup(
      createElement(ConnectionTestNotice, { status: 'success', message: 'Connected' }),
    );
    expect(success).toContain('role="status"');
    expect(success).toContain('dark:bg-green-950/50');
  });
});
