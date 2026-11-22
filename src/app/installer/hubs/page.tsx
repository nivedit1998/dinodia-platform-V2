import type { Metadata } from "next";
import { Suspense } from "react";
import HubsClient from "./HubsClient";
import { Skeleton } from "../../_staff/ui";

export const metadata: Metadata = { title: "Hubs" };
export const dynamic = "force-dynamic";

export default function HubsPage() {
  return <Suspense fallback={<Skeleton />}><HubsClient /></Suspense>;
}
