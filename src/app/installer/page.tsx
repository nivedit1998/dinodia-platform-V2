import type { Metadata } from "next";
import { Suspense } from "react";
import AssignedWork from "./_work/AssignedWork";
import { Skeleton } from "../_staff/ui";

export const metadata: Metadata = { title: "Assigned work" };
export const dynamic = "force-dynamic";

export default function InstallerPage() {
  return <Suspense fallback={<Skeleton />}><AssignedWork /></Suspense>;
}
