"use client";

import { customerQrLink } from "@/lib/customerQrLinks";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import Image from "next/image";
import QRCode from "qrcode";
import { useStaff } from "../../_staff/StaffProvider";
import { Button, Card, Checkbox, KeyValues, Notice, PageHeader, TextField } from "../../_staff/ui";

type Preview = { eligible: boolean; reasonCode: string | null; hubInstallationId: string | null; claimGeneration: number | null; resolverGeneration: number | null };

const REASONS: Record<string, string> = {
  home_already_claimed: "The Home already has an owner, so its initial QR cannot be replaced.",
  claim_in_progress: "Someone is in the middle of claiming this Home right now. Wait for them to finish or for the attempt to expire, then check again.",
  initial_owner_claim_unavailable: "There is no unclaimed initial-owner QR to replace for this hub.",
  multiple_current_claims: "More than one current claim exists for this hub. Ask engineering to review it; do not retry.",
  resolver_generation_mismatch: "The Home's QR changed since the claim was issued. Check again in a moment.",
  claim_unavailable: "A replacement is not available for this hub right now.",
};

export default function ClaimRecoveryPage() {
  const { call, announce } = useStaff();
  const [serialNumber, setSerialNumber] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<"check" | "replace" | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "danger" | "warning" | "info"; text: string } | null>(null);
  const [claimQr, setClaimQr] = useState("");

  useEffect(() => {
    const clearOnHide = () => {
      if (document.visibilityState !== "visible") { setClaimQr(""); setPreview(null); setConfirmed(false); setMessage(null); setSerialNumber(""); }
    };
    document.addEventListener("visibilitychange", clearOnHide);
    return () => document.removeEventListener("visibilitychange", clearOnHide);
  }, []);

  async function check(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy("check"); setMessage(null); setClaimQr(""); setPreview(null); setConfirmed(false);
    const query = new URLSearchParams({ serialNumber: serialNumber.trim() });
    const result = await call<Record<string, unknown>>(`/api/installer/hubs/claim-recovery?${query}`, undefined, { fallback: "Eligibility could not be checked." });
    setBusy(null);
    if (!result.ok) { setMessage({ tone: "danger", text: result.message }); return; }
    const body = result.body;
    setPreview({
      eligible: body.eligible === true, reasonCode: typeof body.reasonCode === "string" ? body.reasonCode : null,
      hubInstallationId: typeof body.hubInstallationId === "string" ? body.hubInstallationId : null,
      claimGeneration: Number.isSafeInteger(body.claimGeneration) ? body.claimGeneration as number : null,
      resolverGeneration: Number.isSafeInteger(body.resolverGeneration) ? body.resolverGeneration as number : null,
    });
    setMessage({ tone: "info", text: body.eligible === true ? "A replacement owner QR can be issued for this hub. Nothing has changed yet." : "This hub is not eligible for a replacement owner QR. Nothing has changed." });
  }

  async function replace(event: FormEvent) {
    event.preventDefault();
    if (busy || !preview?.eligible || !preview.hubInstallationId || preview.resolverGeneration === null || !confirmed) return;
    setBusy("replace"); setMessage(null); setClaimQr("");
    const result = await call<{ reference?: string; generation?: number }>(`/api/installer/hubs/${encodeURIComponent(preview.hubInstallationId)}/claim-resolver/replace`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "Owner QR recovery after installer pairing QR was scanned in customer app", expectedResolverGeneration: preview.resolverGeneration, confirmed: true }),
    }, { fallback: "The replacement was not accepted." });
    if (!result.ok) {
      setBusy(null);
      setMessage(result.kind === "network" || result.kind === "server"
        ? { tone: "warning", text: "The replacement may have been applied even though no confirmation arrived. Do not retry. Check eligibility again first; if the old label no longer works, reprint." }
        : result.kind === "conflict" ? { tone: "warning", text: "The Home's QR changed while you were working. Check eligibility again before doing anything else." } : { tone: "danger", text: result.message });
      return;
    }
    const reference = result.body.reference;
    if (typeof reference !== "string" || !/^DNO-HOME-[A-Za-z0-9_-]{32,}$/.test(reference)) {
      setBusy(null); setMessage({ tone: "warning", text: "The replacement was issued but the server reply was not a valid QR. Check eligibility again before any further action." }); return;
    }
    const dataUrl = await QRCode.toDataURL(customerQrLink(reference), { errorCorrectionLevel: "H", margin: 2, width: 300 });
    setBusy(null); setPreview(null); setConfirmed(false);
    if (document.visibilityState !== "visible") { setMessage({ tone: "warning", text: "The replacement was issued, but the page was in the background so its QR was cleared. Check eligibility again before any further action." }); return; }
    setClaimQr(dataUrl);
    setMessage({ tone: "success", text: `Replacement QR issued (generation ${result.body.generation ?? "?"}). It is shown only here and is not saved. Scan it in the signed-in Dinodia app on the Home's network, finish the guided claim, then replace the printed label.` });
    announce("Replacement QR issued");
  }

  return <>
    <PageHeader back={{ href: "/installer", label: "Assigned work" }} title="Replace a lost Home QR" description="Use this only when the first-run owner QR was lost or never shown, and you can replace the printed Home label. The QR on the hub's own setup screen is for installers and must never be scanned in the customer app." />
    <div className="dn-stack">
      <Card label="Find the hub">
        <form onSubmit={check} className="dn-stack">
          <h2>1. Find the hub</h2>
          <TextField label="Hub serial number" required maxLength={120} autoComplete="off" value={serialNumber} onChange={(event) => { setSerialNumber(event.target.value); setPreview(null); setClaimQr(""); setConfirmed(false); setMessage(null); }} hint="Printed on the hub. This is a read-only check." />
          <div><Button type="submit" loading={busy === "check"} loadingLabel="Checking…" disabled={!serialNumber.trim()}>Check eligibility</Button></div>
        </form>
      </Card>
      {message && <Notice tone={message.tone}>{message.text}</Notice>}
      {preview && <Card label="Eligibility" attention={preview.eligible}>
        <h2>{preview.eligible ? "2. Replacement is possible" : "Replacement is not possible"}</h2>
        <div style={{ marginTop: 10 }}><KeyValues items={[{ label: "Claim generation", value: preview.claimGeneration ?? "Unavailable" }, { label: "Resolver generation", value: preview.resolverGeneration ?? "Unavailable" }, ...(preview.reasonCode ? [{ label: "Why", value: REASONS[preview.reasonCode] ?? preview.reasonCode.toLowerCase().replace(/_/g, " ") }] : [])]} /></div>
        {preview.eligible && <form onSubmit={replace} className="dn-stack" style={{ marginTop: 16 }}>
          <Notice tone="warning" title="Read before you continue">This replaces the Home&apos;s permanent QR. The old label and any outstanding claim code stop working, so you must reprint the label. It does not create a new Home, change ownership, re-pair the hub or touch devices or data. If the reply is lost, check eligibility again before doing anything else.</Notice>
          <Checkbox checked={confirmed} onChange={setConfirmed} label="I understand the existing label and claim code will stop working, I can replace the printed label, and I want one replacement QR for this Home." />
          <div><Button type="submit" variant="primary" loading={busy === "replace"} loadingLabel="Issuing…" disabled={!confirmed}>Issue replacement QR</Button></div>
        </form>}
      </Card>}
      {claimQr && <div className="dn-sensitive" role="region" aria-label="Replacement permanent Home QR">
        <div className="dn-row" style={{ alignItems: "flex-start", gap: 20 }}>
          <Image className="dn-qr" src={claimQr} alt="Replacement permanent Home QR" width={300} height={300} unoptimized />
          <div style={{ maxWidth: 420 }}>
            <h2 style={{ margin: 0 }}>Replacement Home QR</h2>
            <p className="dn-sub" style={{ color: "var(--text)" }}>Keep this page private. Scan it in the signed-in Dinodia app while the phone is on the Home&apos;s network, then replace the old label. It is held only in this page and cleared when the page is hidden. Do not copy or send it.</p>
            <div style={{ marginTop: 12 }}><Button onClick={() => setClaimQr("")}>Hide the QR</Button></div>
          </div>
        </div>
      </div>}
    </div>
  </>;
}
