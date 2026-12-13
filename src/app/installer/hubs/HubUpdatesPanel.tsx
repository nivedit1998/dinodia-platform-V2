"use client";

import { useCallback, useEffect, useState } from "react";
import { useStaff } from "../../_staff/StaffProvider";
import { Badge, Button, Checkbox, ConfirmDialog, EmptyState, KeyValues, Notice, Skeleton, TextAreaField } from "../../_staff/ui";
import type { ConfirmRequest } from "../../_staff/ui";
import type { Tone } from "../../_staff/portalCore";
import { formatDateTime, formatRelative } from "../../_staff/portalCore";

type Progress = "PAUSED" | "REVOKED" | "EXPIRED" | "OFFERED" | "DOWNLOADED" | "DEFERRED" | "INSTALLING" | "LOCALLY_HEALTHY" | "CLOUD_CONFIRMED" | "ROLLED_BACK" | "MANUAL_RECOVERY" | "FAILED" | "STALE_UNKNOWN" | "AWAITING_CONFIRMATION";
type Approval = { targetHubSerials: string[]; releaseId: string; releaseVersion: string; sequence: number; mode: string; installWindow: string; notBefore: string | null; offerValidUntil: string; manifestDigest: string };
type WaveHub = { offerId: string; hubInstallationId: string; hubSerial: string; offerState: string; progress: Progress; resultCode: string | null; updateStatusAt: string | null; lastSeenAt: string | null };
type Wave = { waveId: string; sequence: number; createdAt: string; expiresAt: string; state: "LIVE" | "PAUSED" | "STOPPED" | "COMPLETED" | "EXPIRED" | "AWAITING_CONFIRMATION" | "ENDED"; expansionBlock: "failed" | "not_confirmed" | null; canOverride: boolean; overriddenReason: string | null; approval: Approval; counts: Partial<Record<Progress, number>>; stopRecommended: boolean; canStop: boolean; hubs: WaveHub[] };
type Rollout = { releaseId: string; releaseVersion: string; waves: Wave[] };
type ListBody = { offersEnabled?: boolean; maxWaveHubs?: number; generatedAt?: string; rollouts?: Rollout[] };
type Target = { hubSerial: string; hubInstallationId: string | null; eligible: boolean; reason: string | null };
type Preview = { summary: Approval; waveId: string; targets: Target[]; canStart: boolean; blocker: string | null };

