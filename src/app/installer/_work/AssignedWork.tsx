"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useStaff } from "../../_staff/StaffProvider";
import type { CallResult } from "../../_staff/StaffProvider";
import { useQueryState } from "../../_staff/useQueryState";
import { Badge, Button, Card, ConfirmDialog, EmptyState, FilterChips, LinkButton, Notice, PageHeader, SelectField, Skeleton, StateBadge, TextField } from "../../_staff/ui";
import type { ConfirmRequest } from "../../_staff/ui";
import { formatDateTime, formatRelative, isPrivileged, kindLabel, needsAttention, nextStepFor, roleLabel } from "../../_staff/portalCore";
import { CredentialHistory, HubHealthPanel } from "./HubHealth";
import type { HubSyncStatus, OperatorCredential } from "./HubHealth";
import { openHubSession } from "./openHub";

type Remote = { state: "READY" | "RECONNECTING" | "RECONNECT_REQUIRED" | "HELD" | "UNCONFIGURED" | "UNAVAILABLE" | "UNKNOWN"; reportedAt: string | null; retryAvailableLocally: boolean };
type Workflow = {
  id: string; publicReference: string; kind: string; state: string; homeId: string | null; hubInstallationId: string | null; certifiedSerialNumber: string | null; reason: string | null; updatedAt: string;
  hubInstallation?: { secureUrl: string | null; secureVerified: boolean; reachability: "RECENT" | "STALE"; lastSeenAt: string | null; localUrl: string | null; localState: "CURRENT" | "STALE"; localReportedAt: string | null; localRevision: number; remoteAccess: Remote } | null;
};
type Employee = { id: string; displayName: string; role: string };
type ListBody = { workflows?: Workflow[]; employee?: { role?: string }; employees?: Employee[] };
type Pending = { tone: "success" | "danger" | "info" | "warning"; text: string };

const REMOTE_TEXT: Record<string, string> = {
  RECONNECTING: "Remote access is reconnecting. Progress comes from the hub's latest signed report.",
  RECONNECT_REQUIRED: "The existing tunnel needs assigned staff on the Home network to verify it before it can reconnect.",
  HELD: "Remote access is deliberately paused for maintenance. Automatic recovery will not override the hold.",
  READY: "Remote access is ready.",
};

