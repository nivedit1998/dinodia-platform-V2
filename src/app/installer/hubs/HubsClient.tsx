"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useStaff } from "../../_staff/StaffProvider";
import { useQueryState } from "../../_staff/useQueryState";
import { Badge, Button, EmptyState, LinkButton, Notice, PageHeader, SelectField, Skeleton, TextField } from "../../_staff/ui";
import { formatDateTime, formatRelative } from "../../_staff/portalCore";
import { canViewHubInventory } from "../../../lib/companyHubInventoryCore";
import type { HomePanelView } from "../../../lib/homePanelReport";
import { HomePanels } from "../../_staff/HomePanels";
import HubUpdatesPanel from "./HubUpdatesPanel";
import { LIFECYCLE_OPTIONS, ONLINE_OPTIONS, lifecycleTone, onlineLabel, onlineTone, updateStatusLabel, updateStatusTone } from "../../_staff/hubInventoryView";

export type HubListItem = {
  id: string; reference: string;
  home: { reference: string; city: string | null };
  lifecycle: { key: string; label: string; detail: string };
  heartbeat: { state: string; lastAcceptedAt: string | null };
  sync: { lastSuccessfulAt: string | null; state: string; queueReport: string; queueDepth: number | null; errorCode: string | null; gapDetected: boolean | null; criticalBacklog: boolean | null };
  installedOs: { display: string; internal: string | null; mapped: boolean; reported: boolean };
  update: { status: string; phase: string; reportedAt: string | null; attemptedReleaseId: string | null; resultCode: string | null };
  reportsAreLastKnown: boolean;
  homePanels: HomePanelView;
  counts: { propertyDevices: number; activeAreas: number | null };
};
type ListBody = { items?: HubListItem[]; page?: number; totalPages?: number; total?: number; pageSize?: number; generatedAt?: string };

export function LastOnline({ item, now }: { item: Pick<HubListItem, "heartbeat" | "sync">; now: number }) {
  const { heartbeat, sync } = item;
  return <div className="dn-stack" style={{ gap: 4 }}>
    <div><Badge tone={onlineTone(heartbeat.state)}>{onlineLabel(heartbeat.state)}</Badge></div>
    <div className="dn-sub">Last check-in: {heartbeat.lastAcceptedAt ? <><time dateTime={heartbeat.lastAcceptedAt}>{formatDateTime(heartbeat.lastAcceptedAt)}</time> ({formatRelative(heartbeat.lastAcceptedAt, now)})</> : "none accepted"}</div>
    <div className="dn-sub">Last successful sync: {sync.lastSuccessfulAt ? <><time dateTime={sync.lastSuccessfulAt}>{formatDateTime(sync.lastSuccessfulAt)}</time> ({formatRelative(sync.lastSuccessfulAt, now)})</> : "never"}</div>
    {(sync.errorCode || sync.gapDetected || sync.criticalBacklog) && <div className="dn-sub">Sync needs attention: {[sync.errorCode, sync.gapDetected ? "gap detected" : "", sync.criticalBacklog ? "critical backlog" : ""].filter(Boolean).join(", ")}.</div>}
  </div>;
}

export function OsCell({ item }: { item: Pick<HubListItem, "installedOs" | "reportsAreLastKnown"> }) {
  const { installedOs } = item;
  return <div className="dn-stack" style={{ gap: 4 }}>
    <strong>{installedOs.display}</strong>
    {installedOs.mapped && <span className="dn-sub">Reported as {installedOs.internal}</span>}
    {!installedOs.reported && <span className="dn-sub">The Hub has not reported its software version.</span>}
    {installedOs.reported && item.reportsAreLastKnown && <span className="dn-sub">Last reported; the Hub is not checking in.</span>}
  </div>;
}

export function UpdateCell({ item, now }: { item: Pick<HubListItem, "update">; now: number }) {
  const { update } = item;
  return <div className="dn-stack" style={{ gap: 4 }}>
    <div><Badge tone={updateStatusTone(update.status)}>{updateStatusLabel(update.status)}</Badge></div>
    <div className="dn-sub">{update.reportedAt ? <>Reported <time dateTime={update.reportedAt}>{formatDateTime(update.reportedAt)}</time> ({formatRelative(update.reportedAt, now)})</> : "No report time recorded"}</div>
    {update.resultCode && <div className="dn-sub">Result: {update.resultCode}</div>}
  </div>;
}

