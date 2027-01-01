"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useStaff } from "../../../_staff/StaffProvider";
import { Badge, Button, Card, EmptyState, KeyValues, LinkButton, Notice, PageHeader, Skeleton } from "../../../_staff/ui";
import { formatDateTime, formatRelative } from "../../../_staff/portalCore";
import { canViewHubInventory } from "../../../../lib/companyHubInventoryCore";
import { lifecycleTone, listQueryFrom, onlineLabel, onlineTone, updateStatusLabel, updateStatusTone } from "../../../_staff/hubInventoryView";
import { HomePanels } from "../../../_staff/HomePanels";
import type { HubListItem } from "../HubsClient";

type Detail = HubListItem & {
  devices?: Array<{ id: string; name: string; room: string | null; batteryPercent: number | null; lowBattery: boolean; lastSeenAt: string | null }>;
  home: HubListItem["home"] & { region: string | null; country: string | null; lifecycle: string | null; installationStatus: string | null };
  update: HubListItem["update"] & { trustState: string; busy: boolean; attemptId: string | null };
  identity: { hubStateCode: string; installationGeneration: number; createdAt: string | null; replacedAt: string | null; revokedAt: string | null };
  replacement: { replaces: { id: string; reference: string } | null; replacedBy: Array<{ id: string; reference: string; lifecycle: string }> };
  syncDetail: { acceptedSequence: number; cloudConfigurationRevision: number; acknowledgedCloudRevision: number; telemetryPaused: boolean | null; droppedTelemetryCount: number | null };
};
type DetailBody = { hub?: Detail; generatedAt?: string };

const when = (value: string | null, now: number, empty: string) => value ? <><time dateTime={value}>{formatDateTime(value)}</time> ({formatRelative(value, now)})</> : empty;

