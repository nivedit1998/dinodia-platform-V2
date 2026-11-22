/**
 * One formatter for the Hub software version, shared by Assigned Work and the
 * Hubs inventory. The Hub reports an internal release number through the signed
 * updater status; this maps the known ones to the customer-facing Dinodia OS
 * name and keeps the internal value available for staff.
 *
 * It is pure text formatting. It never infers a version from an offer, an
 * attempted release or a desired version: only the last version the Hub itself
 * reported (activeReleaseVersion) is passed in.
 */
const KNOWN_OS_VERSIONS: Readonly<Record<string, string>> = {
  '2.0.1': 'Dinodia OS 1.0',
  '2.0.2': 'Dinodia OS 1.0.1',
};

export type HubOsVersionDisplay = {
  /** What staff see. "Unknown" when the Hub has not reported a version. */
  display: string;
  /** The exact value the Hub reported, or null when it has not reported one. */
  internal: string | null;
  /** True when `display` is a mapped Dinodia OS name rather than the raw reported value. */
  mapped: boolean;
  reported: boolean;
};

export function formatHubOsVersion(reported: string | null | undefined): HubOsVersionDisplay {
  const internal = typeof reported === 'string' && reported.trim() ? reported.trim() : null;
  if (!internal) return { display: 'Unknown', internal: null, mapped: false, reported: false };
  const mapped = Object.prototype.hasOwnProperty.call(KNOWN_OS_VERSIONS, internal) ? KNOWN_OS_VERSIONS[internal] : null;
  return { display: mapped ?? internal, internal, mapped: mapped !== null, reported: true };
}
