import type { Metadata } from "next";
import { Suspense } from "react";
import BootstrapClient from "./BootstrapClient";

export const metadata: Metadata = { title: "Create your account" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <Suspense fallback={null}><BootstrapClient /></Suspense>;
}
