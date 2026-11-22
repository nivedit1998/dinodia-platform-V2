"use client";

import Link from "next/link";
import { useStaff } from "../../_staff/StaffProvider";
import { isPrivileged } from "../../_staff/portalCore";
import { canViewHubInventory } from "../../../lib/companyHubInventoryCore";

const destinations = [
  { href: "/installer", title: "Assigned work", description: "Continue an installation, open its Home dashboard or check the Hub’s software and sync status." },
  { href: "/installer/installation-requests", title: "Installation requests", description: "Review homeowner requests and track what’s ready for installation." },
  { href: "/installer/home-support", title: "Support access", description: "Find support tickets and manage time-limited Home access." },
  { href: "/installer/hubs", title: "Hubs", description: "Find any Hub and see its latest check-in, sync, software version and device and area counts. Read-only.", hubs: true },
  { href: "/installer/room-plaque-requests", title: "Room plaques", description: "Review plaque requests and manage printing and fulfilment.", privileged: true },
  { href: "/installer/claim-recovery", title: "QR recovery", description: "Help a homeowner recover a lost Home claim QR.", recovery: true },
];

export default function StaffOverview() {
  const { role, sessionState } = useStaff();
  return <>
    <section className="dn-overview-hero">
      <p>Dinodia Smart Living</p>
      <h1>Company Portal</h1>
      <div>Manage installations, support and room plaques from one workspace.</div>
    </section>
    {sessionState === "active" && <section aria-labelledby="staff-destinations">
      <h2 id="staff-destinations">Your workspace</h2>
      <div className="dn-overview-grid">
        {destinations.filter((item) => (!item.privileged || isPrivileged(role)) &&
          (!item.hubs || canViewHubInventory(role)) && (!item.recovery || isPrivileged(role) || role === "INSTALLER")).map((item) =>
          <Link className="dn-overview-card" href={item.href as never} key={item.href}>
            <h3>{item.title}<span aria-hidden="true">↗</span></h3>
            <p>{item.description}</p>
          </Link>)}
      </div>
    </section>}
  </>;
}
