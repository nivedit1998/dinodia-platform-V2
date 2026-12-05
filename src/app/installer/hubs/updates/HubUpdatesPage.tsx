"use client";

import { useStaff } from "../../../_staff/StaffProvider";
import { EmptyState, PageHeader } from "../../../_staff/ui";
import HubUpdatesPanel from "../HubUpdatesPanel";

// Rollout progress and the stop controls, for the CXO and the Senior Operations Manager (who may
// stop but not start a wave). The CXO normally uses the same panel on the Hubs page.
export default function HubUpdatesPage() {
  const { role } = useStaff();
  if (role !== null && role !== "CXO" && role !== "SENIOR_OPERATIONS_MANAGER") return <>
    <PageHeader title="Hub updates" />
    <EmptyState title="Hub updates is for executives and operations managers">Your role does not include Hub software rollouts.</EmptyState>
  </>;
  return <>
    <PageHeader title="Hub updates" description="Signed Hub software rollouts and each Hub's progress. You can pause or stop a wave at any time." back={{ href: "/installer/overview", label: "Overview" }} />
    <HubUpdatesPanel standalone />
  </>;
}
