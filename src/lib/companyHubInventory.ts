import type { Prisma, PrismaClient } from '../generated/prisma';
import { prisma } from './prisma';
import { formatHubOsVersion } from './hubOsVersion';
import { parseHubSyncOutboxReport } from './hubSyncTelemetry';
import { viewHomePanels } from './homePanelReport';
import {
  HUB_ONLINE_WINDOW_MS, classifyUpdateReport, describeLifecycle, homeReference, iso, isUuid, onlineStateFor,
  type HubInventoryQuery,
} from './companyHubInventoryCore';

/**
 * Read-only Hub fleet inventory for the Company Portal (CXO only; see companyHubInventoryCore.ts).
 *
 * Query budget per list request, independent of the number of Hubs on the page:
 *   1 page of Hubs (minimal projection) + 1 total count + 1 device-count aggregate
 *   + 1 Area aggregate + (only when the search text looks like a Home reference) 1 Home id lookup.
 * Nothing here talks to a Hub, reads credentials, tenants, URLs or Home addresses beyond a city.
 */
type Db = Pick<PrismaClient, 'hubInstallation' | 'area' | '$queryRaw'>;

const HUB_LIST_SELECT = {
  id: true, serialNumberSnapshot: true, homeId: true, lifecycleStatus: true, replacesHubInstallationId: true,
  lastSeenAt: true, lastSuccessfulSyncAt: true, capabilitySummary: true, cleanupState: true,
  updaterTrustState: true, updatePhase: true, updateAttemptId: true, updateReleaseId: true, activeReleaseVersion: true,
  updateResultCode: true, updateStatusAt: true, updateBusy: true,
  home: { select: { city: true } },
  manufacturingIdentity: { select: { identityGeneration: true, status: true } },
  activeForHomes: { select: { id: true }, take: 1 },
} satisfies Prisma.HubInstallationSelect;
type HubRow = Prisma.HubInstallationGetPayload<{ select: typeof HUB_LIST_SELECT }>;

export type HubInventoryItem = ReturnType<typeof shapeHub>;

