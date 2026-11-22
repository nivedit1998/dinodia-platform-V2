import type { Metadata } from "next";
import { Suspense } from "react";
import ClaimRecoveryClient from "./ClaimRecoveryClient";

export const metadata: Metadata = { title: "Replace a lost Home QR" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <Suspense fallback={null}><ClaimRecoveryClient /></Suspense>;
}
