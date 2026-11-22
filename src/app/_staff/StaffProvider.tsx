"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useRouter } from "next/navigation";
import { classifyFailure, friendlyMessage, loginPathFor, readApiError } from "./portalCore";
import type { FailureKind } from "./portalCore";
import { Button, Dialog, Notice, TextField } from "./ui";

export type SessionState = "checking" | "active" | "unavailable" | "ended";

export type CallResult<T = Record<string, unknown>> = {
  ok: boolean;
  status: number;
  body: T;
  kind: FailureKind | null;
  /** Plain-language message, only meaningful when `ok` is false. */
  message: string;
  code: string | null;
  /** True when the user dismissed the password confirmation instead of completing it. */
  reauthDeclined?: boolean;
};

type CallOptions = { fallback?: string; reauth?: boolean; signal?: AbortSignal };

type StaffContextValue = {
  role: string | null;
  employeeId: string | null;
  sessionState: SessionState;
  expiresAt: string | null;
  secondsRemaining: number | null;
  /** Calls a Portal API, handling expiry, password re-confirmation and network failure without throwing. */
  call: <T = Record<string, unknown>>(path: string, init?: RequestInit, options?: CallOptions) => Promise<CallResult<T>>;
  announce: (message: string) => void;
  signOut: () => Promise<void>;
};

const StaffContext = createContext<StaffContextValue | null>(null);

export function useStaff(): StaffContextValue {
  const value = useContext(StaffContext);
  if (!value) throw new Error("useStaff must be used inside the staff shell");
  return value;
}

async function rawCall<T>(path: string, init: RequestInit | undefined, fallback: string): Promise<CallResult<T>> {
  try {
    const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init });
    const body = await response.json().catch(() => ({}));
    if (response.ok) return { ok: true, status: response.status, body: body as T, kind: null, message: "", code: null };
    const { message, code } = readApiError(body);
    const kind = classifyFailure(response.status, code);
    return { ok: false, status: response.status, body: body as T, kind, message: friendlyMessage(kind, message, code, fallback), code };
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === "AbortError") throw caught;
    return { ok: false, status: 0, body: {} as T, kind: "network", message: friendlyMessage("network", "", null, fallback), code: null };
  }
}

