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
  /** NOT_REPORTED: the Hub's software is too old to say. UNREADABLE: it sent something this Portal cannot trust. NOT_APPLICABLE: not the Home's Hub now. */
  report: 'REPORTED' | 'NOT_REPORTED' | 'UNREADABLE' | 'NOT_APPLICABLE';
  /** The Hub has stopped checking in, so this is what it last said. */
  lastKnown: boolean;
  panels: Array<{ name?: string; version: string | null; link: HomePanelLink; lastSeenAt: string | null; carriedVersion: string | null; software: HomePanelSoftware }>;
};

const FRESH_MS = 420_000;
const VERSION = /^(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3})){2}$/;
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;
const PANEL_ID = /^panel:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LINKS: readonly unknown[] = ['connected', 'reconnecting', 'offline'];
export const FULL_HOME_CLEANUP = 'WAITING_FOR_FULL_HOME_DEREGISTRATION';
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join(',');
/** A real moment, written the one way a Hub writes it. 30 February is not one. */
const moment = (value: unknown, latestMs: number) => {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= latestMs && new Date(ms).toISOString() === value;
};
const version = (value: unknown) => value === null || (typeof value === 'string' && VERSION.test(value));

/** null: not exactly the agreed shape. An empty list is a real answer: the Hub has no panels. */
export function parseHomePanels(value: unknown, nowMs: number): ReportedPanel[] | null {
  const report = object(value);
  if (!report || keys(report) !== 'panels,schemaVersion' || report.schemaVersion !== 1 || !Array.isArray(report.panels) || report.panels.length > 8) return null;
  const ids = new Set<unknown>();
  for (const item of report.panels) {
    const panel = object(item);
    if (!panel || keys(panel) !== 'carriedVersion,lastSeenAt,name,panelId,reportedVersion,state'
      || typeof panel.panelId !== 'string' || !PANEL_ID.test(panel.panelId) || ids.has(panel.panelId)
      || typeof panel.name !== 'string' || !panel.name.trim() || panel.name.length > 160 || UNSAFE.test(panel.name)
      || !version(panel.reportedVersion) || !version(panel.carriedVersion)
      || !LINKS.includes(panel.state) || !(panel.lastSeenAt === null || moment(panel.lastSeenAt, nowMs + 300_000))) return null;
    ids.add(panel.panelId);
  }
  return report.panels as ReportedPanel[];
}

/**
 * Heartbeat: replaces the Hub's raw report with the checked one. No report (older Hub software) clears it.
 * A heartbeat with no capabilities at all says nothing either way: the stored list stays and becomes "last known" by its own age.
 */
export function acceptHomePanels(capabilities: Record<string, unknown>, identityGeneration: number, now: Date): void {
  const supplied = capabilities.homePanels;
  delete capabilities.homePanels;
  if (supplied === undefined) return;
  capabilities.homePanels = { receivedAt: now.toISOString(), identityGeneration, panels: parseHomePanels(supplied, now.getTime()) } satisfies StoredHomePanels;
}

/** Sync, and a heartbeat from a Hub its Home does not use: whatever the body says about panels is ignored, and the stored value stays. */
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
  capabilitySummary: unknown; lastSeenAt: Date | null; lifecycleStatus: string; cleanupState: string | null;
  manufacturingIdentity: { identityGeneration: number; status: string };
  /** True only when its Home names this installation as the Hub in use. */
  isHomesActiveHub: boolean;
}, nowMs: number, names: boolean): HomePanelView {
  const none = (report: HomePanelView['report']): HomePanelView => ({ report, lastKnown: false, panels: [] });
  // A Hub that no longer speaks for the Home, or is being cleared, has nothing current to say about its panels.
  if (!hub.isHomesActiveHub || hub.lifecycleStatus !== 'ACTIVE' || hub.manufacturingIdentity.status !== 'ACTIVE' || hub.cleanupState === FULL_HOME_CLEANUP) return none('NOT_APPLICABLE');
  const stored = object(object(hub.capabilitySummary)?.homePanels);
  if (!stored || stored.identityGeneration !== hub.manufacturingIdentity.identityGeneration || typeof stored.receivedAt !== 'string') return none('NOT_REPORTED');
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