function shapeHub(row: HubRow, counts: { propertyDevices: number; activeAreas: number }, now: number, panelNames = false) {
  const lifecycle = describeLifecycle({
    lifecycleStatus: row.lifecycleStatus,
    activeForHome: row.activeForHomes.some((home) => home.id === row.homeId),
    replacesHubInstallationId: row.replacesHubInstallationId,
  });
  const heartbeatState = onlineStateFor(row.lastSeenAt, now);
  const capabilities = row.capabilitySummary && typeof row.capabilitySummary === 'object' && !Array.isArray(row.capabilitySummary)
    ? row.capabilitySummary as Record<string, unknown> : {};
  const outbox = parseHubSyncOutboxReport(capabilities.nativeSyncOutbox);
  // The queue report arrives on the heartbeat, so it is only current while heartbeats are.
  const queueReport = !outbox ? 'UNKNOWN' as const : heartbeatState === 'ONLINE' ? 'FRESH' as const : 'STALE' as const;
  const version = formatHubOsVersion(row.activeReleaseVersion);
  const updateStatus = classifyUpdateReport({
    phase: row.updatePhase, trustState: row.updaterTrustState, reportedAt: row.updateStatusAt,
    attemptId: row.updateAttemptId, releaseId: row.updateReleaseId, resultCode: row.updateResultCode,
  });
  return {
    id: row.id,
    reference: row.serialNumberSnapshot,
    home: { reference: homeReference(row.homeId), city: row.home?.city ?? null },
    // A fully deregistered Home waits for this Hub to confirm local cleanup before it can be claimed again.
    lifecycle: row.cleanupState === 'WAITING_FOR_FULL_HOME_DEREGISTRATION'
      ? { key: lifecycle.key, label: `${lifecycle.label} · cleanup pending`, detail: `${lifecycle.detail} The Home was deregistered by its owner and is waiting for this Hub to confirm local cleanup.` }
      : { key: lifecycle.key, label: lifecycle.label, detail: lifecycle.detail },
    heartbeat: { state: heartbeatState, lastAcceptedAt: iso(row.lastSeenAt), onlineWindowSeconds: HUB_ONLINE_WINDOW_MS / 1000 },
    sync: {
      lastSuccessfulAt: iso(row.lastSuccessfulSyncAt),
      state: row.lastSuccessfulSyncAt ? 'SYNCED' as const : 'NEVER' as const,
      queueReport,
      queueDepth: outbox && queueReport === 'FRESH' ? outbox.queueDepth : null,
      errorCode: outbox && queueReport === 'FRESH' ? outbox.lastErrorCode : null,
      gapDetected: outbox && queueReport === 'FRESH' ? outbox.gapDetected : null,
      criticalBacklog: outbox && queueReport === 'FRESH' ? outbox.criticalBacklog : null,
    },
    installedOs: { display: version.display, internal: version.internal, mapped: version.mapped, reported: version.reported },
    // Names are chosen by an installer, so only the detail page carries them.
    homePanels: viewHomePanels({ ...row, isHomesActiveHub: row.activeForHomes.some((home) => home.id === row.homeId) }, now, panelNames),
    update: {
      status: updateStatus,
      phase: row.updatePhase, trustState: row.updaterTrustState, busy: row.updateBusy,
      attemptedReleaseId: row.updateReleaseId, resultCode: row.updateResultCode, reportedAt: iso(row.updateStatusAt),
      attemptId: row.updateAttemptId,
    },
    // Whatever the Hub last sent is "last known" once its heartbeat has stopped.
    reportsAreLastKnown: heartbeatState !== 'ONLINE',
    counts: {
      propertyDevices: counts.propertyDevices,
      // Areas belong to the Home. Only Hubs that currently speak for the Home report them.
      activeAreas: lifecycle.homeAreasApply ? counts.activeAreas : null,
    },
  };
}

function buildWhere(query: HubInventoryQuery, now: number, homeIds: string[]): Prisma.HubInstallationWhereInput {
  const and: Prisma.HubInstallationWhereInput[] = [];
  switch (query.lifecycle) {
    case 'current': and.push({ lifecycleStatus: 'ACTIVE', activeForHomes: { some: {} } }); break;
    case 'unlinked': and.push({ lifecycleStatus: 'ACTIVE', activeForHomes: { none: {} } }); break;
    case 'pending': and.push({ lifecycleStatus: 'PENDING' }); break;
    case 'replaced': and.push({ lifecycleStatus: 'REPLACED' }); break;
    case 'revoked': and.push({ lifecycleStatus: 'REVOKED' }); break;
    case 'all': break;
  }
  const threshold = new Date(now - HUB_ONLINE_WINDOW_MS);
  if (query.online === 'online') and.push({ lastSeenAt: { gte: threshold } });
  if (query.online === 'offline') and.push({ lastSeenAt: { lt: threshold } });
  if (query.online === 'never') and.push({ lastSeenAt: null });
  if (query.q) {
    const text = query.q;
    // LIKE wildcards and the escape character are literal characters in a search, never patterns.
    const literal = text.replace(/[\\%_]/g, (char) => `\\${char}`);
    const any: Prisma.HubInstallationWhereInput[] = [
      { serialNumberSnapshot: { contains: literal, mode: 'insensitive' } },
      { publicHubId: { contains: literal, mode: 'insensitive' } },
      { home: { is: { city: { contains: literal, mode: 'insensitive' } } } },
    ];
    if (isUuid(text)) any.push({ id: text.toLowerCase() }, { homeId: text.toLowerCase() });
    if (homeIds.length) any.push({ homeId: { in: homeIds } });
    and.push({ OR: any });
  }
  return and.length ? { AND: and } : {};
}