export default function AssignedWork() {
  const { call, announce } = useStaff();
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [role, setRole] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [notice, setNotice] = useState<Pending | null>(null);
  const [filter, setFilter] = useQueryState("show", "all");
  const [search, setSearch] = useQueryState("q", "");
  const [focusWork] = useQueryState("work", "");
  const [showAssign, setShowAssign] = useState(false);

  const load = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
    let result: CallResult<ListBody>;
    try { result = await call<ListBody>("/api/installer/workflows", { signal }, { fallback: "Assigned work could not be loaded." }); } catch { return false; }
    setLoading(false);
    if (!result.ok) { setLoadError(result.message); return false; }
    setWorkflows(result.body.workflows ?? []); setRole(result.body.employee?.role ?? ""); setEmployees(result.body.employees ?? []);
    setRefreshedAt(new Date().toISOString()); setLoadError("");
    return true;
  }, [call]);

  // Same cadence as before: on entry, when the tab becomes visible, and every 60 s while visible.
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const tick = async () => { if (busy || document.visibilityState !== "visible") return; busy = true; try { await load(controller.signal); } finally { busy = false; } };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [load]);

  const items = useMemo(() => workflows.map((work) => ({ work, step: nextStepFor(work) })), [workflows]);
  const attentionCount = items.filter((item) => needsAttention(item.work)).length;
  const inProgress = items.filter((item) => item.work.state === "IN_PROGRESS").length;
  const visible = items.filter(({ work }) => {
    if (filter === "attention" && !needsAttention(work)) return false;
    if (filter === "progress" && work.state !== "IN_PROGRESS") return false;
    const needle = search.trim().toLowerCase();
    return !needle || [work.publicReference, work.certifiedSerialNumber ?? "", work.reason ?? "", kindLabel(work.kind)].some((value) => value.toLowerCase().includes(needle));
  });

  useEffect(() => {
    if (!focusWork || loading) return;
    document.getElementById(`work-${focusWork}`)?.scrollIntoView({ block: "start" });
  }, [focusWork, loading]);

  const privileged = isPrivileged(role);

  return <>
    <PageHeader
      title="Assigned work"
      description="Your installations and property jobs. Each card says what is blocking it and what to do next."
      actions={<>
        <Button onClick={() => { setLoading(true); void load().then((ok) => { if (ok) announce("Assigned work refreshed"); }); }}>Refresh</Button>
        {privileged && <Button variant="primary" onClick={() => setShowAssign((open) => !open)} aria-expanded={showAssign}>{showAssign ? "Close assignment form" : "Assign new work"}</Button>}
      </>}
    />
    {notice && <div style={{ marginBottom: 14 }}><Notice tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</Notice></div>}
    {loadError && <div style={{ marginBottom: 14 }}><Notice tone="danger" title="Could not load your work">{loadError} <Button small onClick={() => { setLoading(true); void load(); }}>Try again</Button></Notice></div>}
    {showAssign && privileged && <AssignForm employees={employees} onDone={async (text) => { setNotice({ tone: "success", text }); announce(text); setShowAssign(false); await load(); }} />}
    {loading && workflows.length === 0 ? <Skeleton lines={3} /> : <>
      <div className="dn-row" style={{ marginBottom: 14, justifyContent: "space-between" }}>
        <FilterChips label="Show" value={filter} onChange={setFilter} options={[{ value: "all", label: "All", count: items.length }, { value: "attention", label: "Needs attention", count: attentionCount }, { value: "progress", label: "In progress", count: inProgress }]} />
        <div style={{ minWidth: 220, flex: "0 1 320px" }}><TextField label="Search work" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Reference, serial or reason" /></div>
      </div>
      {refreshedAt && <p className="dn-hint" style={{ margin: "0 0 10px" }}>Updated {formatRelative(refreshedAt)}. This list refreshes about once a minute while this tab is open.</p>}
      {items.length === 0
        ? <EmptyState title="Nothing is assigned to you">When an operations manager assigns an installation, it appears here. {privileged ? "You can assign new work with the button above." : "You will not need to refresh for it; this page checks about once a minute."}</EmptyState>
        : visible.length === 0
          ? <EmptyState title="No work matches" action={<Button onClick={() => { setFilter("all"); setSearch(""); }}>Clear filters</Button>}>Try a different filter or search.</EmptyState>
          : <ul className="dn-list">{visible.map(({ work }) => <li key={work.id}><WorkCard work={work} privileged={privileged} highlighted={focusWork === work.id} reload={load} setNotice={(next) => { setNotice(next); if (next) announce(next.text); }} /></li>)}</ul>}
    </>}
  </>;
}

function AssignForm({ employees, onDone }: { employees: Employee[]; onDone: (message: string) => Promise<void> }) {
  const { call } = useStaff();
  const [pairingCode, setPairingCode] = useState("");
  const [assignee, setAssignee] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One key per exact submission so a retry after a dropped connection can never create a second assignment.
  const keyRef = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    const clearWhenHidden = () => { if (document.visibilityState !== "visible") setPairingCode(""); };
    document.addEventListener("visibilitychange", clearWhenHidden);
    return () => document.removeEventListener("visibilitychange", clearWhenHidden);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const signature = JSON.stringify([pairingCode.trim(), assignee, reason.trim()]);
    if (keyRef.current?.signature !== signature) keyRef.current = { signature, key: crypto.randomUUID() };
    const result = await call<{ work?: { publicReference?: string; idempotentReplay?: boolean } }>("/api/installer/workflows", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": keyRef.current.key },
      body: JSON.stringify({ pairingCode, assignedEmployeeId: assignee, reason }),
    }, { fallback: "The work could not be assigned." });
    setBusy(false);
    if (!result.ok) {
      setError(result.kind === "network" ? "We could not confirm whether this was saved. It is safe to press Assign again; it will not create a duplicate." : result.message);
      return;
    }
    const reference = result.body.work?.publicReference;
    keyRef.current = null; setPairingCode(""); setReason(""); setAssignee("");
    await onDone(result.body.work?.idempotentReplay ? `This pairing was already assigned${reference ? ` (${reference})` : ""}. No duplicate was created.` : `Work assigned${reference ? ` as ${reference}` : ""}. It now appears on the assignee's list.`);
  }

  return <div style={{ marginBottom: 16 }}><Card label="Assign installation work">
    <form onSubmit={submit} className="dn-stack">
      <div><h2>Assign installation work</h2><p className="dn-sub">Use the pairing code or QR text from the hub&apos;s setup screen. The hub, Home and serial come from the server; you only choose who does the work.</p></div>
      <TextField label="Pairing code or QR text" required autoComplete="one-time-code" value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} hint="Cleared automatically if you switch tabs." />
      <SelectField label="Assign to" required value={assignee} onChange={(event) => setAssignee(event.target.value)}>
        <option value="">Choose a person</option>
        {employees.map((person) => <option key={person.id} value={person.id}>{person.displayName} · {roleLabel(person.role)}</option>)}
      </SelectField>
      <TextField label="Reason" required maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} hint="Shown to the assignee, for example “New install at 12 Elm Road”." />
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="dn-row"><Button type="submit" variant="primary" loading={busy} loadingLabel="Assigning…">Assign work</Button></div>
    </form>
  </Card></div>;
}

