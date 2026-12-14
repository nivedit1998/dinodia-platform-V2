"use client";

import { useEffect, useState } from "react";
import { readCustomerQrFragment } from "@/lib/customerQrLinks";

export default function OpenCustomerQR() {
  const [appLink, setAppLink] = useState<string | null>(null);
  useEffect(() => {
    const reference = readCustomerQrFragment(window.location.hash);
    if (reference) {
      setAppLink(`dinodia-v2://qr#code=${reference}`);
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, []);
  return appLink
    ? <p><a href={appLink}>Open in the Dinodia app</a></p>
    : <p>To continue, scan a room or Home QR code.</p>;
}
