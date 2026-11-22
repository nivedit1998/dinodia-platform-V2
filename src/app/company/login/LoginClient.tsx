"use client";

import { Suspense, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { classifyFailure, friendlyMessage, readApiError, safeNextPath } from "../../_staff/portalCore";
import { Button, Notice, TextField } from "../../_staff/ui";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"), "/installer/overview");
  const reason = params.get("reason");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);

  // Someone who is already signed in goes straight to where they were headed.
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/company/auth/session", { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then((response) => { if (response.ok) router.replace(next as never); else setChecking(false); })
      .catch(() => setChecking(false));
    return () => controller.abort();
  }, [next, router]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/company/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ email, password }) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const { message, code } = readApiError(body);
        const kind = classifyFailure(response.status, code);
        setError(friendlyMessage(kind === "ended" ? "validation" : kind, code === "employee_credentials_invalid" ? "That email and password do not match an active staff account." : message, code, "Sign-in failed. Please try again."));
        return;
      }
      setPassword("");
      router.replace(next as never);
    } catch {
      setError(friendlyMessage("network", "", null, "Sign-in failed."));
    } finally {
      setBusy(false);
    }
  }

  return <main className="dn-auth-wrap" id="dn-main">
    <form onSubmit={submit} className="dn-auth-card" aria-busy={checking || busy}>
      <div>
        <p className="dn-eyebrow" style={{ margin: 0 }}>Dinodia Smart Living</p>
        <h1 style={{ marginTop: 8 }}>Staff portal</h1>
        <p className="dn-sub">Sign in with your employee account. Customer accounts cannot enter this portal.</p>
      </div>
      {reason === "expired" && <Notice tone="warning" title="Please sign in again">Your earlier sign-in ended. You will return to the screen you were on.</Notice>}
      {reason === "created" && <Notice tone="success" title="Account created">Sign in with your work email and the password you just chose.</Notice>}
      {reason === "signed-out" && <Notice tone="success">You have been signed out.</Notice>}
      <TextField label="Work email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} />
      <TextField label="Password" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
      {error && <Notice tone="danger">{error}</Notice>}
      <Button type="submit" variant="primary" block loading={busy} loadingLabel="Signing in…">Sign in</Button>
      <p className="dn-hint" style={{ margin: 0 }}>First time here? Open the invitation link from your work mailbox to create your account.</p>
    </form>
  </main>;
}

export default function CompanyLoginPage() {
  return <Suspense fallback={null}><LoginForm /></Suspense>;
}