function WorkCard({ work, privileged, highlighted, reload, setNotice }: { work: Workflow; privileged: boolean; highlighted: boolean; reload: () => Promise<boolean>; setNotice: (next: Pending | null) => void }) {
  const { call } = useStaff();
  const step = nextStepFor(work);
  const hub = work.hubInstallation;
  const remote = hub?.remoteAccess;
  const [busy, setBusy] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<OperatorCredential[] | null>(null);
  const [health, setHealth] = useState<HubSyncStatus | null>(null);
  const [healthAt, setHealthAt] = useState(0);
  const [healthMessage, setHealthMessage] = useState<Pending | null>(null);
  const [confirm, setConfirm] = useState<(ConfirmRequest & { run: () => Promise<void> }) | null>(null);
  const completionKey = useRef<string | null>(null);

  const canRetryLocally = Boolean(remote && ["RECONNECTING", "RECONNECT_REQUIRED"].includes(remote.state) && remote.retryAvailableLocally && hub?.localUrl);
  const isPermanent = work.kind === "PERMANENT_DEVICE_INSTALLATION";

  async function open(mode: "secure" | "local", fullDashboard: boolean, key: string) {
    if (!work.homeId || busy) return;
    setBusy(key); setNotice(null);
    const origin = mode === "secure" ? hub?.secureUrl ?? "" : hub?.localUrl ?? "";
    const outcome = await openHubSession({ homeId: work.homeId, workflowId: work.id, originUrl: origin, accessMode: mode, fullDashboard, call });
    setNotice({ tone: outcome.ok ? "success" : "danger", text: outcome.message });
    setBusy(null);
  }

  async function reserve() {
    if (!work.hubInstallationId || busy) return;
    setBusy("reserve"); setNotice(null);
    const result = await call(`/api/installer/hubs/${encodeURIComponent(work.hubInstallationId)}/cloudflare/reserve`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ workflowId: work.id, reason: "Reserve the installation-specific secure Dinodia OS endpoint" }),
    }, { fallback: "The secure endpoint could not be reserved." });
    if (!result.ok) { setNotice({ tone: "danger", text: result.kind === "network" ? `${result.message} Refresh to check whether it was reserved before trying again.` : result.message }); setBusy(null); return; }
    await reload();
    setNotice({ tone: "success", text: "Secure endpoint reserved. Open the Home-network Dinodia OS and finish its Cloudflare setup, then come back here." });
    setBusy(null);
  }

  async function refreshHealth(silent = false) {
    if (!work.homeId) return;
    if (!silent) setBusy("status");
    setHealthMessage({ tone: "info", text: "Checking the hub's recorded status…" });
    const result = await call<{ credentials?: OperatorCredential[]; heartbeat?: unknown; sync?: unknown; update?: unknown }>(`/api/installer/home-support/homes/${encodeURIComponent(work.homeId)}/os-access/status?${new URLSearchParams({ workflowId: work.id })}`, undefined, { fallback: "Hub status is unavailable." });
    if (!silent) setBusy(null);
    if (!result.ok) { setHealthMessage({ tone: "danger", text: result.message }); return; }
    const list = Array.isArray(result.body.credentials) ? result.body.credentials : [];
    setCredentials(list);
    if (result.body.heartbeat && result.body.sync && result.body.update) { setHealth(result.body as unknown as HubSyncStatus); setHealthAt(Date.now()); }
    setHealthMessage({ tone: "success", text: `Status refreshed at ${formatDateTime(new Date())}.` });
  }

  function askRotate() {
    setConfirm({
      title: credentials?.length ? "Rotate the operator credential?" : "Issue an operator credential?",
      body: <>This asks the hub to receive a new operator credential. The credential itself is never shown in the portal. {credentials?.length ? "The previous version stays valid for a short grace period." : ""}</>,
      confirmLabel: credentials?.length ? "Rotate credential" : "Issue credential",
      run: async () => {
        setBusy("rotate"); setHealthMessage({ tone: "info", text: "Submitting a protected request…" });
        const result = await call<{ version?: number }>(`/api/installer/home-support/homes/${encodeURIComponent(work.homeId!)}/os-access/rotate`, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ workflowId: work.id }),
        }, { fallback: "The credential request was not accepted." });
        setBusy(null);
        if (!result.ok) { setHealthMessage({ tone: "danger", text: result.message }); return; }
        setHealthMessage({ tone: "success", text: `Credential version ${result.body.version ?? ""} was requested. It is waiting for the hub to receive it.` });
        await refreshHealth(true);
      },
    });
  }

  function askComplete() {
    setConfirm({
      title: "Mark this installation complete?",
      body: <>The Home becomes ready for its first homeowner claim. The hub stays paired and keeps syncing. This cannot be undone from the portal.</>,
      confirmLabel: "Complete installation",
      run: async () => {
        if (!work.homeId) return;
        setBusy("complete"); setNotice(null);
        completionKey.current ??= crypto.randomUUID();
        const result = await call(`/api/installer/home-support/homes/${encodeURIComponent(work.homeId)}/installation/complete`, {
          method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": completionKey.current }, body: JSON.stringify({ workflowId: work.id }),
        }, { fallback: "The installation could not be completed." });
        setBusy(null);
        if (!result.ok) { setNotice({ tone: "danger", text: result.kind === "network" ? "We could not confirm whether the installation was completed. Refresh status, then press Complete again if it still shows as open; it will not be recorded twice." : result.message }); return; }
        completionKey.current = null;
        setNotice({ tone: "success", text: `${work.publicReference} is complete. The Home is ready for its first homeowner claim.` });
        await refreshHealth(true);
        await reload();
      },
    });
  }

  const installation = health?.installation;
  const primary = (() => {
    if (!work.hubInstallationId || !work.homeId) return <LinkButton variant="primary" href={`/installer/provision?workflowId=${encodeURIComponent(work.id)}`}>Provision this hub</LinkButton>;
    if (canRetryLocally) return <Button variant="primary" loading={busy === "retry"} loadingLabel="Opening…" onClick={() => void open("local", true, "retry")}>Retry remote-access recovery</Button>;
    if (!hub?.secureVerified && !hub?.localUrl) return <Button variant="primary" loading={busy === "reserve"} loadingLabel="Reserving…" onClick={() => void reserve()}>Reserve secure endpoint</Button>;
    if (hub?.secureVerified && isPermanent) return <Button variant="primary" loading={busy === "secure-install"} loadingLabel="Opening…" onClick={() => void open("secure", false, "secure-install")}>Open secure device installation</Button>;
    if (hub?.secureVerified) return <Button variant="primary" loading={busy === "secure"} loadingLabel="Opening…" onClick={() => void open("secure", isPermanent, "secure")}>Open Dinodia OS</Button>;
    return <Button variant="primary" loading={busy === "local"} loadingLabel="Opening…" onClick={() => void open("local", isPermanent, "local")}>{isPermanent ? "Open full Home dashboard (Home network)" : "Open Dinodia OS (Home network)"}</Button>;
  })();

  return <article id={`work-${work.id}`} className={`dn-card${needsAttention(work) ? " dn-attention" : ""}`} style={highlighted ? { outline: "3px solid var(--accent)", outlineOffset: 2 } : undefined} aria-label={`${kindLabel(work.kind)} ${work.publicReference}`}>
    <div className="dn-row-between">
      <div>
        <p className="dn-ref" style={{ margin: 0 }}>{work.publicReference}{work.certifiedSerialNumber ? ` · hub ${work.certifiedSerialNumber}` : ""}</p>
        <h2 style={{ marginTop: 4 }}>{kindLabel(work.kind)}</h2>
        <p className="dn-sub">{work.reason || "No reason was recorded."}</p>
      </div>
      <div className="dn-row"><StateBadge state={work.state} />{hub && <Badge tone={hub.reachability === "RECENT" ? "success" : "warning"}>{hub.reachability === "RECENT" ? "Hub online" : "Hub quiet"}</Badge>}</div>
    </div>
    <div className={`dn-next dn-next-${step.tone}`} style={{ marginTop: 14 }}><strong>{step.headline}</strong>{step.detail}</div>
    {remote && remote.state !== "READY" && REMOTE_TEXT[remote.state] && <p className="dn-sub">{REMOTE_TEXT[remote.state]}{remote.reportedAt ? ` Reported ${formatDateTime(remote.reportedAt)}.` : ""}</p>}
    <div className="dn-row" style={{ marginTop: 14 }}>
      {primary}
      {work.homeId && hub?.secureVerified && isPermanent && (canRetryLocally
        ? <Button loading={busy === "secure-install"} loadingLabel="Opening…" onClick={() => void open("secure", false, "secure-install")}>Open secure device installation</Button>
        : <Button loading={busy === "secure"} loadingLabel="Opening…" onClick={() => void open("secure", true, "secure")}>Open full Home dashboard</Button>)}
      {work.homeId && hub?.localUrl && hub?.secureVerified && <Button loading={busy === "local"} loadingLabel="Opening…" onClick={() => void open("local", isPermanent, "local")}>Open on Home network</Button>}
      {work.homeId && hub?.secureVerified === false && work.hubInstallationId && hub?.localUrl && <Button loading={busy === "reserve"} loadingLabel="Reserving…" onClick={() => void reserve()}>Reserve secure endpoint</Button>}
      {work.hubInstallationId && work.homeId && <LinkButton href={`/installer/home-support?homeId=${encodeURIComponent(work.homeId)}`}>Support access</LinkButton>}
      {work.hubInstallationId && work.homeId && hub?.localState === "STALE" && <span className="dn-hint">Home-network access needs a fresh check-in from the hub while it is on the same network.</span>}
    </div>
    {isPermanent && work.homeId && <p className="dn-hint">{hub?.secureVerified
      ? "To add a Matter device, open secure device installation and have its setup QR code ready."
      : "Matter QR setup is available once the Hub’s secure connection is verified."}</p>}
    {work.homeId && work.hubInstallationId && <details style={{ marginTop: 16 }} onToggle={(event) => { if ((event.currentTarget as HTMLDetailsElement).open && !health && !busy) void refreshHealth(true); }}>
      <summary style={{ cursor: "pointer", fontWeight: 600, minHeight: 44, display: "flex", alignItems: "center" }}>Hub health and credentials</summary>
      <div className="dn-stack" style={{ marginTop: 12 }}>
        <div className="dn-row">
          <Button small loading={busy === "status"} loadingLabel="Refreshing…" onClick={() => void refreshHealth()}>Refresh hub status</Button>
          {privileged && <Button small variant="primary" loading={busy === "rotate"} loadingLabel="Requesting…" onClick={askRotate} disabled={Boolean(credentials?.[0] && ["PENDING", "DELIVERED", "ACKNOWLEDGED"].includes(credentials[0].state))}>{credentials?.length ? "Rotate operator credential" : "Issue operator credential"}</Button>}
        </div>
        {healthMessage && <Notice tone={healthMessage.tone}>{healthMessage.text}</Notice>}
        {health ? <HubHealthPanel status={health} now={healthAt} /> : <p className="dn-hint">Open this section or press Refresh to load the hub&apos;s recorded status. Nothing is assumed until the hub has reported it.</p>}
        {credentials && <CredentialHistory credentials={credentials} />}
        {installation && installation.status !== "COMPLETE" && <div className="dn-item">
          <h3>Complete the installation</h3>
          <p className="dn-sub">{installation.activeAreaCount} active {installation.activeAreaCount === 1 ? "room" : "rooms"} recorded. Real rooms must be added in Dinodia OS first; no sample data is created.</p>
          {!installation.canComplete && <Notice tone="warning" live="off">{installation.blockReason === "NO_ACTIVE_AREAS" ? "Add the Home's real rooms in Dinodia OS, then refresh hub status." : installation.blockReason === "REMOTE_VERIFICATION_REQUIRED" ? "Wait for the secure address check to finish, then refresh." : installation.blockReason === "ALREADY_COMPLETE" ? "This installation is already complete." : "This work item or the paired hub is not ready to complete yet."}</Notice>}
          <div style={{ marginTop: 10 }}><Button variant="primary" disabled={!installation.canComplete} loading={busy === "complete"} loadingLabel="Completing…" onClick={askComplete}>Complete installation</Button></div>
        </div>}
      </div>
    </details>}
    <ConfirmDialog request={confirm} busy={Boolean(busy && (busy === "rotate" || busy === "complete"))} onCancel={() => setConfirm(null)} onConfirm={() => { const run = confirm?.run; setConfirm(null); void run?.(); }} />
  </article>;
}
