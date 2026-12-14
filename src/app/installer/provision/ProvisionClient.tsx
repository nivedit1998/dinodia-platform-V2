"use client";

import { customerQrLink } from "@/lib/customerQrLinks";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import Image from "next/image";
import QRCode from "qrcode";
import { useStaff } from "../../_staff/StaffProvider";
import { useQueryState } from "../../_staff/useQueryState";
import { Button, Card, EmptyState, KeyValues, LinkButton, Notice, PageHeader, SelectField, Skeleton, StateBadge, TextField } from "../../_staff/ui";
import { kindLabel } from "../../_staff/portalCore";

type Workflow = { id: string; publicReference: string; kind: string; state: string; certifiedSerialNumber: string | null; reason: string | null };
type Outcome = { tone: "success" | "warning" | "danger"; title: string; text: string };

function Provision() {
  const { call, announce } = useStaff();
  const [workflowId, setWorkflowId] = useQueryState("workflowId", "");
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [claimQr, setClaimQr] = useState("");
  const idempotencyKey = useRef(crypto.randomUUID());

  const loadWorkflows = useCallback(async () => {
    const result = await call<{ workflows?: Workflow[] }>("/api/installer/workflows", undefined, { fallback: "Your assigned installations could not be loaded." });
    setLoading(false);
    if (!result.ok) { setLoadError(result.message); return; }
    setLoadError("");
    setWorkflows(result.body.workflows ?? []);
  }, [call]);

  // Initial data load: state is set after the awaited request, not synchronously.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadWorkflows(); }, [loadWorkflows]);
  useEffect(() => { if (!loading && workflowId && !workflows.some((item) => item.id === workflowId)) setWorkflowId(""); }, [loading, workflows, workflowId, setWorkflowId]);

  useEffect(() => {
    const clearWhenHidden = () => {
      if (document.visibilityState === "visible") return;
      setPairingCode("");
      setClaimQr((current) => {
        if (current) setOutcome({ tone: "warning", title: "The Home QR was cleared", text: "The page left the foreground, so the one-time Home QR was removed. If it was not scanned, use Claim QR recovery. Do not repeat pairing." });
        return "";
      });
    };
    document.addEventListener("visibilitychange", clearWhenHidden);
    return () => document.removeEventListener("visibilitychange", clearWhenHidden);
  }, []);

  const selected = workflows.find((item) => item.id === workflowId) ?? null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !selected) return;
    setBusy(true); setError(""); setOutcome(null);
    const result = await call<{ homeClaimPresentation?: string; serialNumber?: string; state?: string }>("/api/installer/hubs/provision", {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey.current }, body: JSON.stringify({ workflowId, pairingCode }),
    }, { fallback: "Provisioning could not be approved." });
    if (!result.ok) {
      setBusy(false);
      setError(result.kind === "network" ? "We could not confirm whether provisioning was approved. Press Approve again; it is safe to repeat and will not provision twice. If it keeps failing, check Assigned work." : result.message);
      return;
    }
    const body = result.body;
    setPairingCode("");
    if (typeof body.homeClaimPresentation === "string") {
      const dataUrl = await QRCode.toDataURL(customerQrLink(body.homeClaimPresentation), { errorCorrectionLevel: "H", margin: 2, width: 280 });
      if (document.visibilityState !== "visible") {
        setOutcome({ tone: "warning", title: "Approved, but the Home QR was not shown", text: "The page left the foreground before the QR could be displayed. Use Claim QR recovery to issue a new label; do not repeat pairing." });
      } else {
        setClaimQr(dataUrl);
        setOutcome({ tone: "success", title: `Provisioning approved for hub ${body.serialNumber ?? ""}`, text: "Show the one-time Home QR below to the homeowner now, in their signed-in Dinodia app. This is the customer's QR, not the installer pairing QR." });
        announce("Provisioning approved. Home QR is displayed.");
      }
    } else {
      setClaimQr("");
      setOutcome({ tone: "warning", title: `Already approved for hub ${body.serialNumber ?? ""}`, text: "This was a repeat of an approved request, so the one-time Home QR is not available again. Use Claim QR recovery to issue a new one; do not repeat pairing." });
    }
    setBusy(false);
  }

  return <>
    <PageHeader back={{ href: "/installer", label: "Assigned work" }} title="Approve hub provisioning" description="Pick the installation, enter the pairing code from the hub's setup screen, then approve. The portal never receives a reusable hub credential." />
    {loadError && <div style={{ marginBottom: 14 }}><Notice tone="danger" title="Could not load installations">{loadError} <Button small onClick={() => { setLoading(true); void loadWorkflows(); }}>Try again</Button></Notice></div>}
    {loading ? <Skeleton lines={2} /> : workflows.length === 0 && !loadError ? <EmptyState title="No installation to provision" action={<LinkButton href="/installer">Back to Assigned work</LinkButton>}>Provisioning needs an installation assigned to you. Ask an operations manager to assign it from the hub&apos;s pairing code.</EmptyState> : <div className="dn-grid-2">
      <Card label="Approve provisioning">
        <form onSubmit={submit} className="dn-stack">
          <h2>1. Choose the installation</h2>
          <SelectField label="Assigned installation" required value={workflowId} onChange={(event) => { setWorkflowId(event.target.value); idempotencyKey.current = crypto.randomUUID(); setClaimQr(""); setOutcome(null); setError(""); }}>
            <option value="">Select an installation</option>
            {workflows.map((item) => <option key={item.id} value={item.id}>{item.publicReference} · {kindLabel(item.kind)}{item.certifiedSerialNumber ? ` · ${item.certifiedSerialNumber}` : ""}</option>)}
          </SelectField>
          <h2>2. Enter the pairing code</h2>
          <TextField label="Pairing code or QR text" required autoComplete="one-time-code" value={pairingCode} onChange={(event) => setPairingCode(event.target.value)} hint="From the locked hub setup page. Cleared automatically if you switch tabs." disabled={!selected} />
          {error && <Notice tone="danger">{error}</Notice>}
          <div><Button type="submit" variant="primary" loading={busy} loadingLabel="Approving…" disabled={!selected || !pairingCode.trim()}>3. Approve provisioning</Button></div>
        </form>
      </Card>
      <Card label="Selected installation">
        <h2>Installation details</h2>
        {selected ? <div className="dn-stack" style={{ marginTop: 12 }}>
          <div className="dn-row"><StateBadge state={selected.state} /></div>
          <KeyValues items={[{ label: "Reference", value: selected.publicReference }, { label: "Type", value: kindLabel(selected.kind) }, { label: "Hub serial", value: selected.certifiedSerialNumber ?? "Shown after pairing" }, { label: "Reason", value: selected.reason ?? "None recorded" }]} />
        </div> : <p className="dn-sub">Choose an installation to see which hub and Home this approval applies to.</p>}
      </Card>
    </div>}
    {outcome && <div style={{ marginTop: 16 }}><Notice tone={outcome.tone} title={outcome.title}>{outcome.text}</Notice></div>}
    {claimQr && <div style={{ marginTop: 16 }}><div className="dn-sensitive" role="region" aria-label="One-time customer Home claim QR">
      <div className="dn-row" style={{ alignItems: "flex-start", gap: 20 }}>
        <Image className="dn-qr" src={claimQr} alt="One-time customer Home claim QR" width={280} height={280} unoptimized />
        <div style={{ maxWidth: 420 }}>
          <h2 style={{ margin: 0 }}>Customer Home claim QR</h2>
          <p className="dn-sub" style={{ color: "var(--text)" }}>Have the homeowner scan this in the signed-in Dinodia app and finish the guided claim. It is shown once, held only in this page, and cleared if the page is hidden or you pick another installation.</p>
          <div style={{ marginTop: 12 }}><Button onClick={() => { setClaimQr(""); setOutcome({ tone: "success", title: "Done", text: "The Home QR was cleared from this page. Finish the installation from Assigned work once the homeowner has claimed the Home." }); }}>Hide the QR</Button></div>
        </div>
      </div>
    </div></div>}
  </>;
}

export default function ProvisionPage() {
  return <Suspense fallback={<Skeleton />}><Provision /></Suspense>;
}
