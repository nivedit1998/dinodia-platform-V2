/**
 * Home Panels as a Hub describes them in its signed heartbeat: name, software version, last contact.
 * Pure rules, no imports. Stored inside HubInstallation.capabilitySummary, so there is no extra request or table.
 *
 * Only the heartbeat may write the list. A sync body can be an old one sent again, so sync keeps what is stored.
 * Staff screens only: never put this in a homeowner, tenant or Alexa reply.
 */
export type HomePanelLink = 'connected' | 'reconnecting' | 'offline';
type ReportedPanel = { panelId: string; name: string; reportedVersion: string | null; state: HomePanelLink; lastSeenAt: string | null; carriedVersion: string | null };
type StoredHomePanels = { receivedAt: string; identityGeneration: number; panels: ReportedPanel[] | null };

export type HomePanelSoftware = 'UP_TO_DATE' | 'UPDATE_WAITING' | 'NEWER' | 'NOT_COMPARED' | 'NOT_REPORTED';
export type HomePanelView = {
  /** NOT_REPORTED: the Hub's software is too old to say. UNREADABLE: it sent something this Portal cannot trust. */
  report: 'REPORTED' | 'NOT_REPORTED' | 'UNREADABLE' | 'NOT_APPLICABLE';
  /** The Hub has stopped checking in, so this is what it last said. */
  lastKnown: boolean;
  panels: Array<{ name?: string; version: string | null; link: HomePanelLink; lastSeenAt: string | null; carriedVersion: string | null; software: HomePanelSoftware }>;
};

const FRESH_MS = 420_000;
const VERSION = /^(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3})){2}$/;
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join(',');
const version = (value: unknown) => value === null || (typeof value === 'string' && VERSION.test(value));

/** null: not exactly the agreed shape. An empty list is a real answer: the Hub has no panels. */
export function parseHomePanels(value: unknown, nowMs: number): ReportedPanel[] | null {
  const report = object(value);
  if (!report || keys(report) !== 'panels,schemaVersion' || report.schemaVersion !== 1 || !Array.isArray(report.panels) || report.panels.length > 8) return null;
  const ids = new Set<unknown>();
  for (const item of report.panels) {
    const panel = object(item);
    if (!panel || keys(panel) !== 'carriedVersion,lastSeenAt,name,panelId,reportedVersion,state'
      || typeof panel.panelId !== 'string' || !/^panel:[0-9a-f-]{36}$/.test(panel.panelId) || ids.has(panel.panelId)
      || typeof panel.name !== 'string' || !panel.name.trim() || panel.name.length > 160 || UNSAFE.test(panel.name)
      || !version(panel.reportedVersion) || !version(panel.carriedVersion)
      || !['connected', 'reconnecting', 'offline'].includes(String(panel.state))
      || !(panel.lastSeenAt === null || (typeof panel.lastSeenAt === 'string' && TIME.test(panel.lastSeenAt)
        && Date.parse(panel.lastSeenAt) <= nowMs + 300_000))) return null;
    ids.add(panel.panelId);
  }
  return report.panels as ReportedPanel[];
}

/** Heartbeat: replaces the Hub's raw report with the checked one. No report (older Hub software) clears it. */
export function acceptHomePanels(capabilities: Record<string, unknown>, identityGeneration: number, now: Date): void {
  const supplied = capabilities.homePanels;
  delete capabilities.homePanels;
  if (supplied === undefined) return;
  capabilities.homePanels = { receivedAt: now.toISOString(), identityGeneration, panels: parseHomePanels(supplied, now.getTime()) } satisfies StoredHomePanels;
}

/** Sync: whatever its body says about panels is ignored, and the stored value stays. */
export function keepHomePanels(capabilities: Record<string, unknown>, stored: unknown): Record<string, unknown> {
  const next = { ...capabilities };
  delete next.homePanels;
  return object(stored) ? { ...next, homePanels: stored } : next;
}

function compare(running: string | null, carried: string | null): HomePanelSoftware {
  if (!running) return 'NOT_REPORTED';
  if (!carried) return 'NOT_COMPARED';
  const [a, b] = [running, carried].map((value) => value.split('.').map(Number));
  const at = a.findIndex((part, index) => part !== b[index]);
  return at < 0 ? 'UP_TO_DATE' : a[at] < b[at] ? 'UPDATE_WAITING' : 'NEWER';
}

export function viewHomePanels(hub: {
  capabilitySummary: unknown; identityGeneration: number; lastSeenAt: Date | null; lifecycleStatus: string; cleanupState: string | null;
}, nowMs: number, names: boolean): HomePanelView {
  const none = (report: HomePanelView['report']): HomePanelView => ({ report, lastKnown: false, panels: [] });
  // A Hub that no longer speaks for the Home, or is being cleared, has nothing current to say about its panels.
  if (!['ACTIVE', 'PENDING'].includes(hub.lifecycleStatus) || hub.cleanupState === 'WAITING_FOR_FULL_HOME_DEREGISTRATION') return none('NOT_APPLICABLE');
  const stored = object(object(hub.capabilitySummary)?.homePanels);
  if (!stored || stored.identityGeneration !== hub.identityGeneration || typeof stored.receivedAt !== 'string') return none('NOT_REPORTED');
  const receivedAt = Date.parse(stored.receivedAt);
  const panels = Number.isFinite(receivedAt) ? parseHomePanels({ schemaVersion: 1, panels: stored.panels }, receivedAt) : null;
  if (!panels) return none('UNREADABLE');
  return {
    report: 'REPORTED',
    lastKnown: nowMs - receivedAt > FRESH_MS || !hub.lastSeenAt || nowMs - hub.lastSeenAt.getTime() > FRESH_MS,
    panels: panels.map((panel) => ({
      ...(names ? { name: panel.name } : {}), version: panel.reportedVersion, link: panel.state, lastSeenAt: panel.lastSeenAt,
      carriedVersion: panel.carriedVersion, software: compare(panel.reportedVersion, panel.carriedVersion),
    })),
  };
}
