"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { StaffProvider, useStaff } from "./StaffProvider";
import { Button, LinkButton, Notice } from "./ui";
import { formatDateTime, formatRemaining, isPrivileged, loginPathFor, roleLabel } from "./portalCore";
import { canViewHubInventory } from "../../lib/companyHubInventoryCore";

type NavItem = { href: string; label: string; match: (path: string) => boolean; visible: (role: string | null) => boolean };

const NAV: NavItem[] = [
  { href: "/installer/overview", label: "Overview", match: (p) => p === "/installer/overview", visible: () => true },
  { href: "/installer", label: "Assigned work", match: (p) => p === "/installer" || p.startsWith("/installer/provision"), visible: () => true },
  { href: "/installer/installation-requests", label: "Installation requests", match: (p) => p.startsWith("/installer/installation-requests"), visible: () => true },
  { href: "/installer/home-support", label: "Support access", match: (p) => p.startsWith("/installer/home-support"), visible: () => true },
  { href: "/installer/hubs", label: "Hubs", match: (p) => p.startsWith("/installer/hubs"), visible: (role) => canViewHubInventory(role) },
  { href: "/installer/urgent-care", label: "Urgent Care", match: (p) => p.startsWith("/installer/urgent-care"), visible: (role) => canViewHubInventory(role) },
  { href: "/installer/hubs/updates", label: "Hub updates", match: (p) => p.startsWith("/installer/hubs/updates"), visible: (role) => role === "SENIOR_OPERATIONS_MANAGER" },
  { href: "/installer/room-plaque-requests", label: "Room plaques", match: (p) => p.startsWith("/installer/room-plaque-requests"), visible: (role) => isPrivileged(role) },
  { href: "/installer/claim-recovery", label: "QR recovery", match: (p) => p.startsWith("/installer/claim-recovery"), visible: (role) => isPrivileged(role) || role === "INSTALLER" },
];

function SessionLine() {
  const { sessionState, expiresAt, secondsRemaining } = useStaff();
  const pathname = usePathname();
  if (sessionState === "ended") {
    return <div className="dn-session" style={{ paddingTop: 10 }}>
      <Notice tone="warning" title="Your sign-in has ended">
        Anything you were typing is still on this page. Sign in again to continue; you will come back to this screen.
        <div style={{ marginTop: 10 }}><LinkButton variant="primary" small href={loginPathFor(typeof window === "undefined" ? pathname : `${window.location.pathname}${window.location.search}`, "expired")}>Sign in again</LinkButton></div>
      </Notice>
    </div>;
  }
  const closing = sessionState === "active" && secondsRemaining !== null && secondsRemaining <= 15 * 60;
  const problem = sessionState === "unavailable" || closing;
  const text = sessionState === "checking" ? "Checking your sign-in…"
    : sessionState === "unavailable" ? "Connection problem. Your sign-in has not been ended; this page keeps retrying."
    : closing ? `Your sign-in ends in ${formatRemaining(secondsRemaining ?? 0)}. Finish what you are doing, then sign in again.`
    : `Signed in until ${formatDateTime(expiresAt)}. Sign-ins last 24 hours and are not extended by activity.`;
  return <div className="dn-session"><p className={`dn-session-line${problem ? " is-problem" : ""}`} role="status" aria-live="polite">{text}</p></div>;
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { role, signOut } = useStaff();
  const mainRef = useRef<HTMLElement>(null);
  const first = useRef(true);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);

  return <>
    <a className="dn-skip" href="#dn-main">Skip to main content</a>
    <header className="dn-shell-header">
      <div className="dn-shell-bar">
        <Link className="dn-brand" href={"/installer/overview" as never}><img className="dn-brand-mark" src="/brand/logo-mark.svg" alt="" width={31} height={32} /><span><small>Dinodia</small>Staff portal</span></Link>
        <nav className="dn-nav" aria-label="Staff portal">
          {NAV.filter((item) => item.visible(role)).map((item) => <Link key={item.href} href={item.href as never} aria-current={item.match(pathname) ? "page" : undefined}>{item.label}</Link>)}
        </nav>
        <div className="dn-shell-user">
          {role && <span className="dn-role">{roleLabel(role)}</span>}
          <Button small onClick={() => void signOut()}>Sign out</Button>
        </div>
      </div>
    </header>
    <SessionLine />
    <main id="dn-main" ref={mainRef} tabIndex={-1} className="dn-main">{children}</main>
  </>;
}

export default function StaffShell({ children }: { children: ReactNode }) {
  return <StaffProvider><Frame>{children}</Frame></StaffProvider>;
}
