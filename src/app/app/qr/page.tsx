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
        : <>
          <p>Dinodia V2 is currently available by TestFlight invitation. Open your invitation on this iPhone or iPad to install Dinodia.</p>
          <p><a href="https://apps.apple.com/app/testflight/id899247664" rel="noreferrer">Get TestFlight</a></p>
          <p>If you haven’t received an invitation, ask the person who gave you the QR code.</p>
        </>}
      <p>After installing Dinodia, scan the QR code again to continue.</p>
    </main>
  );
}
