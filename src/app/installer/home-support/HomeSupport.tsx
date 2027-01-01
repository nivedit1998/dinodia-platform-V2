"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import Image from "next/image";
import QRCode from "qrcode";
import { useStaff } from "../../_staff/StaffProvider";
import type { CallResult } from "../../_staff/StaffProvider";
import { useQueryState } from "../../_staff/useQueryState";
import { Badge, Button, Card, ConfirmDialog, EmptyState, Notice, PageHeader, SelectField, Skeleton, TextAreaField, TextField } from "../../_staff/ui";
import type { ConfirmRequest } from "../../_staff/ui";
import type { HomePanelView } from "../../../lib/homePanelReport";
import { HomePanels } from "../../_staff/HomePanels";
import { isPrivileged, titleCase } from "../../_staff/portalCore";
import type { Tone } from "../../_staff/portalCore";

type AccessRequest = { id: string; status: string; requestedScope: string; createdAt: string };
type Ticket = { id: string; publicReference: string; category: string; status: string; homeId: string; description: string; accessRequests: AccessRequest[]; homePanels: HomePanelView | null };
type Preview = {
  homeId: string; managementRevision: number; eligible: boolean; actionAvailable: boolean; blockers: string[];
  home: null | { lifecycle: string; installationStatus: string; retainedAddress: string | null; activeAreaCount: number; permanentDevicesPreserved: number; privateDevicesRemoved: number; floorplanRegeneratedForSuccessor: boolean; inProgressInstallationWorkPreserved: number };
  currentOwner: null | { membershipId: string; displayName: string; email: string };
  removedManagers: { membershipId: string; displayName: string; email: string }[];
  notificationRecipients: { membershipId: string; role: string; displayName: string; verifiedEmail: string }[];
  activeTenantSuccessorRejected: boolean; currentOwnerSuccessorRejected: boolean;
  cleanupEffects: { membershipId: string; role: string; finalRelationshipWouldBeRemoved: boolean }[];
  preserved: { activeTenantMemberships: number; canonicalAreas: number; permanentDevices: number; floorplanAndPresentation: boolean; hubAndTunnel: boolean; inProgressInstallationWork: number };
  activeCase: null | { caseId: string; status: string; revision: number; transferReference: string | null };
};
type Claim = { caseId: string; revision: number; transferReference: string };
type Msg = { tone: Tone; text: string };

const REQUEST_TONES: Record<string, Tone> = { REQUESTED: "info", APPROVED: "success", ISSUED: "warning", REDEEMED: "success", DENIED: "danger", EXPIRED: "neutral", REVOKED: "neutral", ENDED: "neutral" };
const REQUEST_TEXT: Record<string, string> = { REQUESTED: "Waiting for the customer to approve", APPROVED: "Approved. You can issue a one-use code", ISSUED: "Code issued", REDEEMED: "Code used", DENIED: "The customer declined", EXPIRED: "Expired", REVOKED: "Access ended early", ENDED: "Access ended" };
const SCOPES: Record<string, string> = { PROPERTY_SCOPE: "Property diagnostics (homeowner or manager approves)", TENANT_SCOPE: "Tenant devices and rooms (tenant approves)" };

