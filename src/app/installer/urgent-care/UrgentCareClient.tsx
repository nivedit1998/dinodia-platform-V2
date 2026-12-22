"use client";

import { useEffect, useState } from "react";
import { useStaff } from "../../_staff/StaffProvider";
import { Badge, Button, EmptyState, LinkButton, Notice, PageHeader, Skeleton } from "../../_staff/ui";
import { formatDateTime } from "../../_staff/portalCore";
import { canViewHubInventory } from "../../../lib/companyHubInventoryCore";
import type { UrgentCareHome } from "../../../lib/urgentCare";

const statusLabel = (state: string, hub = false) => state === "ONLINE" ? "Online" :
  state === "OFFLINE" ? "Offline" : hub ? "Never reported" : "Unknown";

function ReportTime({ value }: { value: string | null }) {
  return value ? <time dateTime={value}>{formatDateTime(value)}</time> : <>—</>;
}

export default function UrgentCareClient() {
  const { call, role, sessionState } = useStaff();
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<{ request: number; homes: UrgentCareHome[]; error?: string } | null>(null);
  const allowed = canViewHubInventory(role);

  useEffect(() => {
    if (sessionState !== "active" || !allowed) return;
    const controller = new AbortController();
    void call<{ homes: UrgentCareHome[] }>("/api/company/urgent-care", undefined, {
      signal: controller.signal, fallback: "Urgent Care could not be loaded.",
    }).then(response => {
      if (controller.signal.aborted) return;
      setResult(response.ok
        ? { request, homes: response.body.homes }
        : { request, homes: [], error: response.message });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ request, homes: [], error: "Urgent Care could not be loaded." });
    });
    return () => controller.abort();
  }, [call, allowed, request, sessionState]);

  const loading = allowed && sessionState === "active" && result?.request !== request;
  return <>
    <PageHeader title="Urgent Care" description="Check Hub connectivity and permanent devices that may need attention."
      actions={allowed && <Button onClick={() => setRequest(value => value + 1)} loading={loading} loadingLabel="Refreshing…">Refresh</Button>} />
    {!allowed && role !== null && <EmptyState title="Urgent Care is for executives">Your role does not include fleet health access.</EmptyState>}
    {loading && <Skeleton />}
    {allowed && !loading && result?.error && <Notice tone="danger">{result.error}</Notice>}
    {allowed && !loading && result && !result.error && (
      result.homes.length === 0 ? <EmptyState title="No active Homes">Homes appear here once they have an active Hub.</EmptyState>
      : <div className="dn-urgent-homes">{result.homes.map(home => (
        <details key={home.id} className="dn-urgent-home">
          <summary>
            <strong>{home.reference}{home.city ? ` · ${home.city}` : ""}</strong>
            <span>Hub <Badge tone={home.state === "OFFLINE" ? "danger" : home.state === "ONLINE" ? "success" : "neutral"}>{statusLabel(home.state, true)}</Badge></span>
            <span>Last reported <ReportTime value={home.lastReported} /></span>
            <span>{home.counts.total} devices · {home.counts.online} online · {home.counts.offline} offline
              {home.counts.unknown > 0 && ` · ${home.counts.unknown} unknown`}
              {" · "}<strong>{home.counts.lowBattery} low battery</strong>
              {home.state !== "ONLINE" && <> · Last known device status</>}
            </span>
          </summary>
          <div className="dn-urgent-detail">
            {home.devices.length ? <div className="dn-urgent-table-wrap">
              <table className="dn-urgent-table" aria-label={`Permanent devices for ${home.reference}`}>
                <thead><tr><th scope="col">Device</th><th scope="col">Room</th><th scope="col">{home.state === "ONLINE" ? "Status" : "Last known status"}</th><th scope="col">Last reported</th><th scope="col">Battery level</th></tr></thead>
                <tbody>{home.devices.map(device => <tr key={device.id}>
                  <th scope="row">{device.name}</th><td>{device.room ?? "—"}</td><td>{statusLabel(device.state)}</td>
                  <td><ReportTime value={device.lastReported} /></td>
                  <td>{device.battery === null ? "—" : `${device.battery}%`}{device.battery !== null && device.battery < 30 && <> · Low battery</>}{device.batteryReportedAt && <div className="dn-sub">Battery last reported <ReportTime value={device.batteryReportedAt} /></div>}</td>
                </tr>)}</tbody>
              </table>
            </div> : <p>No commissioned permanent devices.</p>}
            <LinkButton href={`/installer/hubs/${home.id}`}>View Hub details</LinkButton>
          </div>
        </details>
      ))}</div>
    )}
  </>;
}
