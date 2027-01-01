// Synthetic Hub inventory data for the Company Portal fixture (scripts/company_portal_fixture.mjs).
// Loopback fixture database only; nothing here is real. Every Home, Hub and device is invented, and
// private-looking strings (SECRET-*) exist only so the journeys can prove they never leave the server.
import crypto from 'node:crypto';

const sha256 = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

export async function seedHubInventory({ prisma, encryptionPublicKey, now = Date.now() }) {
  const at = (ms) => new Date(now + ms);
  let n = 0;
  const outbox = (queueDepth) => ({ nativeSyncOutbox: { queueDepth, gapDetected: false, criticalBacklog: false, telemetryPaused: false, droppedTelemetryCount: 0, lastErrorCode: null } });

  const panels = (list, receivedAt = -60_000) => ({ homePanels: { receivedAt: at(receivedAt).toISOString(), identityGeneration: 1, panels: list.map(([name, reportedVersion, state, seen], i) => ({
    panelId: `panel:00000000-0000-4000-8000-00000000000${i}`, name, reportedVersion, state, lastSeenAt: seen === null ? null : at(seen).toISOString(), carriedVersion: '1.0.1' })) } });

  async function home(label, extra = {}) {
    return prisma.home.create({ data: { addressLine1: `SECRET-STREET ${label}`, city: `City-${label}`, region: `Region-${label}`, postcode: 'SECRET-POSTCODE', country: 'GB', ...extra } });
  }
  async function hub(serial, homeRow, data = {}) {
    n += 1;
    const identity = await prisma.hubManufacturingIdentity.create({ data: { serialNumber: serial, signingPublicKey: 'fixture-signing', encryptionPublicKey, signingKeyFingerprint: sha256(`inv-sign-${serial}-${n}`), encryptionKeyFingerprint: sha256(`inv-enc-${serial}-${n}`), status: 'ACTIVE' } });
    return prisma.hubInstallation.create({ data: {
      homeId: homeRow.id, manufacturingIdentityId: identity.id, serialNumberSnapshot: serial, state: 'ACTIVE', lifecycleStatus: 'ACTIVE',
      baseUrl: 'http://127.0.0.1:4999', cloudUrl: `https://${serial.toLowerCase()}.secret-host.invalid`, cloudUrlVerifiedAt: at(-3_600_000), remoteVerificationAt: at(-3_000_000), ...data,
    } });
  }
  const device = (hubRow, homeRow, osDeviceId, data = {}) => prisma.nativeDevice.create({ data: {
    homeId: homeRow.id, hubInstallationId: hubRow.id, osDeviceId, originalName: `Device ${osDeviceId}`, technicalLabel: osDeviceId, managementClass: 'PROPERTY_DEVICE', deviceType: 'light', lifecycle: 'INSTALLED', ...data } });

  const ids = {};

  // 1. Current, online, current software, with every counting edge case on one Hub.
  const homeAlder = await home('ALDER', { addressStatus: 'VERIFIED', timezone: 'Europe/London' });
  const hubOnline = await hub('INV-CURRENT-ONLINE', homeAlder, {
    lastSeenAt: at(-60_000), lastSuccessfulSyncAt: at(-90_000), syncAcceptedSequence: 9001n, capabilitySummary: { ...outbox(3), ...panels([['Hallway', '1.0.1', 'connected', -62_000], ['Kitchen', '1.0.0', 'offline', -7_200_000]]) }, lastQueueDepth: 3,
    updaterTrustState: 'READY', updatePhase: 'active', updateReleaseId: 'rel-2.0.2-fixture', activeReleaseVersion: '2.0.2', updateStatusAt: at(-7_200_000), updateAttemptId: 'attempt-fixture-1',
  });
  const homeOwner = await prisma.customerAccount.create({ data: { displayName: 'Owner Synthetic', username: 'inv-owner', usernameNormalized: 'inv-owner', email: 'inv-owner@portal-fixture.test', emailNormalized: 'inv-owner@portal-fixture.test', passwordHash: 'not-a-real-hash' } });
  await prisma.homeMembership.create({ data: { customerAccountId: homeOwner.id, homeId: homeAlder.id, role: 'OWNER' } });
  for (const [label, status] of [['Lounge', 'ACTIVE'], ['Kitchen', 'ACTIVE'], ['Empty room', 'ACTIVE'], ['Deleted room', 'RETIRED']]) {
    await prisma.area.create({ data: { homeId: homeAlder.id, osAreaId: `inv-${label.toLowerCase().replace(/\s/g, '-')}`, originalName: label, status, ...(status === 'RETIRED' ? { retiredAt: at(-1000) } : {}) } });
  }
  const lounge = await prisma.area.findFirstOrThrow({ where: { homeId: homeAlder.id, originalName: 'Lounge' } });
  const owner = await prisma.customerAccount.create({ data: { displayName: 'Tenant Synthetic', username: 'inv-tenant', usernameNormalized: 'inv-tenant', email: 'inv-tenant@portal-fixture.test', emailNormalized: 'inv-tenant@portal-fixture.test', passwordHash: 'not-a-real-hash' } });
  const tenantMembership = await prisma.homeMembership.create({ data: { customerAccountId: owner.id, homeId: homeAlder.id, role: 'TENANT' } });
  await device(hubOnline, homeAlder, 'inv-tenant-private', { managementClass: 'TENANT_DEVICE', technicalLabel: 'tenant_device', ownerMembershipId: tenantMembership.id, originalName: 'SECRET-TENANT-DEVICE-NAME', assignments: { create: { areaId: lounge.id, homeId: homeAlder.id, source: 'fixture' } } });
  await prisma.home.update({ where: { id: homeAlder.id }, data: { activeHubInstallationId: hubOnline.id, lifecycle: 'ACTIVE', installationStatus: 'COMPLETE' } });
  await device(hubOnline, homeAlder, 'inv-light-1', { analyticsCategory: 'LIGHT' });
  await device(hubOnline, homeAlder, 'inv-no-category', { analyticsCategory: 'NONE', deviceType: 'sensor' });
  await device(hubOnline, homeAlder, 'inv-view-only', { lifecycle: 'VIEW_ONLY' });
  const parent = await prisma.nativePhysicalDevice.create({ data: { homeId: homeAlder.id, hubInstallationId: hubOnline.id, osPhysicalDeviceId: 'inv-physical-2ch', managementClass: 'PROPERTY_DEVICE', protocol: 'matter', protocolIdentityHash: sha256('inv-2ch'), manifestDigest: sha256('inv-2ch-manifest') } });
  await device(hubOnline, homeAlder, 'inv-2ch-a', { physicalParentId: parent.id, channelKey: 'ch1', channelGeneration: 1, lifecycle: 'RETIRED', retiredAt: at(-86_400_000) });
  await device(hubOnline, homeAlder, 'inv-2ch-b', { physicalParentId: parent.id, channelKey: 'ch2', channelGeneration: 1 });
  // Channel ch1 was re-mapped: generation 1 is retired, generation 2 is the one live row (the database forbids two live generations).
  await device(hubOnline, homeAlder, 'inv-2ch-a-gen2', { physicalParentId: parent.id, channelKey: 'ch1', channelGeneration: 2 });
  // Excluded rows: retired converted parent, removed, removal pending, discovered (uncommissioned), recommission required,
  // retiredAt set, and tenant-private devices.
  await device(hubOnline, homeAlder, 'inv-retired', { lifecycle: 'RETIRED', retiredAt: at(-86_400_000) });
  await device(hubOnline, homeAlder, 'inv-removed', { lifecycle: 'REMOVED', retiredAt: at(-86_400_000) });
  await device(hubOnline, homeAlder, 'inv-removal-pending', { lifecycle: 'REMOVAL_PENDING' });
  await device(hubOnline, homeAlder, 'inv-discovered', { lifecycle: 'DISCOVERED' });
  await device(hubOnline, homeAlder, 'inv-recommission', { lifecycle: 'RECOMMISSION_REQUIRED' });
  await device(hubOnline, homeAlder, 'inv-installed-but-retiredat', { retiredAt: at(-1000) });
  // The database refuses a device whose Home differs from its Hub's Home, so that case cannot be seeded; the count query still joins on the Home as a second guard.
  ids.online = hubOnline.id; ids.homeAlder = homeAlder.id;

  // 2. Current but silent for days, reporting the stale 2.0.0 while its last attempt targeted 2.0.2 and failed.
  const homeBirch = await home('BIRCH');
  const hubStale = await hub('INV-STALE-OFFLINE', homeBirch, {
    lastSeenAt: at(-3 * 86_400_000), lastSuccessfulSyncAt: at(-3 * 86_400_000 - 600_000), capabilitySummary: { ...outbox(40), ...panels([['Landing', '1.0.1', 'connected', -3 * 86_400_000]], -3 * 86_400_000) }, lastQueueDepth: 40,
    updaterTrustState: 'READY', updatePhase: 'failed', updateReleaseId: 'rel-2.0.2-fixture', updateAttemptId: 'attempt-fixture-2', activeReleaseVersion: '2.0.0', updateResultCode: 'health_check_failed', updateStatusAt: at(-3 * 86_400_000),
  });
  await prisma.home.update({ where: { id: homeBirch.id }, data: { activeHubInstallationId: hubStale.id } });
  await device(hubStale, homeBirch, 'inv-stale-light');
  ids.stale = hubStale.id;

  // 3. Current Hub that has never reported anything.
  const homeCedar = await home('CEDAR');
  const hubNever = await hub('INV-NEVER-REPORTED', homeCedar);
  await prisma.home.update({ where: { id: homeCedar.id }, data: { activeHubInstallationId: hubNever.id } });
  ids.never = hubNever.id;

  // 4. A pending replacement for the online Hub's Home.
  const hubPending = await hub('INV-PENDING-REPLACEMENT', homeAlder, {
    state: 'PROVISIONED', lifecycleStatus: 'PENDING', replacesHubInstallationId: hubOnline.id, installationGeneration: 2, lastSeenAt: at(-30_000),
  });
  await device(hubPending, homeAlder, 'inv-pending-discovered', { lifecycle: 'DISCOVERED' });
  ids.pending = hubPending.id;

  // 5. A replaced Hub and the Hub that replaced it (both on the same Home).
  const homeDogwood = await home('DOGWOOD');
  const hubOld = await hub('INV-REPLACED-OLD', homeDogwood, { lifecycleStatus: 'REPLACED', state: 'REVOKED', replacedAt: at(-86_400_000), lastSeenAt: at(-5 * 86_400_000), capabilitySummary: panels([['Old hall', '1.0.0', 'connected', -5 * 86_400_000]]) });
  const hubNew = await hub('INV-REPLACEMENT-NEW', homeDogwood, { installationGeneration: 2, replacesHubInstallationId: hubOld.id, lastSeenAt: at(-45_000), lastSuccessfulSyncAt: at(-50_000), capabilitySummary: panels([]), activeReleaseVersion: '2.0.1', updatePhase: 'idle', updaterTrustState: 'READY', updateStatusAt: at(-3_600_000) });
  await prisma.home.update({ where: { id: homeDogwood.id }, data: { activeHubInstallationId: hubNew.id } });
  await device(hubOld, homeDogwood, 'inv-old-retired', { lifecycle: 'RETIRED', retiredAt: at(-86_400_000) });
  await device(hubNew, homeDogwood, 'inv-new-light');
  await prisma.area.create({ data: { homeId: homeDogwood.id, osAreaId: 'inv-dogwood-hall', originalName: 'Hall' } });
  ids.replacedOld = hubOld.id; ids.replacementNew = hubNew.id;

  // 6. Revoked Hub; 7. Hub marked active that its Home does not point to (unlinked).
  const homeElm = await home('ELM');
  const hubRevoked = await hub('INV-REVOKED', homeElm, { lifecycleStatus: 'REVOKED', state: 'REVOKED', revokedAt: at(-86_400_000) });
  ids.revoked = hubRevoked.id;
  const homeFir = await home('FIR');
  const hubUnlinked = await hub('INV-UNLINKED', homeFir, { lastSeenAt: at(-120_000) });
  ids.unlinked = hubUnlinked.id;

  // Pagination set: 28 more current Hubs with distinct references, alternating online / offline.
  const page = [];
  for (let i = 1; i <= 28; i += 1) {
    const label = String(i).padStart(3, '0');
    const homeRow = await home(`PAGE${label}`);
    const row = await hub(`INV-PAGE-${label}`, homeRow, i % 2 === 0 ? { lastSeenAt: at(-30_000), lastSuccessfulSyncAt: at(-40_000) } : { lastSeenAt: at(-2 * 3_600_000) });
    await prisma.home.update({ where: { id: homeRow.id }, data: { activeHubInstallationId: row.id } });
    page.push(row.id);
  }
  ids.page = page;
  return ids;
}
