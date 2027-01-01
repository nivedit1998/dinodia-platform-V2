"use client";

import { Badge, KeyValues, Notice } from "../../_staff/ui";
import { formatDateTime, formatRelative, titleCase } from "../../_staff/portalCore";
import type { Tone } from "../../_staff/portalCore";
import type { HomePanelView } from "../../../lib/homePanelReport";
import { HomePanels } from "../../_staff/HomePanels";
import { noPanelsText } from "../../_staff/homePanelView";
import { formatHubOsVersion } from "../../../lib/hubOsVersion";

export type OperatorCredential = {
  version: number; state: string; issuedAt: string; deliveredAt: string | null; acknowledgedAt: string | null; activatedAt: string | null; graceUntil: string | null; revokedAt: string | null;
};

export type HubSyncStatus = {
  installation: { lifecycle: string; status: string; activeAreaCount: number; canComplete: boolean; blockReason: string | null };
  heartbeat: { state: "ONLINE" | "OFFLINE"; lastSeenAt: string | null };
  sync: { lastSuccessfulSyncAt: string | null; acceptedSequence: number; statusState: "UNKNOWN" | "FRESH" | "STALE"; statusReportedAt: string | null; queueDepth: number | null; errorCode: string | null; gapDetected: boolean | null; criticalBacklog: boolean | null; telemetryPaused: boolean | null; droppedTelemetryCount: number | null; cloudConfigurationRevision: number; acknowledgedCloudRevision: number };
  homePanels?: HomePanelView | null;
  incidents: { openCount: number };
  replacement: { workflowHubIsCurrent: boolean; currentHubLifecycle: string; installationGeneration: number | null; liveDeviceCount: number; replacementCandidates: Array<{ id: string; generation: number; addedAt: string }>; disposition: string; activationState: string };
  update: { mode: "MANUAL"; automaticInstallEnabled: false; trustState: string; phase: string; attemptId: string | null; releaseId: string | null; activeReleaseVersion: string | null; resultCode: string | null; updatedAt: string | null; busy: boolean };
};

function Group({ title, tone, status, children }: { title: string; tone: Tone; status: string; children: React.ReactNode }) {
  return <section className="dn-item" aria-label={title}>
    <div className="dn-row-between"><h4 style={{ margin: 0, fontSize: 14 }}>{title}</h4><Badge tone={tone}>{status}</Badge></div>
    <div className="dn-sub" style={{ color: "var(--text)" }}>{children}</div>
  </section>;
}

/**
 * Four separate signals, never merged: heartbeat (is the hub checking in),
 * sync (is data arriving), queue (what the hub says is waiting) and updater
 * (manual release state). A missing or stale report is "not reported", never "empty".
 */
