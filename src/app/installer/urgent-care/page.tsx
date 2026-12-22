import type { Metadata } from "next";
import UrgentCareClient from "./UrgentCareClient";

export const metadata: Metadata = { title: "Urgent Care" };

export default function UrgentCarePage() {
  return <UrgentCareClient />;
}
