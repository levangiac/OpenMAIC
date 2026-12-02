'use client';

import { useState, type ReactNode } from 'react';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Loader2, Zap } from 'lucide-react';
import { useI18n } from '@/lib/hooks/use-i18n';
import type { CatalogueModel } from '@/lib/config/provider-presets';
import { ConnectionTestNotice } from './connection-test-notice';
import {
  ApiKeyField,
  EndpointServerOnlyHint,
  ServerConfiguredNotice,
  ServerOnlyNotice,
  saveServiceProvider,
  type ServicePanelProps,
} from './server-settings';

/** Test a saved image or video service on the server, with its stored key. */
async function verifySavedMedia(
  kind: 'image' | 'video',
  providerId: string,
  modelId?: string,
): Promise<{ success: boolean; error?: string }> {
  const response = await fetch(`/api/verify-${kind}-provider`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: providerId, ...(modelId ? { model: modelId } : {}) }),
  });
  return (await response.json()) as { success: boolean; error?: string };
}

/**
 * An image or video service: its key (write-only) with a connection test, the
 * endpoint it calls, and the models it offers. A service the server
 * configures is shown read-only, and one only the server can configure says so.
 */
export function MediaServicePanel({
  view,
  apply,
  entry,
  kind,
  defaultBaseUrl,
  catalogue,
  children,
}: ServicePanelProps & {
  kind: 'image' | 'video';
  /** The registry's endpoint, shown as the request URL. */
  defaultBaseUrl?: string;
  /** The registry's models, for a service no provider of which is saved yet. */
  catalogue: readonly CatalogueModel[];
  /** What replaces the model list (ComfyUI's workflows). */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const provider = entry.provider;
  const editable = entry.state === 'workspace' || entry.state === 'available';
  const [testLoading, setTestLoading] = useState(false);
  const [testStatus, setTestStatus] = useState<'idle' | 'success' | 'error'>('idle');
  const [testMessage, setTestMessage] = useState('');

  const models =
    provider?.capabilities[kind]?.models ?? entry.preset?.capabilities[kind]?.models ?? catalogue;
  const success = t(
    kind === 'image' ? 'settings.imageConnectivitySuccess' : 'settings.videoConnectivitySuccess',
  );
  const failed = t(
    kind === 'image' ? 'settings.imageConnectivityFailed' : 'settings.videoConnectivityFailed',
  );

  const handleTest = async () => {
    setTestLoading(true);
    setTestStatus('idle');
    setTestMessage('');
    try {
      const data = await verifySavedMedia(kind, entry.id);
      if (data.success) {
        setTestStatus('success');
        setTestMessage(success);
      } else {
        setTestStatus('error');
        setTestMessage(`${failed}: ${data.error}`);
      }
    } catch (err) {
      setTestStatus('error');
      setTestMessage(`${failed}: ${err}`);
    } finally {
      setTestLoading(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      {entry.state === 'deployment' && <ServerConfiguredNotice view={view} capability={kind} />}
      {entry.state === 'server-only' && <ServerOnlyNotice noUserKeys={!view.allowUserKeys} />}

      {editable && (
        <>
          {/* API Key + Test inline */}
          <div className="space-y-2">
            <Label>API Key</Label>
            <ApiKeyField
              name={`${kind}-api-key-${entry.id}`}
              provider={provider}
              onSave={(apiKey) => saveServiceProvider(view, apply, entry, { apiKey }, t)}
              onRemove={() => saveServiceProvider(view, apply, entry, { apiKey: '' }, t)}
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleTest()}
                disabled={testLoading || !provider}
                className="gap-1.5"
              >
                {testLoading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <>
                    <Zap className="h-3.5 w-3.5" />
                    {t('settings.testConnection')}
                  </>
                )}
              </Button>
            </ApiKeyField>
            <ConnectionTestNotice status={testStatus} message={testMessage} />
          </div>

          {/* Base URL: the service's own endpoint; another one is the server's to set. */}
          <div className="space-y-2">
            <Label>Base URL</Label>
            {defaultBaseUrl && (
              <p className="text-xs text-muted-foreground break-all">
                {t('settings.requestUrl')}: {defaultBaseUrl}
              </p>
            )}
            <EndpointServerOnlyHint />
          </div>
        </>
      )}

      {children ?? (
        <div className="space-y-3">
          <Label className="text-base">{t('settings.models')}</Label>
          <div className="space-y-1.5">
            {models.map((model) => (
              <div
                key={model.id}
                className="flex items-center justify-between p-3 rounded-lg border border-border/50 bg-card"
              >
                <div className="flex-1 min-w-0">
                  <div className="font-mono text-sm font-medium">{model.name}</div>
                  <div className="text-xs text-muted-foreground font-mono mt-0.5">{model.id}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