export function HubHealthPanel({ status, now }: { status: HubSyncStatus; now: number }) {
  const { heartbeat, sync, update, incidents } = status;
  const reportedVersion = update.activeReleaseVersion;
  const osVersion = formatHubOsVersion(reportedVersion);
  const displayVersion = osVersion.reported ? osVersion.display : null;
  const queueKnown = sync.statusState === "FRESH";
  const queueStale = sync.statusState === "STALE";
  const queueTone: Tone = sync.statusState === "UNKNOWN" ? "neutral" : queueStale ? "warning" : sync.criticalBacklog || sync.gapDetected ? "danger" : (sync.queueDepth ?? 0) > 0 ? "info" : "success";
  return <div className="dn-grid-2">
    <Group title="Heartbeat" tone={heartbeat.state === "ONLINE" ? "success" : "danger"} status={heartbeat.state === "ONLINE" ? "Checking in" : "Not checking in"}>
      Last check-in: {formatRelative(heartbeat.lastSeenAt, now)}{heartbeat.lastSeenAt ? ` (${formatDateTime(heartbeat.lastSeenAt)})` : ""}.
    </Group>
    <Group title="Data sync" tone={sync.lastSuccessfulSyncAt ? "success" : "neutral"} status={sync.lastSuccessfulSyncAt ? "Syncing" : "No sync yet"}>
      Last successful sync: {formatRelative(sync.lastSuccessfulSyncAt, now, "none recorded")}. Accepted sequence {sync.acceptedSequence}.
      {sync.errorCode && queueKnown ? ` Latest error: ${sync.errorCode}.` : ""}
    </Group>
    <Group title="Waiting to send" tone={queueTone} status={sync.statusState === "UNKNOWN" ? "Not reported" : queueStale ? "Report is old" : sync.criticalBacklog ? "Critical backlog" : `${sync.queueDepth ?? 0} waiting`}>
      {sync.statusState === "UNKNOWN" && "The hub has not reported its queue. This does not mean the queue is empty."}
      {queueStale && `The last queue report (${formatDateTime(sync.statusReportedAt)}) is out of date, so the current queue is unknown.`}
      {queueKnown && `${sync.queueDepth ?? 0} event${sync.queueDepth === 1 ? "" : "s"} waiting as of ${formatDateTime(sync.statusReportedAt)}.${sync.gapDetected ? " A gap was detected and needs reconciliation." : " No known gap."}${sync.telemetryPaused ? ` Telemetry is paused (${sync.droppedTelemetryCount ?? 0} deferred).` : ""}`}
    </Group>
    <Group title="Installed Hub software" tone={displayVersion ? "info" : "neutral"} status={displayVersion ?? "Not reported"}>
      {update.updatedAt ? `Last updater report: ${formatDateTime(update.updatedAt)}.` : "No updater report received."}
      {displayVersion && reportedVersion !== displayVersion ? ` Internal version ${reportedVersion}.` : ""}
    </Group>
    <Group title="Home Panels" tone={noPanelsText(status.homePanels) ? "neutral" : "info"} status={noPanelsText(status.homePanels) ?? `${status.homePanels?.panels.length} paired`}>
      {!noPanelsText(status.homePanels) && <HomePanels view={status.homePanels} now={now} />}
    </Group>
    <Group title="Updates" tone={update.busy ? "warning" : "neutral"} status={update.busy ? "Update in progress" : "Manual updates"}>
      Phase {update.phase.toLowerCase().replace(/_/g, " ")}; trust {update.trustState.toLowerCase().replace(/_/g, " ")}.
    </Group>
    <div style={{ gridColumn: "1 / -1" }}>
      <KeyValues items={[
        { label: "Cloud policy", value: `Revision ${sync.acknowledgedCloudRevision} confirmed of ${sync.cloudConfigurationRevision}` },
        { label: "Open incidents", value: incidents.openCount },
        { label: "Replacement hub", value: status.replacement.replacementCandidates.length ? `${status.replacement.replacementCandidates.length} candidate${status.replacement.replacementCandidates.length === 1 ? "" : "s"} waiting` : "None in progress" },
        { label: "Setup", value: `${titleCase(status.installation.status)} · ${status.installation.activeAreaCount} active ${status.installation.activeAreaCount === 1 ? "room" : "rooms"}` },
      ]} />
    </div>
  </div>;
}

export function CredentialHistory({ credentials }: { credentials: OperatorCredential[] }) {
  if (!credentials.length) return <Notice tone="neutral" live="off">No operator credential has been issued for this hub yet.</Notice>;
  return <ol className="dn-list" aria-label="Operator credential versions">{credentials.map((credential) => <li key={credential.version} className="dn-item">
    <strong>Version {credential.version}</strong> · {credential.state.toLowerCase()} · <span style={{ color: "var(--muted)" }}>{credential.activatedAt ? `active since ${formatDateTime(credential.activatedAt)}` : credential.acknowledgedAt ? `acknowledged ${formatDateTime(credential.acknowledgedAt)}` : credential.deliveredAt ? `delivered ${formatDateTime(credential.deliveredAt)}` : `issued ${formatDateTime(credential.issuedAt)}`}</span>
  </li>)}</ol>;
}