export default function HomeSupport() {
  const { call, announce, role } = useStaff();
  const [homeFilter, setHomeFilter] = useQueryState("homeId", "");
  const [ticketFocus] = useQueryState("ticketId", "");
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [fetchedAt, setFetchedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<Msg | null>(null);
  const [issuedCode, setIssuedCode] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [scopeByTicket, setScopeByTicket] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState<(ConfirmRequest & { run: () => Promise<void> }) | null>(null);

  const loadTickets = useCallback(async () => {
    const result: CallResult<{ tickets?: Ticket[] }> = await call("/api/company/support/tickets", undefined, { fallback: "Support tickets could not be loaded." });
    setLoading(false);
    if (!result.ok) { setLoadError(result.message); return; }
    setLoadError(""); setFetchedAt(Date.now()); setTickets(result.body.tickets ?? []);
  }, [call]);

  // Initial data load: state is set after the awaited request, not synchronously.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadTickets(); }, [loadTickets]);

  // Sensitive values never stay behind in a hidden tab.
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState !== "visible") { setIssuedCode(""); setNotice(null); } };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => { if (ticketFocus && !loading) document.getElementById(`ticket-${ticketFocus}`)?.scrollIntoView({ block: "start" }); }, [ticketFocus, loading]);

  async function requestAccess(ticket: Ticket) {
    if (busy) return;
    const requestedScope = scopeByTicket[ticket.id] || "PROPERTY_SCOPE";
    setBusy(`request:${ticket.id}`); setNotice(null);
    const result = await call<{ accessRequest?: { id?: string } }>(`/api/v2/support/tickets/${encodeURIComponent(ticket.id)}/access-requests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestedScope }) }, { fallback: "The access request failed." });
    setBusy(null);
    if (!result.ok) { setNotice({ tone: "danger", text: result.message }); return; }
    const text = `${ticket.publicReference}: access requested. It stays pending until the customer approves; no access is granted yet.`;
    setNotice({ tone: "success", text }); announce(text);
    await loadTickets();
  }

  async function issueCode(ticket: Ticket, requestId: string) {
    if (busy) return;
    setBusy(`issue:${requestId}`); setNotice(null); setIssuedCode("");
    // The window must open from the click itself or the browser blocks it.
    const supportWindow = window.open("about:blank", "dinodia-os-support", "popup,width=720,height=760");
    const result = await call<{ oneUseCode?: string; supportUrl?: string }>(`/api/v2/support/tickets/${encodeURIComponent(ticket.id)}/access-requests/${encodeURIComponent(requestId)}/issue`, { method: "POST" }, { fallback: "The support code could not be issued." });
    const code = result.body.oneUseCode;
    if (!result.ok || typeof code !== "string" || !/^DNO-S-[A-Za-z0-9_-]{20,}$/.test(code)) {
      supportWindow?.close(); setBusy(null);
      setNotice({ tone: result.reauthDeclined ? "info" : "danger", text: result.ok ? "The support code could not be issued safely. Nothing was shared." : result.message });
      return;
    }
    setIssuedCode(code);
    setTickets((current) => current.map((item) => item.id !== ticket.id ? item : { ...item, accessRequests: item.accessRequests.map((entry) => entry.id === requestId ? { ...entry, status: "ISSUED" } : entry) }));
    if (supportWindow && result.body.supportUrl) {
      const supportUrl = String(result.body.supportUrl);
      const deliver = () => { try { supportWindow.postMessage({ type: "dinodia-support-proof", ticketId: ticket.id }, new URL(supportUrl).origin); } catch { /* the popup may not be ready yet */ } };
      supportWindow.location.href = supportUrl;
      supportWindow.addEventListener("load", deliver, { once: true });
      const retryTimer = window.setInterval(() => { if (supportWindow.closed) { window.clearInterval(retryTimer); return; } deliver(); }, 500);
      window.setTimeout(() => window.clearInterval(retryTimer), 15000);
      setNotice({ tone: "success", text: "The hub's support page opened and received your authority automatically. Type the one-use code shown below into it. The code is visible only here." });
    } else setNotice({ tone: "warning", text: "The code was issued but the hub support window did not open (pop-ups may be blocked). Allow pop-ups, then use the hub's support page and type the code below." });
    setBusy(null);
  }

  const shown = homeFilter ? tickets.filter((ticket) => ticket.homeId === homeFilter) : tickets;
  const privileged = isPrivileged(role);

  return <>
    <PageHeader title="Support access" description="Creating a ticket never grants access. Request the smallest scope, wait for the customer to approve, then issue a one-use code for that visit." />
    {notice && <div style={{ marginBottom: 14 }}><Notice tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</Notice></div>}
    {issuedCode && <div className="dn-sensitive" style={{ marginBottom: 16 }} role="region" aria-label="One-time support code">
      <h2 style={{ margin: 0, fontSize: 17 }}>One-use support code. Shown once.</h2>
      <p className="dn-sub" style={{ color: "var(--text)" }}>Enter it only in the Dinodia OS support page that was opened for this approved request. Never send it by email, chat or in a link.</p>
      <code className="dn-code" style={{ marginTop: 10 }}>{issuedCode}</code>
      <div style={{ marginTop: 10 }}><Button small onClick={() => setIssuedCode("")}>Hide code</Button></div>
    </div>}
    {loadError && <div style={{ marginBottom: 14 }}><Notice tone="danger" title="Could not load tickets">{loadError} <Button small onClick={() => { setLoading(true); void loadTickets(); }}>Try again</Button></Notice></div>}
    <h2 style={{ fontSize: 18, margin: "0 0 10px" }}>Your open tickets</h2>
    {homeFilter && <div style={{ marginBottom: 12 }}><Notice tone="info" live="off">Showing tickets for the Home you came from. <Button small onClick={() => setHomeFilter("")}>Show all my tickets</Button></Notice></div>}
    {loading ? <Skeleton lines={2} /> : shown.length === 0 && !loadError ? <EmptyState title={homeFilter ? "No open tickets for this Home" : "No open tickets are assigned to you"} action={homeFilter ? <Button onClick={() => setHomeFilter("")}>Show all</Button> : undefined}>When a support ticket is assigned to you, it appears here with its access requests.</EmptyState>
      : <ul className="dn-list">{shown.map((ticket) => <li key={ticket.id} id={`ticket-${ticket.id}`}><Card label={`Ticket ${ticket.publicReference}`} attention={ticket.accessRequests.some((entry) => entry.status === "APPROVED")}>
        <div className="dn-row-between"><div><p className="dn-ref" style={{ margin: 0 }}>{ticket.publicReference}</p><h2 style={{ marginTop: 4 }}>{titleCase(ticket.category)}</h2></div><Badge tone="info">{titleCase(ticket.status)}</Badge></div>
        <p className="dn-sub">{ticket.description}</p>
        {ticket.homePanels && <div className="dn-item" style={{ marginTop: 12 }}><h3 style={{ margin: "0 0 6px", fontSize: 14 }}>Home Panels</h3><HomePanels view={ticket.homePanels} now={fetchedAt} /></div>}
        {ticket.accessRequests.length > 0 && <ul className="dn-list" style={{ marginTop: 12 }} aria-label="Access requests">{ticket.accessRequests.map((entry) => <li key={entry.id} className="dn-item"><div className="dn-row-between"><span>{SCOPES[entry.requestedScope]?.split(" (")[0] ?? titleCase(entry.requestedScope)} <Badge tone={REQUEST_TONES[entry.status] ?? "neutral"}>{REQUEST_TEXT[entry.status] ?? titleCase(entry.status)}</Badge></span>
          {entry.status === "APPROVED" && <Button small variant="primary" loading={busy === `issue:${entry.id}`} loadingLabel="Issuing…" disabled={busy !== null && busy !== `issue:${entry.id}`} onClick={() => setConfirm({ title: "Issue a one-use code?", confirmLabel: "Issue code", body: <>This opens the hub&apos;s support page and shows a code that works once. Only do this while you are ready to use it for {ticket.publicReference}.</>, run: () => issueCode(ticket, entry.id) })}>Issue one-use code</Button>}
        </div></li>)}</ul>}
        <div className="dn-row" style={{ marginTop: 14, alignItems: "flex-end" }}>
          <div style={{ minWidth: 260, flex: "1 1 260px" }}><SelectField label="Request access to" value={scopeByTicket[ticket.id] || "PROPERTY_SCOPE"} onChange={(event) => setScopeByTicket((current) => ({ ...current, [ticket.id]: event.target.value }))}>{Object.entries(SCOPES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</SelectField></div>
          <Button loading={busy === `request:${ticket.id}`} loadingLabel="Requesting…" disabled={busy !== null && busy !== `request:${ticket.id}`} onClick={() => void requestAccess(ticket)}>Request access</Button>
        </div>
      </Card></li>)}</ul>}
    {privileged && <ExceptionalTransfer initialHomeId={homeFilter} />}
    <ConfirmDialog request={confirm} onCancel={() => setConfirm(null)} onConfirm={() => { const run = confirm?.run; setConfirm(null); void run?.(); }} />
  </>;
}

function ExceptionalTransfer({ initialHomeId }: { initialHomeId: string }) {
  const { call, announce } = useStaff();
  const [homeId, setHomeId] = useState(initialHomeId);
  const [proposedEmail, setProposedEmail] = useState("");
  const [reason, setReason] = useState("");
  const [verificationMethod, setVerificationMethod] = useState("");
  const [verificationReference, setVerificationReference] = useState("");
  const [staffAttestation, setStaffAttestation] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [claim, setClaim] = useState<Claim | null>(null);
  const [claimQr, setClaimQr] = useState("");
  const [busy, setBusy] = useState<"preview" | "submit" | "cancel" | null>(null);
  const [message, setMessage] = useState<Msg | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const submitKeys = useRef(new Map<string, string>());
  const cancelKeys = useRef(new Map<string, string>());

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") return;
      setPreview(null); setClaim(null); setClaimQr(""); setMessage(null); setProposedEmail(""); setReason(""); setVerificationMethod(""); setVerificationReference(""); setStaffAttestation("");
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  function clearResult() { setPreview(null); setClaim(null); setClaimQr(""); setMessage(null); }

  async function showQr(reference: string) { setClaimQr(await QRCode.toDataURL(reference, { errorCorrectionLevel: "H", margin: 2, width: 280 })); }

  async function loadPreview(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy("preview"); clearResult();
    const result = await call<Preview>(`/api/installer/home-support/homes/${encodeURIComponent(homeId.trim())}/ownership-transfer/exceptional/preview`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ proposedIncomingEmail: proposedEmail.trim() }),
    }, { fallback: "The read-only preview failed." });
    setBusy(null);
    if (!result.ok) { setMessage({ tone: result.reauthDeclined ? "info" : "danger", text: result.message }); return; }
    setPreview(result.body);
    if (result.body.activeCase?.transferReference) {
      const existing = { caseId: result.body.activeCase.caseId, revision: result.body.activeCase.revision, transferReference: result.body.activeCase.transferReference };
      setClaim(existing); await showQr(existing.transferReference);
      setMessage({ tone: "info", text: "A matching transfer claim is still available. This QR is the same claim, not a second transfer." });
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !preview?.eligible || !preview.actionAvailable) return;
    setBusy("submit"); setMessage(null); setClaim(null); setClaimQr("");
    const payload = { proposedIncomingEmail: proposedEmail.trim(), expectedManagementRevision: preview.managementRevision, reason: reason.trim(), verificationMethod: verificationMethod.trim(), verificationReference: verificationReference.trim(), staffAttestation: staffAttestation.trim() };
    const signature = JSON.stringify({ homeId: homeId.trim(), ...payload });
    let key = submitKeys.current.get(signature);
    if (!key) { key = `exceptional-transfer-${crypto.randomUUID()}`; submitKeys.current.set(signature, key); }
    const result = await call<{ transferReference?: string; caseId?: string; revision?: number }>(`/api/installer/home-support/homes/${encodeURIComponent(homeId.trim())}/ownership-transfer/exceptional`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(payload),
    }, { fallback: "Submission failed." });
    setBusy(null);
    if (!result.ok) { setMessage({ tone: result.kind === "network" ? "warning" : "danger", text: result.kind === "network" ? "We could not confirm whether the case was created. Press the button again without changing anything; it will reuse the same request instead of creating a second one." : result.message }); return; }
    const { transferReference, caseId, revision } = result.body;
    if (typeof transferReference !== "string" || typeof caseId !== "string" || typeof revision !== "number") { setMessage({ tone: "warning", text: "The case may have been created but the reply was incomplete. Load the preview again to see its state." }); return; }
    const created = { caseId, revision, transferReference };
    setClaim(created); await showQr(transferReference);
    setMessage({ tone: "success", text: "The case and a single-use transfer claim were created. Ownership has not changed. Give the QR only to the verified recipient, who must finish the normal claim journey." });
    announce("Transfer claim created");
  }

  function askCancel() {
    const active = preview?.activeCase;
    if (!active) return;
    setConfirm({ title: "Cancel this transfer?", confirmLabel: "Cancel transfer", destructive: true, body: <>The outstanding transfer claim stops working immediately. Ownership is unchanged.</> });
  }

  async function cancelCase() {
    const active = preview?.activeCase;
    if (!active || !preview || busy) return;
    setBusy("cancel"); setMessage(null);
    const keyFor = `${active.caseId}:${active.revision}`;
    let key = cancelKeys.current.get(keyFor);
    if (!key) { key = `exceptional-cancel-${crypto.randomUUID()}`; cancelKeys.current.set(keyFor, key); }
    const result = await call(`/api/installer/home-support/homes/${encodeURIComponent(homeId.trim())}/ownership-transfer/exceptional/${encodeURIComponent(active.caseId)}/cancel`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify({ expectedRevision: active.revision }),
    }, { fallback: "Cancellation failed." });
    setBusy(null);
    if (!result.ok) { setMessage({ tone: "danger", text: result.kind === "conflict" ? "The case changed. Load the preview again before cancelling." : result.message }); return; }
    setClaim(null); setClaimQr("");
    setPreview({ ...preview, activeCase: { ...active, status: "CANCELLED", revision: active.revision + 1, transferReference: null } });
    setMessage({ tone: "success", text: "The case was cancelled and its transfer claim no longer works." });
  }

  return <div style={{ marginTop: 28 }}><Card label="Exceptional ownership transfer">
    <p className="dn-eyebrow" style={{ margin: 0 }}>Executives and operations managers · needs a recent sign-in</p>
    <h2 style={{ marginTop: 6, fontSize: 20 }}>Exceptional ownership transfer</h2>
    <p className="dn-sub">Only when the current owner cannot complete the normal transfer. Verify the property and the new owner through the approved offline process first. This creates a normal single-use claim; it does not change ownership directly or grant any support or hub access.</p>
    <form onSubmit={loadPreview} className="dn-stack" style={{ marginTop: 16 }}>
      <TextField label="Home ID" required autoComplete="off" value={homeId} onChange={(event) => { setHomeId(event.target.value); clearResult(); }} hint="Open this page from a work item to fill it in automatically." />
      <TextField label="New owner's verified email" type="email" required maxLength={320} autoComplete="off" value={proposedEmail} onChange={(event) => { setProposedEmail(event.target.value); clearResult(); }} />
      <div><Button type="submit" loading={busy === "preview"} loadingLabel="Checking…" disabled={!homeId.trim() || !proposedEmail.trim()}>Show what would change</Button></div>
    </form>
    {preview && <div className="dn-item" style={{ marginTop: 16 }} aria-live="polite">
      <h3>What would change (read only)</h3>
      <ul style={{ margin: "10px 0 0", paddingLeft: 18, fontSize: 14, lineHeight: 1.6 }}>
        <li>Home: {preview.home?.retainedAddress || "address unavailable"}</li>
        <li>Current owner: {preview.currentOwner ? `${preview.currentOwner.displayName} · ${preview.currentOwner.email}` : "unavailable"}</li>
        <li>Kept: {preview.preserved.canonicalAreas} rooms, {preview.preserved.permanentDevices} permanent devices, {preview.preserved.activeTenantMemberships} active tenants, {preview.preserved.inProgressInstallationWork} installation jobs in progress</li>
        <li>Removed when it completes: {preview.home?.privateDevicesRemoved ?? 0} private tenant devices; {preview.removedManagers.length ? `managers ${preview.removedManagers.map((manager) => manager.displayName).join(", ")}` : "no managers"}</li>
        {preview.cleanupEffects.map((effect) => <li key={effect.membershipId}>{titleCase(effect.role)}: {effect.finalRelationshipWouldBeRemoved ? "this is their last Home, so their account and sessions are cleaned up" : "they keep another valid Home"}</li>)}
        <li>{preview.activeTenantSuccessorRejected ? "Blocked: the proposed owner is an active tenant. Remove them as a tenant first." : "The proposed owner is not an active tenant here."}</li>
        {preview.currentOwnerSuccessorRejected && <li>The current owner cannot be their own successor.</li>}
      </ul>
      <p style={{ margin: "12px 0 0", fontWeight: 600, fontSize: 14 }}>{preview.eligible ? "Eligible for the normal claim journey." : `Not eligible: ${preview.blockers.length ? preview.blockers.map((blocker) => blocker.toLowerCase().replace(/_/g, " ")).join(", ") : "reload and review"}`}</p>
      {!preview.actionAvailable && <div style={{ marginTop: 10 }}><Notice tone="warning" live="off">Creating a transfer is not enabled yet. It stays off until the lifecycle safety rehearsal has been completed and released. You can still review the effects above.</Notice></div>}
      {preview.activeCase?.status && <p className="dn-sub">Existing case: {titleCase(preview.activeCase.status)} (revision {preview.activeCase.revision}).</p>}
    </div>}
    {preview?.eligible && preview.actionAvailable && !preview.activeCase && <form onSubmit={submit} className="dn-stack" style={{ marginTop: 16 }}>
      <h3>Verification and attestation</h3>
      <TextAreaField label="Business reason" required maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
      <TextField label="How you verified identity and property (offline)" required maxLength={80} value={verificationMethod} onChange={(event) => setVerificationMethod(event.target.value)} />
      <TextField label="Evidence reference" required maxLength={200} value={verificationReference} onChange={(event) => setVerificationReference(event.target.value)} hint="A reference only. No credentials or unnecessary sensitive documents." />
      <TextAreaField label="Your attestation" required maxLength={1000} value={staffAttestation} onChange={(event) => setStaffAttestation(event.target.value)} />
      <p className="dn-hint">The current owner stays owner until the recipient completes the normal verified claim. Active tenants stay; the former owner and managers are removed only when it succeeds.</p>
      <div><Button type="submit" variant="primary" loading={busy === "submit"} loadingLabel="Creating…" disabled={!reason.trim() || !verificationMethod.trim() || !verificationReference.trim() || !staffAttestation.trim()}>Create case and claim</Button></div>
    </form>}
    {message && <div style={{ marginTop: 14 }}><Notice tone={message.tone} onDismiss={() => setMessage(null)}>{message.text}</Notice></div>}
    {claimQr && claim && <div className="dn-sensitive" style={{ marginTop: 16 }} role="region" aria-label="Transfer claim QR"><div className="dn-row" style={{ alignItems: "flex-start", gap: 20 }}>
      <Image className="dn-qr" src={claimQr} width={280} height={280} unoptimized alt="Ownership transfer claim QR" />
      <div style={{ maxWidth: 420 }}><h3>Transfer claim ready</h3><p className="dn-sub" style={{ color: "var(--text)" }}>Case {claim.caseId}, revision {claim.revision}. Show this only to the verified recipient. They sign in, verify their account and finish the normal claim. Do not email it or put it in a ticket.</p></div>
    </div></div>}
    {preview?.activeCase && ["DRAFT", "SUBMITTED", "UNDER_REVIEW"].includes(preview.activeCase.status) && <div style={{ marginTop: 14 }}><Button variant="danger" loading={busy === "cancel"} loadingLabel="Cancelling…" onClick={askCancel}>Cancel this transfer</Button></div>}
    <ConfirmDialog request={confirm} busy={busy === "cancel"} onCancel={() => setConfirm(null)} onConfirm={() => { setConfirm(null); void cancelCase(); }} />
  </Card></div>;
}
