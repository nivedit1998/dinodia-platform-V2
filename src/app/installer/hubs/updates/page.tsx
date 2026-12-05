import type { Metadata } from "next";
import { Suspense } from "react";
import HubUpdatesPage from "./HubUpdatesPage";
import { Skeleton } from "../../../_staff/ui";

export const metadata: Metadata = { title: "Hub updates" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <Suspense fallback={<Skeleton />}><HubUpdatesPage /></Suspense>;
}