async function homeIdsMatchingReference(db: Db, text: string): Promise<string[]> {
  const cleaned = text.toLowerCase().replace(/^home\s+/, '');
  if (!/^[0-9a-f-]{4,36}$/.test(cleaned)) return [];
  const rows = await db.$queryRaw<Array<{ id: string }>>`SELECT id::text AS id FROM "Home" WHERE id::text LIKE ${`${cleaned}%`} ORDER BY id LIMIT 50`;
  return rows.map((row) => row.id);
}

/**
 * Permanent property devices that currently exist on the Hub for its own Home: a PROPERTY_DEVICE
 * with no tenant owner, commissioned (INSTALLED or VIEW_ONLY) and not retired. Discovered/
 * uncommissioned, removal-pending, removed, retired and recommission-required rows are excluded.
 * Each logical channel counts once (a physical parent's channels are distinct rows; a repeated
 * channel generation for the same parent+channel collapses). The analytics category is not used.
 */
async function deviceCounts(db: Db, hubIds: string[]): Promise<Map<string, number>> {
  if (!hubIds.length) return new Map();
  const rows = await db.$queryRaw<Array<{ hubId: string; devices: number }>>`
    SELECT d."hubInstallationId"::text AS "hubId",
      COUNT(DISTINCT CASE WHEN d."physicalParentId" IS NULL THEN d.id::text
        ELSE d."physicalParentId"::text || ':' || COALESCE(d."channelKey", d.id::text) END)::int AS devices
    FROM "NativeDevice" d
    JOIN "HubInstallation" h ON h.id = d."hubInstallationId" AND h."homeId" = d."homeId"
    WHERE d."hubInstallationId" = ANY(${hubIds}::uuid[])
      AND d."managementClass" = 'PROPERTY_DEVICE' AND d."ownerMembershipId" IS NULL
      AND d.lifecycle IN ('INSTALLED', 'VIEW_ONLY') AND d."retiredAt" IS NULL
    GROUP BY d."hubInstallationId"`;
  return new Map(rows.map((row) => [row.hubId, Number(row.devices)]));
}

async function areaCounts(db: Db, homeIds: string[]): Promise<Map<string, number>> {
  if (!homeIds.length) return new Map();
  const rows = await db.area.groupBy({ by: ['homeId'], where: { homeId: { in: homeIds }, status: 'ACTIVE' }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.homeId, row._count._all]));
}

export type HubInventoryPage = {
  generatedAt: string;
  items: HubInventoryItem[];
  page: number; pageSize: number; total: number; totalPages: number;
  filters: Pick<HubInventoryQuery, 'q' | 'lifecycle' | 'online'>;
};

export async function listHubInventory(query: HubInventoryQuery, db: Db = prisma, nowMs = Date.now()): Promise<HubInventoryPage> {
  const homeIds = query.q ? await homeIdsMatchingReference(db, query.q) : [];
  const where = buildWhere(query, nowMs, homeIds);
  const [rows, total] = await Promise.all([
    db.hubInstallation.findMany({
      where, select: HUB_LIST_SELECT,
      // Serial then id: never changes with a heartbeat, so a page does not shuffle while it is read.
      orderBy: [{ serialNumberSnapshot: 'asc' }, { id: 'asc' }],
      skip: (query.page - 1) * query.pageSize, take: query.pageSize,
    }),
    db.hubInstallation.count({ where }),
  ]);
  const [devices, areas] = await Promise.all([deviceCounts(db, rows.map((row) => row.id)), areaCounts(db, [...new Set(rows.map((row) => row.homeId))])]);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    items: rows.map((row) => shapeHub(row, { propertyDevices: devices.get(row.id) ?? 0, activeAreas: areas.get(row.homeId) ?? 0 }, nowMs)),
    page: query.page, pageSize: query.pageSize, total, totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
    filters: { q: query.q, lifecycle: query.lifecycle, online: query.online },
  };
}