export default function HubDetailClient({ hubId }: { hubId: string }) {
  const { call, role, sessionState } = useStaff();
  const params = useSearchParams();
  const listQuery = listQueryFrom(params);
  const [data, setData] = useState<DetailBody | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; notFound: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const allowed = role === null ? null : canViewHubInventory(role);
  const back = { href: `/installer/hubs${listQuery ? `?${listQuery}` : ""}`, label: "All Hubs" };

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true); setError(null);
    try {
      const result = await call<DetailBody>(`/api/company/hubs/${encodeURIComponent(hubId)}`, undefined, { fallback: "This Hub could not be loaded.", signal });
      if (signal.aborted) return;
      if (!result.ok) { setError({ message: result.message, notFound: result.status === 404 }); setData(null); setLoading(false); return; }
      setData(result.body); setNow(Date.now()); setLoading(false);
    } catch { /* superseded request */ }
  }, [call, hubId]);

  useEffect(() => {
    if (sessionState !== "active" || allowed === false) return;
    const controller = new AbortController();
    // Initial data load: state is set after the awaited request, not synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reload, sessionState, allowed]);

  if (allowed === false) return <>
    <PageHeader title="Hub details" back={back} />
    <EmptyState title="Hubs is for executives">Your role does not include the Hub fleet view.</EmptyState>
  </>;

  const hub = data?.hub;
  return <>
    <PageHeader title={hub ? hub.reference : "Hub details"} back={back}
      description="Check the Hub’s connection, installed software and latest update report."
      actions={<Button onClick={() => setReload((n) => n + 1)} loading={loading} loadingLabel="Refreshing…">Refresh Hub details</Button>} />
    {error && (error.notFound
      ? <EmptyState title="Hub not found" action={<LinkButton href={back.href}>Back to all Hubs</LinkButton>}>This Hub does not exist or is no longer listed.</EmptyState>
      : <Notice tone="danger" live="assertive" title="This Hub could not be loaded">{error.message} <Button small onClick={() => setReload((n) => n + 1)}>Try again</Button></Notice>)}
    {loading && !hub && !error && <Skeleton lines={5} />}
    {hub && <div className="dn-stack">
      <p className="dn-sub" role="status" aria-live="polite">Data fetched {formatDateTime(data?.generatedAt)}{loading ? " · refreshing…" : ""}</p>
      {hub.reportsAreLastKnown && <Notice tone="warning" title="Showing the last information this Hub reported">The Hub is not currently checking in, so the software, sync and update details below may be out of date.</Notice>}
      <Card label="Summary">
        <KeyValues items={[
          { label: "Hub reference", value: hub.reference },
          { label: "Lifecycle", value: <><Badge tone={lifecycleTone(hub.lifecycle.key)}>{hub.lifecycle.label}</Badge><div className="dn-sub">{hub.lifecycle.detail}</div></> },
          { label: "Linked Home", value: `${hub.home.reference}${hub.home.city ? ` · ${hub.home.city}` : ""}${hub.home.region ? `, ${hub.home.region}` : ""}${hub.home.country ? ` (${hub.home.country})` : ""}` },
          { label: "Home status", value: hub.home.lifecycle ? `${hub.home.lifecycle.toLowerCase().replace(/_/g, " ")}${hub.home.installationStatus ? ` · installation ${hub.home.installationStatus.toLowerCase().replace(/_/g, " ")}` : ""}` : "Not recorded" },
          { label: "Installation generation", value: hub.identity.installationGeneration },
          { label: "Enrolled", value: when(hub.identity.createdAt, now, "Not recorded") },
        ]} />
      </Card>
      <Card label="Connectivity and sync">
        <h2 className="dn-hub-h2">Connectivity and sync</h2>
        <p className="dn-sub">Online status, sync and updates are separate signals. One can be healthy while another is not.</p>
        <KeyValues items={[
          { label: "Online status", value: <Badge tone={onlineTone(hub.heartbeat.state)}>{onlineLabel(hub.heartbeat.state)}</Badge> },
          { label: "Last Hub check-in", value: when(hub.heartbeat.lastAcceptedAt, now, "None accepted yet") },
          { label: "Last successful sync", value: when(hub.sync.lastSuccessfulAt, now, "Never") },
          { label: "Accepted sync sequence", value: hub.syncDetail.acceptedSequence },
          { label: "Waiting to send", value: hub.sync.queueReport === "FRESH" ? `${hub.sync.queueDepth ?? 0} event${hub.sync.queueDepth === 1 ? "" : "s"}` : hub.sync.queueReport === "STALE" ? "Report is out of date" : "Not reported" },
          { label: "Latest sync error", value: hub.sync.queueReport === "FRESH" ? (hub.sync.errorCode ?? "None reported") : "Unknown" },
          { label: "Gap / critical backlog", value: hub.sync.queueReport === "FRESH" ? `${hub.sync.gapDetected ? "Gap detected" : "No gap"} · ${hub.sync.criticalBacklog ? "critical backlog" : "no critical backlog"}` : "Unknown" },
          { label: "Cloud configuration", value: `Revision ${hub.syncDetail.acknowledgedCloudRevision} confirmed of ${hub.syncDetail.cloudConfigurationRevision}` },
        ]} />
      </Card>
      <Card label="Software">
        <h2 className="dn-hub-h2">Software</h2>
        <p className="dn-sub">The installed version comes from the Hub’s last report. Follow the rollout to see whether a newer release is waiting, installing or confirmed.</p>
        <LinkButton href="/installer/hubs#hub-updates-heading" small>View rollout progress</LinkButton>
        <KeyValues items={[
          { label: "Installed version", value: <><strong>{hub.installedOs.display}</strong>{hub.installedOs.mapped && <div className="dn-sub">Internal version {hub.installedOs.internal}</div>}{!hub.installedOs.reported && <div className="dn-sub">The Hub has not reported its software version.</div>}</> },
          { label: "Latest update report", value: <><Badge tone={updateStatusTone(hub.update.status)}>{updateStatusLabel(hub.update.status)}</Badge><div className="dn-sub">{hub.update.reportedAt ? when(hub.update.reportedAt, now, "") : "No report time recorded"}</div></> },
          { label: "Update phase", value: hub.update.phase.toLowerCase().replace(/_/g, " ") },
          { label: "Updater trust", value: hub.update.trustState.toLowerCase().replace(/_/g, " ") },
          { label: "Update in progress", value: hub.update.busy ? "Yes" : "No" },
          { label: "Attempted release", value: hub.update.attemptedReleaseId ?? "None reported" },
          { label: "Attempt result", value: hub.update.resultCode ?? "None reported" },
          { label: "Attempt reference", value: hub.update.attemptId ?? "None reported" },
        ]} />
      </Card>
      <Card label="Home Panels">
        <h2 className="dn-hub-h2">Home Panels</h2>
        <p className="dn-sub">Wall panels paired with this Hub, as it last reported them. They take new software from the Hub by themselves.</p>
        <div style={{ marginTop: 12 }}><HomePanels view={hub.homePanels} now={now} /></div>
      </Card>
      <Card label="Inventory">
        <h2 className="dn-hub-h2">Inventory</h2>
        <KeyValues items={[
          { label: "Permanent property devices", value: <>{hub.counts.propertyDevices}<div className="dn-sub">Commissioned property devices on this Hub. Each channel counted once; tenant-private, removed and retired devices are excluded.</div></> },
          { label: "Active Home areas", value: hub.counts.activeAreas === null ? <>Not applicable<div className="dn-sub">This Hub is not currently speaking for the Home, so the Home’s areas are not attributed to it.</div></> : <>{hub.counts.activeAreas}<div className="dn-sub">Areas belong to the Home and include empty ones.</div></> },
        ]} />
      </Card>
      <Card label="Devices">
        <h2 className="dn-hub-h2">Devices</h2>
        {hub.devices?.length ? <div style={{ overflowX: "auto" }}><table>
          <thead><tr><th scope="col">Room</th><th scope="col">Device</th><th scope="col">Battery level</th><th scope="col">Last seen</th></tr></thead>
          <tbody>{hub.devices.map((device) => <tr key={device.id}>
            <td>{device.room ?? "—"}</td><th scope="row">{device.name}</th>
            <td>{device.batteryPercent === null ? "—" : `${device.batteryPercent}%`}{device.lowBattery && <> · Low battery</>}</td>
            <td>{device.lastSeenAt ? <time dateTime={device.lastSeenAt}>{formatDateTime(device.lastSeenAt)}</time> : "—"}</td>
          </tr>)}</tbody>
        </table></div> : <p>No permanent property devices to show.</p>}
      </Card>
      {(hub.replacement.replaces || hub.replacement.replacedBy.length > 0) && <Card label="Replacement history">
        <h2 className="dn-hub-h2">Replacement history</h2>
        <KeyValues items={[
          { label: "Replaces", value: hub.replacement.replaces ? <Link href={`/installer/hubs/${hub.replacement.replaces.id}${listQuery ? `?${listQuery}` : ""}` as never}>{hub.replacement.replaces.reference}</Link> : "Nothing" },
          { label: "Replaced by", value: hub.replacement.replacedBy.length ? <ul className="dn-list">{hub.replacement.replacedBy.map((item) => <li key={item.id}><Link href={`/installer/hubs/${item.id}${listQuery ? `?${listQuery}` : ""}` as never}>{item.reference}</Link> ({item.lifecycle.toLowerCase()})</li>)}</ul> : "Nothing" },
        ]} />
      </Card>}
    </div>}
  </>;
}
