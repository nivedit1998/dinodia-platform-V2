import type { Metadata } from "next";
import { Suspense } from "react";
import ProvisionClient from "./ProvisionClient";

export const metadata: Metadata = { title: "Approve provisioning" };
export const dynamic = "force-dynamic";

export default function Page() {
  return <Suspense fallback={null}><ProvisionClient /></Suspense>;
}
