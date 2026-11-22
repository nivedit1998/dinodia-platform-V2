/**
 * Pure rules for the Company Portal Hubs inventory. No imports, no database, so
 * the policy, the query parsing and the status derivation are unit-testable.
 *
 * AUTHORIZATION POLICY
 *  - The inventory is a read-only, cross-Home fleet view. Only CXO staff may use it.
 *    Senior Operations Managers are NOT included until the owner approves that.
 *  - The Dinodia deployment is single-company: CompanyEmployeeAccount has no company
 *    or tenant column and every HubInstallation belongs to that one company. The
 *    effective company boundary is therefore "an ACTIVE CompanyEmployeeAccount with a
 *    valid, unrevoked server-side session whose current database role is CXO".
 *    If a second company is ever introduced, this policy and the queries must gain an
 *    explicit company predicate before the role list is widened.
 *  - The caller's role is always read from the database by requireEmployee. A role,
 *    company or Home supplied by the browser is never authority.
 *  - Viewing a Hub grants nothing else: no Home access, control, credentials, OTA
 *    offers or support privileges.
 */
export const HUB_INVENTORY_ROLES = ['CXO'] as const;

export function canViewHubInventory(role: string | null | undefined): boolean {
  return Boolean(role && (HUB_INVENTORY_ROLES as readonly string[]).includes(role));
}

/** Same threshold as the Assigned Work status endpoint and the Hub heartbeat contract. */
export const HUB_ONLINE_WINDOW_MS = 420_000;
export const HUB_INVENTORY_PAGE_SIZE = 25;
export const HUB_INVENTORY_MAX_PAGE_SIZE = 50;
export const HUB_INVENTORY_MAX_PAGE = 2000;
export const HUB_INVENTORY_MAX_QUERY_LENGTH = 64;

export const LIFECYCLE_FILTERS = ['current', 'pending', 'unlinked', 'replaced', 'revoked', 'all'] as const;
export const ONLINE_FILTERS = ['all', 'online', 'offline', 'never'] as const;
export type LifecycleFilter = (typeof LIFECYCLE_FILTERS)[number];
export type OnlineFilter = (typeof ONLINE_FILTERS)[number];

export type HubInventoryQuery = { q: string; lifecycle: LifecycleFilter; online: OnlineFilter; page: number; pageSize: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

export function parseHubInventoryQuery(params: URLSearchParams): { ok: true; value: HubInventoryQuery } | { ok: false; message: string } {
  const rawQ = (params.get('q') ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\s+/g, ' ');
  if (rawQ.length > HUB_INVENTORY_MAX_QUERY_LENGTH) return { ok: false, message: `Search must be ${HUB_INVENTORY_MAX_QUERY_LENGTH} characters or fewer.` };
  const lifecycle = (params.get('lifecycle') ?? 'current') as LifecycleFilter;
  if (!LIFECYCLE_FILTERS.includes(lifecycle)) return { ok: false, message: 'Unknown lifecycle filter.' };
  const online = (params.get('online') ?? 'all') as OnlineFilter;
  if (!ONLINE_FILTERS.includes(online)) return { ok: false, message: 'Unknown online filter.' };
  const pageText = params.get('page') ?? '1';
  const page = /^\d{1,6}$/.test(pageText) ? Number(pageText) : NaN;
  if (!Number.isSafeInteger(page) || page < 1 || page > HUB_INVENTORY_MAX_PAGE) return { ok: false, message: 'Unknown page.' };
  const sizeText = params.get('pageSize') ?? String(HUB_INVENTORY_PAGE_SIZE);
  const pageSize = /^\d{1,3}$/.test(sizeText) ? Number(sizeText) : NaN;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > HUB_INVENTORY_MAX_PAGE_SIZE) return { ok: false, message: `Page size must be between 1 and ${HUB_INVENTORY_MAX_PAGE_SIZE}.` };
  return { ok: true, value: { q: rawQ, lifecycle, online, page, pageSize } };
}

export type OnlineState = 'ONLINE' | 'OFFLINE' | 'NEVER';
export function onlineStateFor(lastSeenAt: Date | null, now: number): OnlineState {
  if (!lastSeenAt) return 'NEVER';
  return now - lastSeenAt.getTime() <= HUB_ONLINE_WINDOW_MS ? 'ONLINE' : 'OFFLINE';
}

export type LifecycleKey = 'CURRENT' | 'INSTALLING' | 'PENDING_REPLACEMENT' | 'UNLINKED' | 'REPLACED' | 'REVOKED';
export type LifecycleDescription = { key: LifecycleKey; label: string; detail: string; homeAreasApply: boolean };

/**
 * lifecycleStatus is the installation's own state; "current" additionally requires the Home to
 * point at it as its active Hub. An ACTIVE installation the Home does not point at is reported as
 * unlinked rather than silently shown as current.
 */
export function describeLifecycle(input: { lifecycleStatus: string; activeForHome: boolean; replacesHubInstallationId: string | null }): LifecycleDescription {
  switch (input.lifecycleStatus) {
    case 'ACTIVE':
      return input.activeForHome
        ? { key: 'CURRENT', label: 'Current', detail: 'This is the Home’s active Hub.', homeAreasApply: true }
        : { key: 'UNLINKED', label: 'Not linked', detail: 'This Hub is marked active but is not the active Hub of any Home.', homeAreasApply: false };
    case 'PENDING':
      return input.replacesHubInstallationId
        ? { key: 'PENDING_REPLACEMENT', label: 'Pending replacement', detail: 'A replacement Hub waiting to take over from the Home’s current Hub.', homeAreasApply: true }
        : { key: 'INSTALLING', label: 'Being installed', detail: 'The first Hub for this Home, not yet completed.', homeAreasApply: true };
    case 'REPLACED':
      return { key: 'REPLACED', label: 'Replaced', detail: 'Replaced by a newer Hub. Kept for history.', homeAreasApply: false };
    case 'REVOKED':
      return { key: 'REVOKED', label: 'Revoked', detail: 'Revoked. This Hub can no longer act for the Home.', homeAreasApply: false };
    default:
      return { key: 'UNLINKED', label: 'Unknown', detail: 'The lifecycle is not recognised.', homeAreasApply: false };
  }
}

export type UpdateStatus = 'NO_REPORT' | 'IDLE' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'ROLLED_BACK';
const IN_PROGRESS_PHASES = new Set(['downloading', 'verifying', 'staged', 'maintenance', 'activating', 'health_check']);

/** The latest updater report describes an attempt. It never states the installed version. */
export function classifyUpdateReport(input: { phase: string; trustState: string; reportedAt: Date | null; attemptId: string | null; releaseId: string | null; resultCode: string | null }): UpdateStatus {
  const phase = String(input.phase || '').toLowerCase();
  if (phase === 'unavailable' && !input.reportedAt && !input.attemptId && !input.releaseId && !input.resultCode) return 'NO_REPORT';
  if (IN_PROGRESS_PHASES.has(phase)) return 'IN_PROGRESS';
  if (phase === 'active') return 'COMPLETED';
  if (phase === 'failed') return 'FAILED';
  if (phase === 'rolled_back') return 'ROLLED_BACK';
  if (phase === 'idle') return 'IDLE';
  return 'NO_REPORT';
}

export const homeReference = (homeId: string) => `Home ${homeId.slice(0, 8)}`;
export const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
