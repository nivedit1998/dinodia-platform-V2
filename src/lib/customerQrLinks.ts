const customerQrOrigin = "https://dinodia-platform-v2.vercel.app";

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

export function customerAppDownloadLink(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.origin === "https://apps.apple.com" && !url.username && !url.password && /^\/(?:[a-z]{2}\/)?app\/(?:[a-z0-9-]+\/)?id6824934386$/i.test(url.pathname) && !url.search && !url.hash) return url.href;
    if (url.origin === "https://testflight.apple.com" && !url.username && !url.password && /^\/join\/[A-Za-z0-9]+$/.test(url.pathname) && !url.search && !url.hash) return url.href;
  } catch { return null; }
  return null;
}
