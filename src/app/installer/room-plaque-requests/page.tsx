import type { Metadata } from "next";
import { Suspense } from "react";
import RoomPlaqueRequestsClient from "./RoomPlaqueRequestsClient";
import { Skeleton } from "../../_staff/ui";

export const metadata: Metadata = { title: "Room plaque orders" };
export const dynamic = "force-dynamic";

export default function RoomPlaqueRequestsPage() {
  return <Suspense fallback={<Skeleton />}><RoomPlaqueRequestsClient /></Suspense>;
}
