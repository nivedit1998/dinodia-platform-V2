import { prisma } from './prisma';
import { iso, onlineStateFor } from './companyHubInventoryCore';
import { batteryPercentage, batteryReportedAt, compareHubPriority, summarizeDevices } from './urgentCareCore';

export async function getUrgentCare(db: Pick<typeof prisma, 'hubInstallation'> = prisma, now = Date.now()) {
  const hubs = await db.hubInstallation.findMany({
    where: { state: 'ACTIVE', lifecycleStatus: 'ACTIVE', activeForHomes: { some: { lifecycle: 'ACTIVE' } } },
    select: {
      id: true, homeId: true, serialNumberSnapshot: true, lastSeenAt: true,
      home: { select: { city: true, activeHubInstallationId: true } },
      devices: {
        where: { managementClass: 'PROPERTY_DEVICE', ownerMembershipId: null, lifecycle: { in: ['INSTALLED', 'VIEW_ONLY'] }, retiredAt: null },
        orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
        select: {
          id: true, homeId: true, originalName: true, overrideName: true, onlineState: true, lastSeenAt: true,
          physicalParentId: true, channelKey: true, capabilitySummary: true,
          assignments: {
            where: { validUntil: null, area: { status: 'ACTIVE' } },
            select: { area: { select: { homeId: true, originalName: true, overrideName: true } } },
          },
        },
      },
    },
  });
  return hubs.filter(hub => hub.home?.activeHubInstallationId === hub.id).map(hub => {
    const seen = new Set<string>();
    const devices = hub.devices.flatMap(device => {
      if (device.homeId !== hub.homeId) return [];
      const channel = device.physicalParentId ? `${device.physicalParentId}:${device.channelKey ?? device.id}` : device.id;
      if (seen.has(channel)) return [];
      seen.add(channel);
      return [{
        id: device.id, name: device.overrideName ?? device.originalName, state: device.onlineState,
        lastReported: iso(device.lastSeenAt), battery: batteryPercentage(device.capabilitySummary),
        batteryReportedAt: batteryReportedAt(device.capabilitySummary),
        room: device.assignments.filter(({ area }) => area.homeId === hub.homeId)
          .map(({ area }) => area.overrideName ?? area.originalName).sort().join(', ') || null,
      }];
    }).sort((a, b) => (a.room ?? '').localeCompare(b.room ?? '') || a.name.localeCompare(b.name));
    return {
      id: hub.id, reference: hub.serialNumberSnapshot, city: hub.home?.city ?? null,
      state: onlineStateFor(hub.lastSeenAt, now), lastReported: iso(hub.lastSeenAt),
      devices, counts: summarizeDevices(devices),
    };
  }).sort(compareHubPriority);
}

export type UrgentCareHome = Awaited<ReturnType<typeof getUrgentCare>>[number];
