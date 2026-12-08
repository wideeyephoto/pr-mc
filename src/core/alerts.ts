import { spawn } from 'node:child_process';
import type { AppConfig, RepoConfig, WebhookTarget } from './types.js';

export type AlertEventKind = WebhookTarget['events'][number];

export interface AlertPayload {
  repoId: string;
  event: AlertEventKind;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  body: string;
  url?: string;
}

export class AlertDispatcher {
  private readonly recentFingerprints = new Map<string, number>();

  constructor(private readonly getAppConfig: () => AppConfig) {}

  private shouldDedupe(key: string, cooldownMs = 15 * 60_000): boolean {
    const prev = this.recentFingerprints.get(key);
    const now = Date.now();
    if (prev && now - prev < cooldownMs) return true;
    this.recentFingerprints.set(key, now);
    return false;
  }

  public sendWindowsToast(title: string, text: string): void {
    if (process.platform !== 'win32') return;
    if (!this.getAppConfig().desktopToasts) return;

    const script = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')
$nodes = $xml.GetElementsByTagName('text')
$nodes.Item(0).InnerText = $env:PR_MC_TOAST_TITLE
$nodes.Item(1).InnerText = $env:PR_MC_TOAST_TEXT
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
`;
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: {
          ...process.env,
          PR_MC_TOAST_TITLE: title.slice(0, 120),
          PR_MC_TOAST_TEXT: text.slice(0, 260),
        },
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch {
      // Non-fatal on headless Windows sessions
    }
  }

  private async postWebhook(target: WebhookTarget, payload: AlertPayload): Promise<void> {
    let body: Record<string, unknown>;
    if (target.kind === 'slack') {
      body = {
        text: `*[PR-MC | ${payload.repoId}] ${payload.title}*\n${payload.body}${payload.url ? `\n${payload.url}` : ''}`,
      };
    } else if (target.kind === 'discord') {
      body = {
        content: `**[PR-MC | ${payload.repoId}] ${payload.title}**\n${payload.body}${payload.url ? `\n${payload.url}` : ''}`,
      };
    } else {
      body = {
        source: 'pr-mc',
        timestamp: new Date().toISOString(),
        ...payload,
      };
    }

    await fetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  public async dispatch(repo: RepoConfig, payload: AlertPayload, dedupeKey?: string): Promise<void> {
    if (dedupeKey && this.shouldDedupe(dedupeKey)) return;

    this.sendWindowsToast(`[PR-MC] ${payload.title}`, `${payload.repoId}: ${payload.body}`);

    const targets = repo.webhooks.filter(
      (w) => w.enabled && w.events.includes(payload.event),
    );
    await Promise.allSettled(targets.map((target) => this.postWebhook(target, payload)));
  }
}
