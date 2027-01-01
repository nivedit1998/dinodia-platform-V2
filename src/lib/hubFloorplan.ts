import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { hubFloors } from './homeFloorplan';
import { resolveNativeInstallationSyncMode } from './nativeInstallationSyncMode';
import { sha256 } from './stage1Crypto';
import type { AuthenticatedHub } from './stage1HubAuth';

type Floors = ReturnType<typeof hubFloors>;
export type HubFloorplan = { homeId: string; revision: number; floors: Floors; floorplanDigest: string };

/**
 * The plan a Hub may keep for its wall panels, with a digest that changes exactly when those floors do. Authority and plan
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
    return { homeId, revision: row?.revision ?? 0, floors, floorplanDigest: sha256(JSON.stringify(floors)) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, ...limits });
}

/** Literal true on this signed request only; never a saved capability or a software version. */
export const asksForFloorplanDigest = (capabilities: Record<string, unknown>) => capabilities.homePanelFloorplanV1 === true;

/** For a sync reply that has already been committed: a short best-effort read that can only add a hint or leave it out. */
export async function floorplanHint(hub: AuthenticatedHub): Promise<{ floorplanDigest?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_500); });
    const plan = await Promise.race([readHubFloorplan(hub, { maxWait: 1_000, timeout: 1_500 }).catch(() => null), late]);
    return plan ? { floorplanDigest: plan.floorplanDigest } : {};
  } catch { return {}; } finally { clearTimeout(timer); }
}
