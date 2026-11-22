import { redirect } from "next/navigation";

export default function CompanyPage() {
  redirect("/installer/overview" as never);
}
