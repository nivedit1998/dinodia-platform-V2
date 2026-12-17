export type NativeInstallationSyncMode = 'ACTIVE' | 'INSTALLATION_BOOTSTRAP' | 'FULL_HOME_CLEANUP' | 'UNAVAILABLE';

/** Hub cleanupState written by full-Home deregistration and cleared by the Hub's signed acknowledgement. */
export const FULL_HOME_CLEANUP_STATE = 'WAITING_FOR_FULL_HOME_DEREGISTRATION';

export function isCurrentFirstInstallation(home: {
  lifecycle: string;
  installationStatus: string;
  activeHubInstallationId: string | null;
}, hub: { id: string; state: string; lifecycleStatus: string }): boolean {
  if (hub.state !== 'PROVISIONED' || home.installationStatus !== 'IN_PROGRESS') return false;
  if (hub.lifecycleStatus === 'PENDING') {
    return home.lifecycle === 'INSTALLING' && home.activeHubInstallationId === null;
  }
  return hub.lifecycleStatus === 'ACTIVE' && home.activeHubInstallationId === hub.id
    && ['INSTALLING', 'PENDING_INSTALLATION'].includes(home.lifecycle);
}

export function resolveNativeInstallationSyncMode(input: {
  hubId: string;
  hubState: string;
  hubLifecycleStatus: string;
  cloudUrlVerifiedAt: Date | null;
  remoteVerificationAt: Date | null;
  homeId: string;
  homeLifecycle: string;
  installationStatus: string;
  activeHubInstallationId: string | null;
  openAssignedInstallationWorkCount: number;
  activeMembershipCount: number;
  /** Only callers that can serve the cleanup protocol pass this; everyone else keeps UNAVAILABLE for a deregistered Home. */
  hubCleanupState?: string | null;
  now?: Date;
}): NativeInstallationSyncMode {
  const now = input.now ?? new Date();
  if (input.hubState === 'ACTIVE' && input.hubLifecycleStatus === 'ACTIVE' && input.activeHubInstallationId === input.hubId
    && input.installationStatus === 'COMPLETE'
    && (input.homeLifecycle === 'ACTIVE' || (input.homeLifecycle === 'PENDING_INSTALLATION'
      && input.activeMembershipCount > 0))) return 'ACTIVE';

  // Full-Home deregistration has removed every customer relationship. The Hub may only refresh its (now empty)
  // customer configuration, report liveness and acknowledge the cleanup generation: no telemetry, inventory,
  // events or commands. Callers that do not pass the Hub's cleanup state never reach this mode.
  if (input.hubState === 'ACTIVE' && input.hubLifecycleStatus === 'ACTIVE' && input.activeHubInstallationId === input.hubId
    && input.installationStatus === 'COMPLETE' && input.homeLifecycle === 'WAITING_FOR_HUB_CLEANUP'
    && input.hubCleanupState === FULL_HOME_CLEANUP_STATE && input.activeMembershipCount === 0) return 'FULL_HOME_CLEANUP';

  const verified = Boolean(input.cloudUrlVerifiedAt && input.remoteVerificationAt
    && input.cloudUrlVerifiedAt <= now && input.remoteVerificationAt <= now);
  // A completed hub can remain intentionally ownerless while its initial
  // claim is available or reserved. Keep it on the bounded installer
  // projection until owner activation: this lets the enrolled hub refresh
  // signed liveness (including LAN/TLS receipts) without granting tenant
  // inventory, telemetry, or device-event synchronization.
  if (input.hubState === 'ACTIVE' && input.hubLifecycleStatus === 'ACTIVE'
    && input.activeHubInstallationId === input.hubId && input.installationStatus === 'COMPLETE'
    && ['CLAIMABLE', 'CLAIM_RESERVED', 'PENDING_INSTALLATION'].includes(input.homeLifecycle)
    && input.activeMembershipCount === 0 && verified) return 'INSTALLATION_BOOTSTRAP';

  if (isCurrentFirstInstallation({ lifecycle: input.homeLifecycle, installationStatus: input.installationStatus,
    activeHubInstallationId: input.activeHubInstallationId }, { id: input.hubId, state: input.hubState, lifecycleStatus: input.hubLifecycleStatus })
    && input.openAssignedInstallationWorkCount === 1 && input.activeMembershipCount === 0 && verified) return 'INSTALLATION_BOOTSTRAP';

  return 'UNAVAILABLE';
}
