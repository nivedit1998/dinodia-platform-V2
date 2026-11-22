import type { Metadata } from "next";
import { Suspense } from "react";
import InstallationRequestsClient from "./InstallationRequestsClient";
import { Skeleton } from "../../_staff/ui";

export const metadata: Metadata = { title: "Installation requests" };
export const dynamic = "force-dynamic";

export default function InstallationRequestsPage() {
  return <Suspense fallback={<Skeleton />}><InstallationRequestsClient /></Suspense>;
}
