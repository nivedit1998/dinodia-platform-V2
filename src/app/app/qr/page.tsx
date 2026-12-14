import { customerAppDownloadLink } from "@/lib/customerQrLinks";
import OpenCustomerQR from "./OpenCustomerQR";

export const dynamic = "force-dynamic";

export default function CustomerQRPage() {
  const download = customerAppDownloadLink(process.env.DINODIA_V2_APP_DOWNLOAD_URL);
  return (
    <main style={{ maxWidth: 480, margin: "12vh auto", padding: 24 }}>
      <h1>Open Dinodia</h1>
      <OpenCustomerQR />
      {download ? <p><a href={download} rel="noreferrer">Get the Dinodia app</a></p>
        : <p>Need the app? Ask the person who gave you this code for access to the current Dinodia app.</p>}
      <p>After installing Dinodia, scan the QR code again to continue.</p>
    </main>
  );
}
