"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { classifyFailure, friendlyMessage, readApiError } from "../../_staff/portalCore";
import { Button, Notice, TextField } from "../../_staff/ui";

export default function CompanyBootstrapPage() {
  const router = useRouter();
  const [invitation, setInvitation] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The invitation is delivered in the fragment, so it is not sent to the
    // server in a request URL. Keep it in component memory only.
    const value = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("invitation") || "";
    setInvitation(value);
    setLoaded(true);
    window.history.replaceState(null, "", "/company/bootstrap");
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/company/auth/bootstrap/complete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invitation, username, password }), cache: "no-store" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const { message, code } = readApiError(body);
        setError(friendlyMessage(classifyFailure(response.status, code), message, code, "This invitation is invalid or has expired. Ask your administrator for a new one."));
        return;
      }
      setInvitation(""); setPassword("");
      router.replace("/company/login?reason=created" as never);
    } catch { setError(friendlyMessage("network", "", null, "")); }
    finally { setBusy(false); }
  }

  const missing = loaded && invitation.length < 32;
  return <main className="dn-auth-wrap" id="dn-main">
    <form onSubmit={submit} className="dn-auth-card" aria-busy={busy}>
      <div>
        <p className="dn-eyebrow" style={{ margin: 0 }}>Dinodia Smart Living</p>
        <h1 style={{ marginTop: 8 }}>Create your staff account</h1>
        <p className="dn-sub">This one-use invitation is tied to the work mailbox that received it. Choose your own username and password; no shared password is provided.</p>
      </div>
      {missing && <Notice tone="warning" title="Open your invitation link">This page needs the invitation link from your work email. Open that link again (do not copy only part of it). If it no longer works, ask your administrator to send a new invitation.</Notice>}
      <TextField label="Username" autoComplete="username" required value={username} onChange={(event) => setUsername(event.target.value)} />
      <TextField label="Password" type="password" autoComplete="new-password" minLength={12} required hint="At least 12 characters." value={password} onChange={(event) => setPassword(event.target.value)} />
      {error && <Notice tone="danger">{error}</Notice>}
      <Button type="submit" variant="primary" block loading={busy} loadingLabel="Creating account…" disabled={missing || !loaded}>Create account</Button>
      <p className="dn-hint" style={{ margin: 0 }}>Already have an account? <Link href={"/company/login" as never}>Sign in</Link></p>
    </form>
  </main>;
}