function HomeCell({ item, listQuery }: { item: HubListItem; listQuery: string }) {
  const href = `/installer/hubs/${encodeURIComponent(item.id)}${listQuery ? `?${listQuery}` : ""}`;
  return <div className="dn-stack" style={{ gap: 4 }}>
    <Link href={href as never} className="dn-hub-link">{item.reference}</Link>
    <span className="dn-sub">{item.home.reference}{item.home.city ? ` · ${item.home.city}` : ""}</span>
    <div><Badge tone={lifecycleTone(item.lifecycle.key)}>{item.lifecycle.label}</Badge></div>
  </div>;
}

export default function HubsClient() {
  const { call, role, sessionState } = useStaff();
  const [q, setQ] = useQueryState("q");
  const [lifecycle, setLifecycle] = useQueryState("lifecycle", "current");
  const [online, setOnline] = useQueryState("online", "all");
  const [pageText, setPageText] = useQueryState("page", "1");
  const page = Math.max(1, Number.parseInt(pageText, 10) || 1);
  const [draft, setDraft] = useState(q);
  const [data, setData] = useState<ListBody | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const allowed = role === null ? null : canViewHubInventory(role);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true); setError("");
    const query = new URLSearchParams({ lifecycle, online, page: String(page) });
    if (q) query.set("q", q);
    try {
      const result = await call<ListBody>(`/api/company/hubs?${query}`, undefined, { fallback: "The Hubs could not be loaded.", signal });
      if (signal.aborted) return;
      if (!result.ok) { setError(result.message); setData(null); setLoading(false); return; }
      setData(result.body); setNow(Date.now()); setLoading(false);
    } catch { /* superseded request */ }
  }, [call, q, lifecycle, online, page]);

  // One fetch per filter change or manual refresh. There is no background polling.
  useEffect(() => {
    if (sessionState !== "active" || allowed === false) return;
    const controller = new AbortController();
    // Initial data load: state is set after the awaited request, not synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reload, sessionState, allowed]);

  const submitSearch = (event: React.FormEvent) => { event.preventDefault(); setPageText("1"); setQ(draft.trim()); };
  const clearFilters = () => { setDraft(""); setQ(""); setLifecycle("current"); setOnline("all"); setPageText("1"); };
  const filtered = Boolean(q) || lifecycle !== "current" || online !== "all";
  const listQuery = (() => { const p = new URLSearchParams(); if (q) p.set("q", q); if (lifecycle !== "current") p.set("lifecycle", lifecycle); if (online !== "all") p.set("online", online); if (page > 1) p.set("page", String(page)); return p.toString(); })();

  if (allowed === false) return <>
    <PageHeader title="Hubs" />
    <EmptyState title="Hubs is for executives">Your role does not include the Hub fleet view. Your other Company Portal pages are unchanged.</EmptyState>
  </>;

  const items = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;
  return <>
    <PageHeader title="Hubs" description="See which Hubs are online, what software they run and whether an update needs attention."
      actions={<Button onClick={() => setReload((n) => n + 1)} loading={loading} loadingLabel="Refreshing…">Refresh Hub list</Button>} />
    <nav className="dn-row" aria-label="Hubs sections" style={{ flexWrap: "wrap", gap: 8 }}>
      <LinkButton small href="#hub-inventory-heading">Find a Hub</LinkButton>
      <LinkButton small href="#hub-updates-heading">Manage software updates</LinkButton>
    </nav>
    <h2 id="hub-inventory-heading" className="dn-anchor" style={{ margin: "20px 0 4px" }}>Hub inventory</h2>
    <form className="dn-hub-filters" role="search" aria-label="Find Hubs" onSubmit={submitSearch}>
      <TextField label="Search" hint="Hub reference, Home reference or city" value={draft} maxLength={64} onChange={(event) => setDraft(event.target.value)} autoComplete="off" />
      <SelectField label="Lifecycle" value={lifecycle} onChange={(event) => { setPageText("1"); setLifecycle(event.target.value); }}>
        {LIFECYCLE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </SelectField>
      <SelectField label="Online status" value={online} onChange={(event) => { setPageText("1"); setOnline(event.target.value); }}>
        {ONLINE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </SelectField>
      <div className="dn-row dn-hub-filter-actions"><Button type="submit" variant="primary">Search</Button>{filtered && <Button onClick={clearFilters}>Clear filters</Button>}</div>
    </form>

    {error && <Notice tone="danger" live="assertive" title="Hubs could not be loaded">{error} <Button small onClick={() => setReload((n) => n + 1)}>Try again</Button></Notice>}
    {loading && !data && !error && <Skeleton lines={5} />}
    {data && <p className="dn-sub" role="status" aria-live="polite">
      {data.total === 0 ? "No Hubs" : `${data.total} Hub${data.total === 1 ? "" : "s"}`} · page {data.page} of {totalPages} · data fetched {formatDateTime(data.generatedAt)}{loading ? " · refreshing…" : ""}
    </p>}
    {data && items.length === 0 && !error && (filtered
      ? <EmptyState title="No Hubs match" action={<Button onClick={clearFilters}>Clear filters</Button>}>Try a different search or lifecycle. The default view shows current Hubs only.</EmptyState>
      : <EmptyState title="No current Hubs yet">Hubs appear here once they are enrolled and linked to a Home.</EmptyState>)}

    {items.length > 0 && <>
      <div className="dn-hub-table-wrap">
        <table className="dn-hub-table">
          <caption className="dn-sr">Hubs, one row per Hub</caption>
          <thead><tr><th scope="col">Hub / Home</th><th scope="col">Installed version</th><th scope="col">Home Panel</th><th scope="col">Connection</th><th scope="col">Devices</th><th scope="col">Areas</th><th scope="col">Latest update</th></tr></thead>
          <tbody>{items.map((item) => <tr key={item.id}>
            <td><HomeCell item={item} listQuery={listQuery} /></td>
            <td><OsCell item={item} /></td>
            <td><HomePanels view={item.homePanels} now={now} compact /></td>
            <td><LastOnline item={item} now={now} /></td>
            <td>{item.counts.propertyDevices}</td>
            <td>{item.counts.activeAreas === null ? <span className="dn-sub">Not applicable</span> : item.counts.activeAreas}</td>
            <td><UpdateCell item={item} now={now} /></td>
          </tr>)}</tbody>
        </table>
      </div>
      <ul className="dn-list dn-hub-cards" aria-label="Hubs">{items.map((item) => <li key={item.id} className="dn-item">
        <HomeCell item={item} listQuery={listQuery} />
        <dl className="dn-kv" style={{ marginTop: 12 }}>
          <div><dt>Installed version</dt><dd><OsCell item={item} /></dd></div>
          <div><dt>Home Panel</dt><dd><HomePanels view={item.homePanels} now={now} compact /></dd></div>
          <div><dt>Connection</dt><dd><LastOnline item={item} now={now} /></dd></div>
          <div><dt>Permanent property devices</dt><dd>{item.counts.propertyDevices}</dd></div>
          <div><dt>Active Home areas</dt><dd>{item.counts.activeAreas === null ? "Not applicable" : item.counts.activeAreas}</dd></div>
          <div><dt>Latest update</dt><dd><UpdateCell item={item} now={now} /></dd></div>
        </dl>
      </li>)}</ul>
      <nav className="dn-row dn-hub-pager" aria-label="Pages">
        <Button disabled={page <= 1 || loading} onClick={() => setPageText(String(page - 1))}>Previous</Button>
        <span className="dn-sub">Page {data?.page ?? page} of {totalPages}</span>
        <Button disabled={page >= totalPages || loading} onClick={() => setPageText(String(page + 1))}>Next</Button>
      </nav>
    </>}
    <p className="dn-sub">Counts show permanent property devices (each channel counted once) and active Home areas. Tenant-private, removed and retired devices are excluded.</p>
    <HubUpdatesPanel />
  </>;
}
