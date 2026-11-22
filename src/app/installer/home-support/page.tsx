import type { Metadata } from "next";
import { Suspense } from "react";
import HomeSupport from "./HomeSupport";
import { Skeleton } from "../../_staff/ui";

export const metadata: Metadata = { title: "Support access" };
export const dynamic = "force-dynamic";

export default function HomeSupportPage() {
  return <Suspense fallback={<Skeleton />}><HomeSupport /></Suspense>;
}