export async function getHubInventoryDetail(hubId: string, db: Db & Pick<PrismaClient, 'nativeDevice'> = prisma, nowMs = Date.now()) {
  if (!isUuid(hubId)) return null;
  const row = await db.hubInstallation.findUnique({
    where: { id: hubId },
    select: {
      ...HUB_LIST_SELECT,
      state: true, installationGeneration: true, createdAt: true, replacedAt: true, revokedAt: true,
      syncAcceptedSequence: true, cloudConfigurationRevision: true, acknowledgedCloudRevision: true,
      syncTelemetryPaused: true, syncDroppedTelemetryCount: true,
      home: { select: { city: true, region: true, country: true, lifecycle: true, installationStatus: true } },
      replacementParent: { select: { id: true, serialNumberSnapshot: true } },
      replacementChildren: { select: { id: true, serialNumberSnapshot: true, lifecycleStatus: true }, orderBy: { createdAt: 'desc' }, take: 5 },
    },
  });
  if (!row) return null;
  const [inventory, areas] = await Promise.all([
    db.nativeDevice.findMany({
      where: { hubInstallationId: row.id, homeId: row.homeId, managementClass: 'PROPERTY_DEVICE',
        ownerMembershipId: null, lifecycle: { in: ['INSTALLED', 'VIEW_ONLY'] }, retiredAt: null },
      select: { id: true, overrideName: true, originalName: true, physicalParentId: true, channelKey: true,
        lastSeenAt: true, capabilitySummary: true,
        assignments: { where: { validUntil: null, area: { status: 'ACTIVE' } }, select: { area: { select: { originalName: true, overrideName: true } } } } },
      orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    }),
    areaCounts(db, [row.homeId]),
  ]);
  const channels = new Set<string>();
  const devices = inventory.flatMap((device) => {
    const key = device.physicalParentId ? `${device.physicalParentId}:${device.channelKey ?? device.id}` : device.id;
    if (channels.has(key)) return [];
    channels.add(key);
    const summary = device.capabilitySummary as { batteryReading?: { percent?: unknown } } | null;
    const reported = summary?.batteryReading?.percent;
    const batteryPercent = typeof reported === 'number' && reported >= 0 && reported <= 100 ? reported : null;
    return [{
      id: device.id, name: device.overrideName ?? device.originalName,
      room: device.assignments.map(({ area }) => area.overrideName ?? area.originalName).sort().join(', ') || null,
      batteryPercent, lowBattery: batteryPercent !== null && batteryPercent < 30, lastSeenAt: iso(device.lastSeenAt),
    }];
  }).sort((left, right) => (left.room ?? '').localeCompare(right.room ?? '') || left.name.localeCompare(right.name));
  const base = shapeHub(row, { propertyDevices: devices.length, activeAreas: areas.get(row.homeId) ?? 0 }, nowMs, true);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    hub: {
      ...base,
      devices,
      home: { ...base.home, region: row.home?.region ?? null, country: row.home?.country ?? null, lifecycle: row.home?.lifecycle ?? null, installationStatus: row.home?.installationStatus ?? null },
      identity: { hubStateCode: row.state, installationGeneration: row.installationGeneration, createdAt: iso(row.createdAt), replacedAt: iso(row.replacedAt), revokedAt: iso(row.revokedAt) },
      replacement: {
        replaces: row.replacementParent ? { id: row.replacementParent.id, reference: row.replacementParent.serialNumberSnapshot } : null,
        replacedBy: row.replacementChildren.map((child) => ({ id: child.id, reference: child.serialNumberSnapshot, lifecycle: child.lifecycleStatus })),
      },
      syncDetail: {
        acceptedSequence: Number(row.syncAcceptedSequence), cloudConfigurationRevision: row.cloudConfigurationRevision, acknowledgedCloudRevision: row.acknowledgedCloudRevision,
        telemetryPaused: base.sync.queueReport === 'FRESH' ? row.syncTelemetryPaused : null,
        droppedTelemetryCount: base.sync.queueReport === 'FRESH' ? row.syncDroppedTelemetryCount : null,
      },
    },
  };
}
