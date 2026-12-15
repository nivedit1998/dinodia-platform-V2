const customerQrOrigin = "https://app.dinodiasmartliving.com";

const customerReference = /^(?:dno_room_[A-Za-z0-9_-]{40,64}|dno_home_[A-Za-z0-9_-]{40,64}|DNO-HOME-[A-Za-z0-9_-]{32,64})$/;

export function customerQrLink(reference: string): string {
  if (reference.trim() !== reference || !customerReference.test(reference)) throw new Error("Invalid room or Home QR reference");
  // Fragments stay on the device and are excluded from HTTP access logs.
  return `${customerQrOrigin}/app/qr#code=${reference}`;
}

export function readCustomerQrFragment(fragment: string): string | null {
  const match = /^#code=([A-Za-z0-9_-]+)$/.exec(fragment);
  return match && customerReference.test(match[1]) ? match[1] : null;
}

export const customerAppStoreURL = "https://apps.apple.com/app/id6757832245";
