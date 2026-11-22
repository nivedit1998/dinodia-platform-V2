"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useStaff } from "../../_staff/StaffProvider";
import type { CallResult } from "../../_staff/StaffProvider";
import { useQueryState } from "../../_staff/useQueryState";
import { Button, Card, ConfirmDialog, EmptyState, FilterChips, LinkButton, Notice, PageHeader, SelectField, Skeleton, StateBadge, TextField } from "../../_staff/ui";
import type { ConfirmRequest } from "../../_staff/ui";
import { formatDateTime, isPrivileged, titleCase } from "../../_staff/portalCore";

type Employee = { id: string; displayName: string; role: string };
type RequestRow = {
  requestId: string; reference: string; homeId: string; address: string; hubInstallationId: string | null;
  requestedAreaId: string | null; areaName: string | null; category: string; notes: string | null;
  status: string; revision: number; createdAt: string;
  work: null | { workflowId: string; assignedEmployeeId: string; state: string; revision: number };
};
type ListBody = { requests?: RequestRow[]; employees?: Employee[]; employee?: { id?: string; role?: string } };
type Msg = { tone: "success" | "danger" | "warning" | "info"; text: string };

export default function InstallationRequestsClient() {
  const { call, announce } = useStaff();
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [assignee, setAssignee] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Msg | null>(null);
  const [filter, setFilter] = useQueryState("show", "open");
  const [search, setSearch] = useQueryState("q", "");
  const [confirm, setConfirm] = useState<(ConfirmRequest & { run: () => Promise<void> }) | null>(null);
  const keys = useRef(new Map<string, string>());

  const load = useCallback(async (): Promise<boolean> => {
    const result: CallResult<ListBody> = await call<ListBody>("/api/installer/installation-requests", undefined, { fallback: "The installation requests could not be loaded." });
    setLoading(false);
    if (!result.ok) { setLoadError(result.message); return false; }
    setRows(result.body.requests ?? []); setEmployees(result.body.employees ?? []);
    setEmployeeId(result.body.employee?.id ?? ""); setRole(result.body.employee?.role ?? ""); setLoadError("");
    return true;
  }, [call]);

  // Initial data load: state is set after the awaited request, not synchronously.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  async function transition(row: RequestRow, kind: "start" | "complete", assignedEmployeeId?: string) {
    if (busy) return;
    setBusy(row.requestId); setNotice(null);
    // Same key for the same request at the same revision, so a retry after a dropped connection is a replay, not a second change.
    const keyId = `${row.requestId}:${row.revision}:${kind}:${assignedEmployeeId ?? ""}`;
    if (!keys.current.has(keyId)) keys.current.set(keyId, `install-work-${kind}-${crypto.randomUUID()}`);
    const result = await call<{ state?: string }>(`/api/installer/installation-requests/${encodeURIComponent(row.requestId)}/${kind}`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": keys.current.get(keyId)! },
      body: JSON.stringify(kind === "complete" ? { expectedRevision: row.revision } : { expectedRevision: row.revision, ...(assignedEmployeeId ? { assignedEmployeeId } : {}) }),
    }, { fallback: "The request could not be updated." });
    if (!result.ok) {
      if (result.kind === "conflict") { await load(); setNotice({ tone: "warning", text: "Someone else changed this request while you were looking at it. The list has been refreshed; check its new status and try again if it still applies." }); }
      else if (result.kind === "network") setNotice({ tone: "warning", text: "We could not confirm whether that was saved. Press the same button again to check; it will not be applied twice." });
      else setNotice({ tone: "danger", text: result.message });
      setBusy(null);
      return;
    }
    keys.current.delete(keyId);
    const ok = await load();
    const text = kind === "complete" ? `${row.reference}: the installation result is recorded.`
      : result.body.state === "ASSIGNED" ? `${row.reference} is assigned. The installer will see it under Assigned work.`
      : `${row.reference}: work has started. Open it from Assigned work to continue.`;
    setNotice({ tone: "success", text: ok ? text : `${text} (The list could not be refreshed; use Refresh to see the latest.)` });
    announce(text);
    setBusy(null);
  }

  const mine = (row: RequestRow) => row.work?.assignedEmployeeId === employeeId;
  const needsAction = (row: RequestRow) => (row.status === "SUBMITTED") || (mine(row) && ["ASSIGNED", "IN_PROGRESS"].includes(row.work?.state ?? ""));
  const needle = search.trim().toLowerCase();
  const visible = rows.filter((row) => {
    if (filter === "open" && !needsAction(row)) return false;
    if (filter === "mine" && !mine(row)) return false;
    return !needle || [row.reference, row.address, row.category, row.areaName ?? "", row.notes ?? ""].some((value) => value.toLowerCase().includes(needle));
  });
  const privileged = isPrivileged(role);

  return <>
    <PageHeader
      title="Installation requests"
      description="Customer requests for permanent device installation. Starting work assigns one installer and stops the customer cancelling. Radio commissioning stays off unless this hub's protocol and device list are approved."
      actions={<Button onClick={() => { setLoading(true); void load().then((ok) => { if (ok) announce("Installation requests refreshed"); }); }}>Refresh</Button>}
    />
    {notice && <div style={{ marginBottom: 14 }}><Notice tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</Notice></div>}
    {loadError && <div style={{ marginBottom: 14 }}><Notice tone="danger" title="Could not load requests">{loadError}</Notice></div>}
    {loading && rows.length === 0 ? <Skeleton /> : <>
      <div className="dn-row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
        <FilterChips label="Show" value={filter} onChange={setFilter} options={[
          { value: "open", label: "Needs action", count: rows.filter(needsAction).length },
          { value: "mine", label: "Assigned to me", count: rows.filter(mine).length },
          { value: "all", label: "All", count: rows.length },
        ]} />
        <div style={{ minWidth: 220, flex: "0 1 320px" }}><TextField label="Search requests" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Reference, address or room" /></div>
      </div>
      {rows.length === 0 && !loadError ? <EmptyState title="No installation requests yet">New customer requests appear here for operations managers and installers.</EmptyState>
        : visible.length === 0 ? <EmptyState title="Nothing matches" action={<Button onClick={() => { setFilter("all"); setSearch(""); }}>Show everything</Button>}>No request fits this filter. Try “All”.</EmptyState>
        : <ul className="dn-list">{visible.map((row) => {
          const assignedName = employees.find((person) => person.id === row.work?.assignedEmployeeId)?.displayName;
          const rowBusy = busy === row.requestId;
          const chosen = assignee[row.requestId] || "";
          return <li key={row.requestId}><Card attention={needsAction(row)} label={`Request ${row.reference}`}>
            <div className="dn-row-between">
              <div>
                <p className="dn-ref" style={{ margin: 0 }}>{row.reference} · {titleCase(row.category)}</p>
                <h2 style={{ marginTop: 4 }}>{row.address || "Address unavailable"}</h2>
                <p className="dn-sub">{row.requestedAreaId ? row.areaName || "The requested room no longer exists" : "Whole property"} · requested {formatDateTime(row.createdAt)}</p>
              </div>
              <StateBadge state={row.work?.state || row.status} />
            </div>
            {row.notes && <p style={{ whiteSpace: "pre-wrap", fontSize: 14, margin: "12px 0 0" }}>{row.notes}</p>}
            {row.work && <p className="dn-sub">Assigned to {mine(row) ? "you" : assignedName || "another installer"}.</p>}
            <div className="dn-row" style={{ marginTop: 14 }}>
              {row.status === "SUBMITTED" && privileged && <>
                <div style={{ minWidth: 220 }}><SelectField label="Who should do this?" value={chosen} onChange={(event) => setAssignee((current) => ({ ...current, [row.requestId]: event.target.value }))}><option value="">Me</option>{employees.filter((person) => person.role === "INSTALLER").map((person) => <option key={person.id} value={person.id}>{person.displayName} · Installer</option>)}</SelectField></div>
                <Button variant="primary" loading={rowBusy} loadingLabel="Working…" disabled={busy !== null && !rowBusy} onClick={() => void transition(row, "start", chosen || undefined)}>{chosen ? "Assign to them" : "Take and start"}</Button>
              </>}
              {row.status === "SUBMITTED" && role === "INSTALLER" && <Button variant="primary" loading={rowBusy} loadingLabel="Starting…" disabled={busy !== null && !rowBusy} onClick={() => void transition(row, "start")}>Take and start</Button>}
              {mine(row) && row.work?.state === "ASSIGNED" && <Button variant="primary" loading={rowBusy} loadingLabel="Starting…" disabled={busy !== null && !rowBusy} onClick={() => void transition(row, "start")}>Start work</Button>}
              {mine(row) && row.work?.state === "IN_PROGRESS" && <>
                <LinkButton variant="primary" href={`/installer?work=${encodeURIComponent(row.work.workflowId)}`}>Open in Assigned work</LinkButton>
                <Button loading={rowBusy} loadingLabel="Recording…" disabled={busy !== null && !rowBusy} onClick={() => setConfirm({
                  title: `Record ${row.reference} as installed?`, confirmLabel: "Record result",
                  body: <>Only do this after the devices have synced and you have checked them. This closes the request for the customer.</>,
                  run: () => transition(row, "complete"),
                })}>Record installation result</Button>
              </>}
              {!needsAction(row) && !row.work && row.status !== "SUBMITTED" && <span className="dn-hint">Nothing for you to do on this request.</span>}
            </div>
          </Card></li>;
        })}</ul>}
    </>}
    <ConfirmDialog request={confirm} onCancel={() => setConfirm(null)} onConfirm={() => { const run = confirm?.run; setConfirm(null); void run?.(); }} />
  </>;
}
