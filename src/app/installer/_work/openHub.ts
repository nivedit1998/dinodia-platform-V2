import type { CallResult } from "../../_staff/StaffProvider";

type Call = <T = Record<string, unknown>>(path: string, init?: RequestInit, options?: { fallback?: string; reauth?: boolean }) => Promise<CallResult<T>>;

export type OpenHubInput = {
  homeId: string;
  workflowId: string;
  /** Verified endpoint for the chosen mode, without the support-access path. */
  originUrl: string;
  accessMode: "secure" | "local";
  fullDashboard: boolean;
  call: Call;
};

export type OpenHubOutcome = { ok: true; message: string } | { ok: false; message: string };

/**
 * Opens the locked Dinodia OS window and completes the operator handoff.
 * The message protocol with the OS page is unchanged:
 *   attempt registration -> launch (Platform) -> handoff delivery -> session established.
 */
export async function openHubSession(input: OpenHubInput): Promise<OpenHubOutcome> {
  const { homeId, workflowId, accessMode, fullDashboard, call } = input;
  const operatorOriginUrl = input.originUrl.replace(/\/$/, "");
  const operatorUrl = operatorOriginUrl ? `${operatorOriginUrl}/support-access` : "";
  if (!operatorUrl) {
    return { ok: false, message: accessMode === "secure"
      ? "This hub has no verified secure address yet. Reserve the secure endpoint first."
      : "This hub has no fresh local address. Join the Home network, wait for the hub's next check-in, then refresh." };
  }
  const operatorOrigin = new URL(operatorUrl).origin;
  let popup: Window | null = null;
  let messageHandler: ((event: MessageEvent) => void) | null = null;
  try {
    const setupAttemptId = await new Promise<string>((resolve, reject) => {
      const timeout = window.setTimeout(() => { if (messageHandler) window.removeEventListener("message", messageHandler); reject(new Error("The Dinodia OS window did not respond in time. Close it and try again.")); }, 30_000);
      messageHandler = (event: MessageEvent) => {
        if (event.source !== popup || event.origin !== operatorOrigin) return;
        if (event.data?.type === "dinodia-operator-handoff-failed") {
          window.clearTimeout(timeout); window.removeEventListener("message", messageHandler!);
          const code = typeof event.data.errorCode === "string" && /^[a-z0-9_]{1,64}$/.test(event.data.errorCode) ? event.data.errorCode : "operator_browser_registration_failed";
          reject(new Error(`Dinodia OS could not register this browser (${code}). Close the OS window and open it again from this work item.`));
          return;
        }
        if (event.data?.type !== "dinodia-operator-attempt" || typeof event.data.setupAttemptId !== "string") return;
        window.clearTimeout(timeout); window.removeEventListener("message", messageHandler!); resolve(event.data.setupAttemptId);
      };
      window.addEventListener("message", messageHandler);
      // Each handoff is single-use. A fresh top-level window per launch avoids
      // a stale, already-consumed OS page that would never register again.
      popup = window.open(operatorUrl, "_blank", "popup,width=860,height=760");
      if (!popup) { window.clearTimeout(timeout); window.removeEventListener("message", messageHandler); reject(new Error("Your browser blocked the Dinodia OS window. Allow pop-ups for this site and try again.")); }
    });

    const launch = await call<{ operatorUrl?: string; handoffId?: string }>(`/api/installer/home-support/homes/${encodeURIComponent(homeId)}/os-access/launch`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId, setupAttemptId, accessMode, ...(fullDashboard ? { fullDashboard: true } : {}) }),
    }, { fallback: "The secure Dinodia OS session could not be started." });
    if (!launch.ok) { try { (popup as Window | null)?.close(); } catch { /* ignore */ } return { ok: false, message: launch.message }; }
    const body = launch.body;
    if (typeof body.operatorUrl !== "string" || new URL(body.operatorUrl).origin !== operatorOrigin) {
      try { (popup as Window | null)?.close(); } catch { /* ignore */ }
      return { ok: false, message: "The hub address changed while the window was opening. Close it and open it again." };
    }
    if (!popup || (popup as Window).closed) return { ok: false, message: "The Dinodia OS window was closed before it finished opening. Open it again." };
    const activePopup: Window = popup;

    const sessionEstablished = new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        if (messageHandler) window.removeEventListener("message", messageHandler);
        reject(new Error("The hub did not confirm the session. Check the Dinodia OS window before trying again."));
      }, 55_000);
      messageHandler = (event: MessageEvent) => {
        if (event.source !== activePopup || event.origin !== operatorOrigin) return;
        if (event.data?.type === "dinodia-operator-handoff-failed") {
          window.clearTimeout(timeout); window.removeEventListener("message", messageHandler!);
          const phase = ["prepare", "consume", "hub"].includes(event.data.phase) ? event.data.phase : "unknown";
          const code = typeof event.data.errorCode === "string" && /^[a-z0-9_]{1,64}$/.test(event.data.errorCode) ? event.data.errorCode : "operator_handoff_rejected";
          const correlationId = typeof event.data.correlationId === "string" && /^[0-9a-f-]{36}$/i.test(event.data.correlationId) ? event.data.correlationId : "";
          reject(new Error(`Dinodia OS could not finish the handoff (${phase}: ${code}).${correlationId ? ` Reference ${correlationId.slice(0, 8)}.` : ""} Check the OS window and open it again if needed.`));
          return;
        }
        if (event.data?.type !== "dinodia-operator-session-established") return;
        window.clearTimeout(timeout); window.removeEventListener("message", messageHandler!); resolve();
      };
      window.addEventListener("message", messageHandler);
    });
    // The window already registered its attempt and is waiting for this single delivery.
    try { activePopup.postMessage({ type: "dinodia-operator-handoff", handoffId: body.handoffId }, operatorOrigin); } catch { /* the OS page reports failure itself */ }
    await sessionEstablished;
    const where = accessMode === "secure" ? "secure address" : "Home-network address";
    return { ok: true, message: `Dinodia OS is open on the ${where} and the hub confirmed your ${fullDashboard ? "full Home dashboard" : "assigned-work"} session.` };
  } catch (caught) {
    return { ok: false, message: caught instanceof Error ? caught.message : "The secure Dinodia OS session could not be verified." };
  }
}