export function StaffProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [sessionState, setSessionState] = useState<SessionState>("checking");
  const [role, setRole] = useState<string | null>(null);
  const [employeeId, setEmployeeId] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [deadlineMono, setDeadlineMono] = useState<number | null>(null);
  const [secondsRemaining, setSecondsRemaining] = useState<number | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [reauthOpen, setReauthOpen] = useState(false);
  const everActive = useRef(false);
  const reauthWaiters = useRef<Array<(confirmed: boolean) => void>>([]);
  const employeeRef = useRef<string | null>(null);

  const markEnded = useCallback(() => {
    setSessionState("ended");
  }, []);

  const loginHref = useCallback(() => loginPathFor(`${window.location.pathname}${window.location.search}`, "expired"), []);

  const refreshSession = useCallback(async (signal?: AbortSignal) => {
    const startedAt = performance.now();
    let result: CallResult<{ expiresAt?: string; serverNow?: string; employee?: { id?: string; role?: string } }>;
    try { result = await rawCall("/api/company/auth/session", { signal }, "Session check failed"); } catch { return; }
    if (!result.ok) {
      // Only an explicit rejection ends the session. A network or server
      // problem is reported as "unavailable" and never treated as expiry.
      if (result.kind === "ended" || result.kind === "forbidden") {
        if (!everActive.current) router.replace(loginHref() as never);
        else markEnded();
      } else setSessionState("unavailable");
      return;
    }
    const expires = Date.parse(String(result.body.expiresAt ?? ""));
    const serverNow = Date.parse(String(result.body.serverNow ?? ""));
    if (!Number.isFinite(expires) || !Number.isFinite(serverNow)) { setSessionState("unavailable"); return; }
    const remainingMs = Math.max(0, expires - serverNow - (performance.now() - startedAt));
    everActive.current = true;
    setDeadlineMono(performance.now() + remainingMs);
    setExpiresAt(new Date(expires).toISOString());
    if (result.body.employee?.id) { employeeRef.current = result.body.employee.id; setEmployeeId(result.body.employee.id); }
    if (result.body.employee?.role) setRole(result.body.employee.role);
    setSessionState("active");
  }, [loginHref, markEnded, router]);

  // One status check on entry, then the same 60-second visible-tab check the
  // portal already used. No additional polling is introduced.
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    const tick = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try { await refreshSession(controller.signal); } finally { inFlight = false; }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    const onVisible = () => { if (document.visibilityState === "visible") void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [refreshSession]);

  useEffect(() => {
    if (deadlineMono === null) return;
    const update = () => setSecondsRemaining(Math.max(0, Math.ceil((deadlineMono - performance.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [deadlineMono]);

  useEffect(() => {
    if (secondsRemaining === 0 && sessionState === "active") markEnded();
  }, [secondsRemaining, sessionState, markEnded]);

  const requestReauth = useCallback((): Promise<boolean> => new Promise((resolve) => {
    reauthWaiters.current.push(resolve);
    setReauthOpen(true);
  }), []);

  const settleReauth = useCallback((confirmed: boolean) => {
    const waiters = reauthWaiters.current;
    reauthWaiters.current = [];
    setReauthOpen(false);
    for (const waiter of waiters) waiter(confirmed);
  }, []);

  const call = useCallback(async <T,>(path: string, init?: RequestInit, options: CallOptions = {}): Promise<CallResult<T>> => {
    const fallback = options.fallback ?? "That did not work. Please try again.";
    const merged: RequestInit = { ...init, ...(options.signal ? { signal: options.signal } : {}) };
    let result = await rawCall<T>(path, merged, fallback);
    if (result.kind === "reauth" && options.reauth !== false) {
      const confirmed = await requestReauth();
      if (!confirmed) return { ...result, reauthDeclined: true, message: "Nothing was changed. Confirm your password when you are ready to continue." };
      // The same request (and Idempotency-Key) is repeated: the first attempt
      // was refused before any change was made.
      // Confirming started a fresh sign-in, so pick up its deadline straight away.
      void refreshSession();
      result = await rawCall<T>(path, merged, fallback);
    }
    if (result.kind === "ended") markEnded();
    return result;
  }, [markEnded, refreshSession, requestReauth]);

  const announce = useCallback((message: string) => {
    setAnnouncement("");
    window.setTimeout(() => setAnnouncement(message), 30);
  }, []);

  const signOut = useCallback(async () => {
    await fetch("/api/company/auth/session", { method: "DELETE", credentials: "same-origin" }).catch(() => undefined);
    router.replace("/company/login?reason=signed-out" as never);
  }, [router]);

  const value = useMemo<StaffContextValue>(() => ({ role, employeeId, sessionState, expiresAt, secondsRemaining, call, announce, signOut }), [role, employeeId, sessionState, expiresAt, secondsRemaining, call, announce, signOut]);

  return <StaffContext.Provider value={value}>
    {children}
    <div className="dn-sr" role="status" aria-live="polite" aria-atomic="true">{announcement}</div>
    <ReauthDialog open={reauthOpen} knownEmployeeId={employeeRef} onDone={settleReauth} />
  </StaffContext.Provider>;
}

function ReauthDialog({ open, knownEmployeeId, onDone }: { open: boolean; knownEmployeeId: { current: string | null }; onDone: (confirmed: boolean) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function close(confirmed: boolean) { setPassword(""); setError(""); onDone(confirmed); }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const result = await rawCall<{ employee?: { id?: string } }>("/api/company/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) }, "We could not confirm your password.");
    setBusy(false);
    if (!result.ok) { setError(result.message); return; }
    const signedInAs = result.body.employee?.id ?? null;
    if (knownEmployeeId.current && signedInAs && signedInAs !== knownEmployeeId.current) {
      // A different staff account was used. The server has already issued
      // that account's session, so reload cleanly rather than mixing identities.
      // A full reload is intentional here: it discards every in-memory value from the previous identity.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/installer");
      return;
    }
    close(true);
  }

  return <Dialog open={open} title="Confirm it is you" onClose={() => close(false)} dismissible={!busy}>
    <form onSubmit={submit} className="dn-stack">
      <p className="dn-sub" style={{ margin: 0 }}>This change needs a recent sign-in. Enter your password to continue. We will repeat the action you just started once you are confirmed; nothing has been changed yet.</p>
      <TextField label="Work email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} autoFocus />
      <TextField label="Password" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="dn-dialog-actions">
        <Button onClick={() => close(false)} disabled={busy}>Not now</Button>
        <Button type="submit" variant="primary" loading={busy} loadingLabel="Confirming…">Confirm and continue</Button>
      </div>
    </form>
  </Dialog>;
}
