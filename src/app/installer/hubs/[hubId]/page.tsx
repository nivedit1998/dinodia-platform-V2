import type { Metadata } from "next";
import { Suspense } from "react";
import HubDetailClient from "./HubDetailClient";
import { Skeleton } from "../../../_staff/ui";

export const metadata: Metadata = { title: "Hub details" };
export const dynamic = "force-dynamic";

export default async function HubDetailPage({ params }: { params: Promise<{ hubId: string }> }) {
  const { hubId } = await params;
  return <Suspense fallback={<Skeleton />}><HubDetailClient hubId={hubId} /></Suspense>;
}
