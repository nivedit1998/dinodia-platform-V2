import { customerAppStoreURL } from "@/lib/customerQrLinks";
import OpenCustomerQR from "./OpenCustomerQR";

export const dynamic = "force-dynamic";

export default function CustomerQRPage() {
  return (
    <main style={{ maxWidth: 480, margin: "12vh auto", padding: 24 }}>
      <h1>Open Dinodia</h1>
      <OpenCustomerQR />
      <p><a href={customerAppStoreURL} rel="noreferrer">Download Dinodia from the App Store</a></p>
      <p>After installing Dinodia, scan the QR code again to continue.</p>
    </main>
  );
}
