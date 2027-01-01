import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { hubFloors } from './homeFloorplan';
import { resolveNativeInstallationSyncMode } from './nativeInstallationSyncMode';
import { sha256 } from './stage1Crypto';
import type { AuthenticatedHub } from './stage1HubAuth';

type Floors = ReturnType<typeof hubFloors>;
export type HubFloorplan = { homeId: string; revision: number; floors: Floors; floorplanDigest: string; floorplanVersion: string };

/**
 * One short value that changes whenever the saved plan or the Home's rooms do. The database works it out, so asking costs one
 * query and about a hundred bytes however large the plan is. It says nothing about the plan itself. Null unless this is the Home's active Hub.
 */
async function floorplanVersion(db: Pick<Prisma.TransactionClient, '$queryRaw'>, hub: AuthenticatedHub): Promise<string | null> {
  const [row] = await db.$queryRaw<{ version: string }[]>`
    SELECT encode(sha256(convert_to(concat_ws('|',
      (SELECT concat(d."revision", ':', extract(epoch FROM d."updatedAt")) FROM "HomeDocument" d WHERE d."homeId" = h."id" AND d."kind" = 'FLOORPLAN'), '/',
      (SELECT string_agg(concat(a."id", ':', a."osAreaId"), ',' ORDER BY a."createdAt", a."id") FROM "Area" a WHERE a."homeId" = h."id" AND a."status" = 'ACTIVE')
    ), 'UTF8')), 'hex') AS version
    FROM "Home" h WHERE h."id" = ${hub.installation.homeId}::uuid AND h."activeHubInstallationId" = ${hub.installation.id}::uuid`;
  return row?.version ?? null;
}

/**
 * The plan a Hub may keep for its wall panels, with a digest of exactly those floors. Authority and plan
 * are read in one snapshot: null unless this exact identity is still active and bound to the Home's active installation.
 */
export async function readHubFloorplan(hub: AuthenticatedHub, limits: { maxWait: number; timeout: number }): Promise<HubFloorplan | null> {
  return prisma.$transaction(async (tx) => {
    const current = await tx.hubInstallation.findUnique({ where: { id: hub.installation.id }, select: {
      id: true, homeId: true, manufacturingIdentityId: true, serialNumberSnapshot: true, state: true, lifecycleStatus: true,
      cloudUrlVerifiedAt: true, remoteVerificationAt: true,
    } });
    if (!current || current.homeId !== hub.installation.homeId || current.manufacturingIdentityId !== hub.identity.id
      || current.serialNumberSnapshot !== hub.identity.serialNumber) return null;
    const { homeId } = current;
    const home = await tx.home.findUnique({ where: { id: homeId }, select: { lifecycle: true, installationStatus: true, activeHubInstallationId: true } });
    const identity = await tx.hubManufacturingIdentity.findFirst({ where: { id: hub.identity.id, serialNumber: hub.identity.serialNumber,
      identityGeneration: hub.identity.identityGeneration, status: 'ACTIVE' }, select: { id: true } });
    if (!home || !identity) return null;
    const activeMembershipCount = await tx.homeMembership.count({ where: { homeId, status: 'ACTIVE' } });
    // Installer and cleanup modes never see the plan, so their extra evidence is not read.
    if (resolveNativeInstallationSyncMode({
      hubId: current.id, hubState: current.state, hubLifecycleStatus: current.lifecycleStatus,
      cloudUrlVerifiedAt: current.cloudUrlVerifiedAt, remoteVerificationAt: current.remoteVerificationAt,
      homeId, homeLifecycle: home.lifecycle, installationStatus: home.installationStatus,
      activeHubInstallationId: home.activeHubInstallationId, openAssignedInstallationWorkCount: 0, activeMembershipCount,
    }) !== 'ACTIVE') return null;
    const row = await tx.homeDocument.findUnique({ where: { homeId_kind: { homeId, kind: 'FLOORPLAN' } }, select: { revision: true, document: true } });
    // The same rooms in the same order as the app's floor plan, so both show the same places.
    const areas = await tx.area.findMany({ where: { homeId, status: 'ACTIVE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 64, select: { id: true, osAreaId: true } });
    const floors = hubFloors(areas, row?.document);
    const version = await floorplanVersion(tx, hub);
    if (!version) return null;
    return { homeId, revision: row?.revision ?? 0, floors, floorplanDigest: sha256(JSON.stringify(floors)), floorplanVersion: version };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, ...limits });
}

/** Literal true on this signed request only; never a saved capability or a software version. */
export const asksForFloorplanVersion = (capabilities: Record<string, unknown>) => capabilities.homePanelFloorplanV1 === true;

/** For a sync reply that has already been committed: one best-effort query that can only add a hint or leave it out. */
export async function floorplanHint(hub: AuthenticatedHub): Promise<{ floorplanVersion?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_500); });
    const version = await Promise.race([floorplanVersion(prisma, hub).catch(() => null), late]);
    return version ? { floorplanVersion: version } : {};
  } catch { return {}; } finally { clearTimeout(timer); }
}