const PROGRESS_LABEL: Record<Progress, string> = {
  OFFERED: "Waiting for the Hub", DOWNLOADED: "Downloaded, waiting for window", DEFERRED: "Waiting for install window", INSTALLING: "Installing",
  LOCALLY_HEALTHY: "Installed, confirming", CLOUD_CONFIRMED: "Installed and confirmed", ROLLED_BACK: "Rolled back", MANUAL_RECOVERY: "Needs manual recovery",
  FAILED: "Failed", STALE_UNKNOWN: "No recent report", AWAITING_CONFIRMATION: "Awaiting final confirmation", PAUSED: "Paused", REVOKED: "Stopped", EXPIRED: "Offer expired",
};
function progressTone(progress: Progress): Tone {
  if (progress === "CLOUD_CONFIRMED") return "success";
  if (["ROLLED_BACK", "MANUAL_RECOVERY", "FAILED"].includes(progress)) return "danger";
  if (["STALE_UNKNOWN", "AWAITING_CONFIRMATION", "PAUSED", "EXPIRED", "REVOKED"].includes(progress)) return "warning";
  return "info";
}
const REASON_LABEL: Record<string, string> = {
  hub_not_enrolled: "No enrolled Hub has this serial", hub_not_current: "Hub is not the current active Hub of a Home", hub_trust_not_ready: "Hub has not reported signed-update trust as ready",
  hub_already_on_release: "Hub already runs this release", hub_has_live_offer: "Hub already has a live update offer", hub_sequence_not_newer: "Release sequence is not newer than this Hub's last offer",
  hub_activation_unresolved: "An earlier update may still be running on this Hub. It stays blocked until the Hub reports the result",
  hub_update_wave_blocked_by_failure: "This release failed, rolled back or went silent on an earlier Hub. Stopping or expiry does not clear this. Retry that Hub, or the CXO can record an expansion override on the earlier wave below.",
  hub_update_wave_previous_not_confirmed: "An earlier Hub has not confirmed this release. Wait for it, retry that Hub, or the CXO can record an expansion override on the earlier wave below.",
};
// The API answers with a stable error code; staff see what it means and what to do next.
const ERROR_LABEL: Record<string, string> = {
  hub_update_offer_envelope_invalid: "This is not a complete signed manifest. Paste the whole manifest.<wave>.json file from the release Mac.",
  hub_update_offer_payload_invalid: "The manifest contents are not in the expected format. Sign the release again on the release Mac.",
  hub_update_offer_signature_invalid: "The signature does not match this manifest. It may have been edited after signing or signed with another key. Sign it again on the release Mac.",
  hub_update_offer_hub_not_targeted: "The manifest does not list the Hubs for this wave. Sign it again with the right Hubs.",
  hub_update_offer_too_many_hubs: "The manifest lists more Hubs than one wave allows right now.",
  hub_update_offer_target_unsupported: "This release is not built for the Hub hardware or update channel.",
  hub_update_offer_artifact_host_not_allowed: "The download address is not on the approved release host.",
  hub_update_offer_artifact_url_invalid: "The download address does not match the release file.",
  hub_update_offer_expiry_invalid: "This signed manifest has expired or is valid for too long. Sign a new one on the release Mac.",
  hub_update_offers_disabled: "Signed updates are switched off for the Platform.",
  hub_update_wave_confirmation_mismatch: "The manifest changed after it was checked. Check it again before starting.",
  hub_update_wave_unavailable: "This wave no longer exists. Refresh the updates.",
  hub_update_offer_transition_invalid: "This wave has already changed. Refresh to see its current state.",
  hub_update_offer_transition_conflict: "Someone else changed this wave at the same moment. Refresh to see its current state.",
  hub_update_offer_already_active: "A Hub in this wave already has another live update offer.",
  hub_update_activation_unresolved: "An earlier update may still be running on this Hub. Wait until the Hub reports the result.",
  hub_update_override_wave_still_open: "Stop this wave before recording an expansion override.",
  hub_update_override_reason_required: "Give a reason of at least 10 characters.",
  hub_update_override_not_needed: "Nothing in this wave is blocking the release any more. Refresh the updates.",
  hub_update_origin_required: "This action must be made from the Company Portal page.",
  hub_update_body_invalid: "The request was incomplete. Refresh the page and try again.",
};
function otaMessage(message: string): string {
  if (ERROR_LABEL[message]) return ERROR_LABEL[message];
  if (REASON_LABEL[message]) return REASON_LABEL[message];
  const target = /^hub_update_wave_target_(.+)$/.exec(message);
  if (target && REASON_LABEL[target[1]]) return `This wave cannot start. ${REASON_LABEL[target[1]]}.`;
  return message;
}
/** "deferred_outside_window" -> "Deferred outside window". The exact code stays available as a tooltip for support. */
function humanCode(code: string): string {
  const text = code.toLowerCase().replace(/_/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}
function lowerFirst(text: string): string { return text.charAt(0).toLowerCase() + text.slice(1); }
function validFor(expiresAt: string, now: number): string {
  const ms = new Date(expiresAt).getTime() - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "expired";
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return hours > 0 ? `${hours} h ${minutes} min left` : `${Math.max(1, minutes)} min left`;
}
const WAVE_STATE: Record<Wave["state"], { label: string; tone: Tone }> = { LIVE: { label: "Live", tone: "info" }, PAUSED: { label: "Paused", tone: "warning" }, STOPPED: { label: "Stopped", tone: "warning" },
  COMPLETED: { label: "Completed", tone: "success" }, EXPIRED: { label: "Expired", tone: "warning" }, AWAITING_CONFIRMATION: { label: "Awaiting final confirmation", tone: "warning" }, ENDED: { label: "Ended", tone: "neutral" } };
const STATE_NOTE: Partial<Record<Wave["state"], string>> = {
  COMPLETED: "Every Hub installed this release and confirmed it. Nothing more is offered.",
  EXPIRED: "The signed offer ran out, so nothing more is offered. Sign a new wave to try again.",
  STOPPED: "Stopped by Dinodia. Nothing more is offered. Sign a new wave to try again.",
  AWAITING_CONFIRMATION: "A Hub was sent an install approval and has not reported the result. It may be installing, so no new update can start for it until it does.",
};

// What Pause and Stop cannot do. The limits are the Hub updater's: an approval must be acted on within
// 20 seconds; the signed expiry, install window and 10-minute bound apply up to the switch, not after it.
const CANNOT_INTERRUPT = "This does not call back an approval a Hub received in the last 20 seconds, or interrupt a Hub that has started installing: its app can be offline for several minutes. Before switching to the new version it gives up if the signed offer expires, the install window closes or preparation takes more than 10 minutes. After switching, its health checks and any rollback run to the end, even past the window.";

type PendingAction = { releaseId: string; waveId: string; action: "pause" | "resume" | "revoke" };

/**
 * Hub software rollouts. A wave is exactly one Mac-signed manifest: its signed Hub list is the wave.
 * Every Hub in a started wave installs on its own inside the signed install window. The next wave
 * needs a new signature and is started here by the CXO. CXO and Senior Operations Manager can pause
 * or stop a wave at any time.
 */
export default function HubUpdatesPanel({ standalone = false }: { standalone?: boolean }) {
  const { call, role, sessionState, announce } = useStaff();
  const isCxo = role === "CXO";
  const [data, setData] = useState<ListBody | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [manifestText, setManifestText] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [checked, setChecked] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [acting, setActing] = useState(false);
  const [result, setResult] = useState<{ tone: Tone; text: string } | null>(null);
  const [override, setOverride] = useState<{ releaseId: string; waveId: string } | null>(null);
  const [reason, setReason] = useState("");
  const [overriding, setOverriding] = useState(false);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true); setError("");
    try {
      const response = await call<ListBody>("/api/company/hub-updates/waves", undefined, { fallback: "Hub software updates could not be loaded.", signal });
      if (signal.aborted) return;
      if (!response.ok) { setError(response.message); setLoading(false); return; }
      setData(response.body); setNow(Date.now()); setLoading(false);
    } catch { /* superseded request */ }
  }, [call]);

  useEffect(() => {
    if (sessionState !== "active") return;
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reload, sessionState]);

  function parseEnvelope(): unknown | null {
    try { return JSON.parse(manifestText); } catch { setPreviewError("This is not a signed manifest file. Paste the whole manifest.<wave>.json produced on the release Mac."); return null; }
  }

  async function runPreview() {
    setPreview(null); setPreviewError(""); setChecked(false); setResult(null);
    const envelope = parseEnvelope();
    if (!envelope) return;
    setPreviewing(true);
    const response = await call<Preview>("/api/company/hub-updates/waves/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelope }) },
      { fallback: "The manifest could not be checked." });
    setPreviewing(false);
    if (!response.ok) { setPreviewError(otaMessage(response.message)); return; }
    setPreview(response.body);
  }

  async function startWave() {
    if (!preview?.canStart || !checked || starting) return;
    const envelope = parseEnvelope();
    if (!envelope) return;
    setStarting(true);
    const response = await call<{ waveId: string; offers: number }>("/api/company/hub-updates/waves", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope, confirmManifestDigest: preview.summary.manifestDigest }) }, { fallback: "The wave could not be started.", reauth: true });
    setStarting(false);
    if (!response.ok) { if (!response.reauthDeclined) setResult({ tone: "danger", text: otaMessage(response.message) }); return; }
    const text = `Wave ${response.body.waveId} started for ${response.body.offers} Hub${response.body.offers === 1 ? "" : "s"}. Check the progress below. Activation offers install inside the signed window.`;
    setResult({ tone: "success", text }); announce(text);
    setManifestText(""); setPreview(null); setChecked(false); setReload((n) => n + 1);
  }

  async function recordOverride() {
    if (!override || reason.trim().length < 10 || overriding) return;
    setOverriding(true);
    const response = await call<{ overridden: number }>("/api/company/hub-updates/waves/override", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...override, reason: reason.trim() }) }, { fallback: "The override could not be recorded.", reauth: true });
    setOverriding(false);
    if (!response.ok) { if (!response.reauthDeclined) setResult({ tone: "danger", text: otaMessage(response.message) }); return; }
    const text = `Expansion override recorded for wave ${override.waveId}. A new signed wave of this release can now include other Hubs.`;
    setOverride(null); setReason(""); setResult({ tone: "success", text }); announce(text); setReload((n) => n + 1);
  }

  async function confirmAction() {
    if (!pending) return;
    setActing(true);
    const response = await call<{ changed: number; admitted?: number }>("/api/company/hub-updates/waves/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pending) },
      { fallback: "The wave could not be changed.", reauth: true });
    setActing(false);
    const done = pending; setPending(null);
    if (!response.ok) { if (!response.reauthDeclined) setResult({ tone: "danger", text: otaMessage(response.message) }); return; }
    const verb = done.action === "pause" ? "paused" : done.action === "resume" ? "resumed" : "stopped";
    const admitted = response.body.admitted ?? 0;
    const text = `Wave ${done.waveId} ${verb} (${response.body.changed} Hub offer${response.body.changed === 1 ? "" : "s"} changed).${admitted > 0 ? ` ${admitted} Hub${admitted === 1 ? " was" : "s were"} sent an install approval and ${admitted === 1 ? "has" : "have"} not reported the result, so ${admitted === 1 ? "it" : "they"} may still be installing. Watch the progress below.` : ""}`;
    setResult({ tone: admitted > 0 ? "warning" : "success", text }); announce(text); setReload((n) => n + 1);
  }

  const confirmRequest: ConfirmRequest | null = pending ? {
    title: pending.action === "revoke" ? "Stop this wave?" : pending.action === "pause" ? "Pause this wave?" : "Resume this wave?",
    body: pending.action === "revoke"
      ? <>No Hub is sent another install approval for this wave. {CANNOT_INTERRUPT} Stopping cannot be undone; a new signed wave is needed to try again.</>
      : pending.action === "pause" ? <>Hubs in wave <strong>{pending.waveId}</strong> are sent no further install approval. {CANNOT_INTERRUPT} {isCxo ? "You can resume it" : "The CXO can resume it"} while the signed offer is still valid.</>
        : <>Hubs in wave <strong>{pending.waveId}</strong> will receive the offer again and install inside the signed window.</>,
    confirmLabel: pending.action === "revoke" ? "Stop wave" : pending.action === "pause" ? "Pause wave" : "Resume wave",
    destructive: pending.action === "revoke",
  } : null;

  const rollouts = data?.rollouts ?? [];
  return <section aria-labelledby="hub-updates-heading" className="dn-stack" style={{ marginTop: standalone ? 0 : 32 }}>
    <div className="dn-row" style={{ justifyContent: "space-between", alignItems: "center" }}>
      <h2 id="hub-updates-heading" className="dn-anchor" style={{ margin: 0 }}>Software updates</h2>
      <Button small onClick={() => setReload((n) => n + 1)} loading={loading} loadingLabel="Refreshing…">Refresh updates</Button>
    </div>
    <p className="dn-sub" style={{ margin: 0 }}>Check rollout progress here. “Installed and confirmed” means Dinodia has received confirmation from the Hub.</p>

    {error && <Notice tone="danger" live="assertive" title="Updates could not be loaded">{error} <Button small onClick={() => setReload((n) => n + 1)}>Try again</Button></Notice>}
    {loading && !data && !error && <Skeleton lines={3} />}
    {data && data.offersEnabled === false && <Notice tone="info" title="Signed updates are switched off">Hubs are not offered any release. Starting a wave is unavailable until signed updates are enabled for the Platform.</Notice>}
    {result && <Notice tone={result.tone} live={result.tone === "danger" ? "assertive" : "polite"} onDismiss={() => setResult(null)}>{result.text}</Notice>}

    {isCxo && data?.offersEnabled && <details className="dn-item dn-stack">
      <summary><strong>Prepare a new update wave</strong></summary>
      <p className="dn-sub" style={{ margin: 0 }}>A wave is a group of Hubs receiving the same signed release. The current limit is {data.maxWaveHubs ?? 1} Hub{(data.maxWaveHubs ?? 1) === 1 ? "" : "s"} per wave.</p>
      <ol>
        <li>Sign the update on the release Mac using the YubiKey.</li>
        <li>Paste the signed JSON below and check which Hubs are ready.</li>
        <li>Confirm the release, Hubs and install window before starting.</li>
      </ol>
      <TextAreaField label="Signed manifest" hint="The manifest.<wave>.json file produced and verified on the release Mac" value={manifestText} rows={6} maxLength={20000}
        disabled={previewing || starting} onChange={(event) => { setManifestText(event.target.value); setPreview(null); setPreviewError(""); setChecked(false); }} error={previewError || undefined} spellCheck={false} />
      <div><Button onClick={() => void runPreview()} loading={previewing} loadingLabel="Checking…" disabled={!manifestText.trim()}>Check update and Hubs</Button></div>
      {preview && <div className="dn-stack">
        <KeyValues items={[
          { label: "Wave", value: preview.waveId },
          { label: "Release", value: `${preview.summary.releaseVersion} (${preview.summary.releaseId}), sequence ${preview.summary.sequence}` },
          { label: "Update action", value: preview.summary.mode === "STAGE" ? "Download and prepare" : "Install in the update window" },
          { label: "Install window", value: preview.summary.installWindow },
          { label: "Not before", value: preview.summary.notBefore ? formatDateTime(preview.summary.notBefore) : "Immediately" },
          { label: "Offer valid until", value: formatDateTime(preview.summary.offerValidUntil) },
          { label: "Manifest digest", value: <code>{preview.summary.manifestDigest}</code> },
        ]} />
        <ul className="dn-list" aria-label="Hubs in this wave">{preview.targets.map((target) => <li key={target.hubSerial} className="dn-row" style={{ gap: 8 }}>
          <code>{target.hubSerial}</code> {target.eligible ? <Badge tone="success">Ready</Badge> : <Badge tone="danger">{REASON_LABEL[target.reason ?? ""] ?? target.reason}</Badge>}
        </li>)}</ul>
        {!preview.blocker && !preview.canStart && <Notice tone="warning" title="This wave cannot start yet">Every Hub in the signed list must show Ready. Resolve the Hubs marked above, or sign a new manifest without them.</Notice>}
        {preview.blocker && <Notice tone="danger" title="This wave cannot start">{REASON_LABEL[preview.blocker] ?? preview.blocker}</Notice>}
        {preview.canStart && <>
          <Checkbox checked={checked} onChange={setChecked} label={<>I checked the Hubs, release, install window and validity above. {preview.summary.mode === "STAGE" ? "This wave prepares the update without installing it." : "Eligible Hubs install automatically inside the window."}</>} />
          <div><Button variant="primary" disabled={!checked} loading={starting} loadingLabel="Starting…" onClick={() => void startWave()}>Start wave for {preview.targets.length} Hub{preview.targets.length === 1 ? "" : "s"}</Button></div>
        </>}
      </div>}
    </details>}

    <h3 style={{ marginBottom: 0 }}>Rollout progress</h3>
    {data && rollouts.length === 0 && !error && <EmptyState title="No rollouts yet">Started waves and each Hub&apos;s progress appear here.</EmptyState>}
    {rollouts.map((rollout) => <div key={rollout.releaseId} className="dn-item">
      <strong>Release {rollout.releaseVersion}</strong> <span className="dn-sub">({rollout.releaseId})</span>
      <ul className="dn-list" aria-label={`Waves for release ${rollout.releaseVersion}`}>{rollout.waves.map((wave) => <li key={wave.waveId} className="dn-item">
        <div className="dn-row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <div><strong>Wave {wave.waveId}</strong> <Badge tone={WAVE_STATE[wave.state].tone}>{WAVE_STATE[wave.state].label}</Badge>{wave.stopRecommended && wave.canStop && <> <Badge tone="danger">Stop recommended</Badge></>}</div>
          <div className="dn-row" style={{ gap: 8 }}>
            {wave.state === "LIVE" && <Button small onClick={() => setPending({ releaseId: rollout.releaseId, waveId: wave.waveId, action: "pause" })}>Pause wave</Button>}
            {wave.state === "PAUSED" && isCxo && <Button small onClick={() => setPending({ releaseId: rollout.releaseId, waveId: wave.waveId, action: "resume" })}>Resume wave</Button>}
            {wave.canStop && <Button small variant="danger" onClick={() => setPending({ releaseId: rollout.releaseId, waveId: wave.waveId, action: "revoke" })}>Stop wave</Button>}
          </div>
        </div>
        {STATE_NOTE[wave.state] && <p className="dn-sub" style={{ margin: 0 }}>{STATE_NOTE[wave.state]}</p>}
        {wave.expansionBlock && !(wave.expansionBlock === "not_confirmed" && (wave.state === "LIVE" || wave.state === "PAUSED")) && <Notice tone={wave.expansionBlock === "failed" ? "danger" : "info"} title="This release cannot go to other Hubs yet">
          {wave.expansionBlock === "failed" ? "It failed, rolled back or went silent on a Hub in this wave. Stopping or expiry does not clear this." : "A Hub in this wave has not confirmed the release."} A new signed wave for the same Hub is still allowed.{wave.canOverride && !isCxo ? " Only the CXO can override this." : ""}
          {wave.canOverride && isCxo && override?.waveId !== wave.waveId && <> <Button small onClick={() => { setOverride({ releaseId: rollout.releaseId, waveId: wave.waveId }); setReason(""); }}>Override for other Hubs…</Button></>}
        </Notice>}
        {isCxo && wave.canOverride && override?.waveId === wave.waveId && <div className="dn-stack">
          <TextAreaField label="Reason for the expansion override" hint="Recorded with your name in the audit log. Explain why this release is safe for other Hubs." value={reason} rows={3} maxLength={500}
            disabled={overriding} onChange={(event) => setReason(event.target.value)} />
          <div className="dn-row" style={{ gap: 8 }}>
            <Button small variant="danger" disabled={reason.trim().length < 10} loading={overriding} loadingLabel="Recording…" onClick={() => void recordOverride()}>Record override</Button>
            <Button small disabled={overriding} onClick={() => setOverride(null)}>Cancel</Button>
          </div>
        </div>}
        {wave.overriddenReason && <p className="dn-sub" style={{ margin: 0 }}>Expansion override recorded: {wave.overriddenReason}</p>}
        <KeyValues items={[
          { label: "Install window", value: wave.approval.installWindow },
          { label: "Offer valid until", value: <><time dateTime={wave.expiresAt}>{formatDateTime(wave.expiresAt)}</time> ({validFor(wave.expiresAt, now)})</> },
          { label: "Hubs", value: Object.entries(wave.counts).map(([key, count]) => `${count} ${lowerFirst(PROGRESS_LABEL[key as Progress])}`).join(" · ") },
          { label: "Manifest digest", value: <code>{wave.approval.manifestDigest.slice(0, 16)}…</code> },
        ]} />
        <ul className="dn-list" aria-label={`Hubs in wave ${wave.waveId}`}>{wave.hubs.map((hub) => <li key={hub.offerId} className="dn-row" style={{ gap: 8, flexWrap: "wrap" }}>
          <code>{hub.hubSerial}</code> <Badge tone={progressTone(hub.progress)}>{wave.approval.mode === "STAGE" && hub.progress === "DOWNLOADED" ? "Ready for installation approval" : PROGRESS_LABEL[hub.progress]}</Badge>
          {hub.resultCode && <span className="dn-sub" title={hub.resultCode}>Hub report: {humanCode(hub.resultCode)}</span>}
          <span className="dn-sub">{hub.updateStatusAt ? <>Last update report {formatRelative(hub.updateStatusAt, now)}</> : "No update report yet"}</span>
        </li>)}</ul>
      </li>)}</ul>
    </div>)}

    <ConfirmDialog request={confirmRequest} busy={acting} onCancel={() => setPending(null)} onConfirm={() => void confirmAction()} />
  </section>;
}
