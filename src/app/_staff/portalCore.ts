/**
 * Pure helpers shared by the Company Portal screens. Nothing in this file
 * touches the DOM, React or the network so it can be unit-tested directly.
 */

export type StaffRole = 'CXO' | 'SENIOR_OPERATIONS_MANAGER' | 'INSTALLER' | 'SENIOR_CUSTOMER_SUPPORT' | string;

export const PRIVILEGED_ROLES: readonly string[] = ['CXO', 'SENIOR_OPERATIONS_MANAGER'];

export function isPrivileged(role: string | null | undefined): boolean {
  return Boolean(role && PRIVILEGED_ROLES.includes(role));
}

const ROLE_LABELS: Record<string, string> = {
  CXO: 'Executive',
  SENIOR_OPERATIONS_MANAGER: 'Operations manager',
  INSTALLER: 'Installer',
  SENIOR_CUSTOMER_SUPPORT: 'Customer support',
};

export function roleLabel(role: string | null | undefined): string {
  if (!role) return 'Staff';
  return ROLE_LABELS[role] ?? titleCase(role);
}

export function titleCase(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

/**
 * Only same-site Company Portal paths may be used as a post-sign-in
 * destination. Anything else (absolute URLs, protocol-relative URLs,
 * backslash tricks, other app areas, the login page itself) falls back.
 */
export function safeNextPath(raw: string | null | undefined, fallback = '/installer'): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim();
  if (!value || value.length > 600) return fallback;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return fallback;
  let url: URL;
  try { url = new URL(value, 'https://portal.invalid'); } catch { return fallback; }
  if (url.origin !== 'https://portal.invalid') return fallback;
  const path = url.pathname;
  const allowed = path === '/installer' || path.startsWith('/installer/') || path === '/company/support' || path.startsWith('/company/support/');
  if (!allowed) return fallback;
  return `${path}${url.search}`;
}

export function loginPathFor(currentPath: string, reason?: 'expired' | 'signed-out'): string {
  const params = new URLSearchParams();
  const next = safeNextPath(currentPath, '');
  if (next) params.set('next', next);
  if (reason) params.set('reason', reason);
  const query = params.toString();
  return `/company/login${query ? `?${query}` : ''}`;
}

export type FailureKind = 'reauth' | 'ended' | 'forbidden' | 'conflict' | 'validation' | 'rate-limited' | 'not-found' | 'unavailable' | 'server' | 'network';

export function classifyFailure(status: number, errorCode: string | null | undefined): FailureKind {
  if (status === 0) return 'network';
  if (errorCode === 'recent_authentication_required') return 'reauth';
  if (status === 401) return 'ended';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 409 || status === 412) return 'conflict';
  if (status === 429) return 'rate-limited';
  if (status === 503 || status === 502 || status === 504) return 'unavailable';
  if (status >= 500) return 'server';
  if (status >= 400) return 'validation';
  return 'server';
}

/** The API returns either `{ error: "text" }` or `{ error: { message } }`. */
export function readApiError(body: unknown): { message: string; code: string | null } {
  if (!body || typeof body !== 'object') return { message: '', code: null };
  const record = body as Record<string, unknown>;
  const code = typeof record.errorCode === 'string' ? record.errorCode : typeof (record.error as Record<string, unknown> | undefined)?.code === 'string' ? String((record.error as Record<string, unknown>).code) : null;
  if (typeof record.error === 'string') return { message: record.error, code };
  if (record.error && typeof record.error === 'object' && typeof (record.error as Record<string, unknown>).message === 'string') return { message: String((record.error as Record<string, unknown>).message), code };
  return { message: '', code };
}

const CODE_MESSAGES: Record<string, string> = {
  recent_authentication_required: 'For safety, confirm your password again before making this change.',
  employee_session_invalid: 'Your sign-in has ended. Sign in again to continue.',
  employee_session_revoked: 'Your sign-in was ended. Sign in again to continue.',
  employee_revoked: 'This staff account is no longer active. Contact an administrator.',
  employee_role_denied: 'Your role does not allow this action.',
  employee_credentials_invalid: 'That email and password do not match an active staff account.',
  internal_error: 'Something went wrong on our side. Nothing was confirmed; check the current status before trying again.',
};

/** A message safe to show to staff. Never exposes a raw status code or stack. */
export function friendlyMessage(kind: FailureKind, serverMessage: string, errorCode: string | null, fallback: string): string {
  if (errorCode && CODE_MESSAGES[errorCode] && (kind === 'reauth' || kind === 'ended' || kind === 'forbidden' || kind === 'server')) return CODE_MESSAGES[errorCode];
  switch (kind) {
    case 'network': return 'We could not reach Dinodia. Check your connection. Nothing was confirmed.';
    case 'rate-limited': return serverMessage || 'Too many attempts. Wait a few minutes and try again.';
    case 'unavailable': return serverMessage || 'This service is temporarily unavailable. Try again shortly.';
    case 'server': return CODE_MESSAGES.internal_error;
    case 'ended': return CODE_MESSAGES.employee_session_invalid;
    default: return serverMessage || fallback;
  }
}

export function formatRemaining(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

export function formatDateTime(value: string | number | Date | null | undefined, empty = 'Not recorded'): string {
  if (value === null || value === undefined || value === '') return empty;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return empty;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function formatRelative(value: string | null | undefined, now = Date.now(), empty = 'Never'): string {
  if (!value) return empty;
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return empty;
  const diff = Math.max(0, Math.round((now - then) / 1000));
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  return `${Math.floor(diff / 86400)} d ago`;
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const STATE_LABELS: Record<string, string> = {
  ASSIGNED: 'Ready to start',
  IN_PROGRESS: 'In progress',
  REOPENED: 'Reopened',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  SUBMITTED: 'New request',
  REQUESTED: 'Requested',
  IN_PRODUCTION: 'In production',
  DISPATCHED: 'Dispatched',
};

const STATE_TONES: Record<string, Tone> = {
  ASSIGNED: 'info',
  IN_PROGRESS: 'warning',
  REOPENED: 'warning',
  COMPLETED: 'success',
  CANCELLED: 'neutral',
  SUBMITTED: 'info',
  REQUESTED: 'info',
  IN_PRODUCTION: 'warning',
  DISPATCHED: 'info',
};

export function stateLabel(state: string | null | undefined): string {
  if (!state) return 'Unknown';
  return STATE_LABELS[state] ?? titleCase(state);
}

export function stateTone(state: string | null | undefined): Tone {
  return (state && STATE_TONES[state]) || 'neutral';
}

const KIND_LABELS: Record<string, string> = {
  INITIAL_HUB_INSTALLATION: 'First hub installation',
  PERMANENT_DEVICE_INSTALLATION: 'Permanent device installation',
  PHYSICAL_CONFIGURATION: 'Physical configuration',
};

export function kindLabel(kind: string | null | undefined): string {
  if (!kind) return 'Work item';
  return KIND_LABELS[kind] ?? titleCase(kind);
}

/** Next sensible step shown on a work card. Pure so it can be tested. */
export type WorkLike = {
  homeId: string | null;
  hubInstallationId: string | null;
  state: string;
  hubInstallation?: { secureVerified: boolean; reachability: 'RECENT' | 'STALE'; localUrl: string | null; localState: 'CURRENT' | 'STALE'; remoteAccess?: { state: string; retryAvailableLocally: boolean } | null } | null;
};

/** A job needs attention when its next step is a warning, or the hub has gone quiet. */
export function needsAttention(work: WorkLike): boolean {
  return nextStepFor(work).tone === 'warning' || work.hubInstallation?.reachability === 'STALE';
}

export type NextStep = { tone: Tone; headline: string; detail: string };

export function nextStepFor(work: WorkLike): NextStep {
  if (!work.hubInstallationId || !work.homeId) {
    return { tone: 'info', headline: 'Provision the hub', detail: 'Approve provisioning with the pairing code from the hub setup screen.' };
  }
  const hub = work.hubInstallation;
  if (!hub) return { tone: 'neutral', headline: 'Hub details are not available yet', detail: 'Refresh in a moment. If this stays, ask an operations manager to check the pairing.' };
  const remote = hub.remoteAccess?.state;
  if ((remote === 'RECONNECTING' || remote === 'RECONNECT_REQUIRED') && hub.remoteAccess?.retryAvailableLocally && hub.localUrl) {
    return { tone: 'warning', headline: 'Remote access needs recovery', detail: 'You are on the Home network: retry recovery from here.' };
  }
  if (remote === 'RECONNECTING' || remote === 'RECONNECT_REQUIRED') {
    return { tone: 'warning', headline: 'Remote access needs recovery', detail: 'Recovery needs someone on the Home network with an assigned-staff session.' };
  }
  if (!hub.secureVerified) {
    return { tone: 'info', headline: 'Reserve the secure endpoint', detail: 'The hub has no verified secure address yet. Reserve it, then finish setup in Dinodia OS.' };
  }
  if (hub.reachability === 'STALE') {
    return { tone: 'warning', headline: 'The hub has not checked in recently', detail: 'Opening it may fail. Check power and network at the Home, then refresh.' };
  }
  return { tone: 'success', headline: 'Ready to work', detail: 'Open the secure Dinodia OS session to continue.' };
}

export type PlaqueStatus = 'REQUESTED' | 'IN_PRODUCTION' | 'DISPATCHED' | 'COMPLETED' | 'CANCELLED';

export type PlaqueAction = { action: 'START_PRODUCTION' | 'DISPATCH' | 'COMPLETE' | 'CANCEL'; label: string; primary: boolean; needsReason: boolean; blockedByHold: boolean; confirm: string };

/** Which transitions are offered for a plaque order in each status. */
export function plaqueActionsFor(status: string): PlaqueAction[] {
  switch (status) {
    case 'REQUESTED': return [
      { action: 'START_PRODUCTION', label: 'Start production', primary: true, needsReason: false, blockedByHold: true, confirm: 'Start production? Any missing room codes are issued now.' },
      { action: 'CANCEL', label: 'Cancel request', primary: false, needsReason: true, blockedByHold: false, confirm: 'Cancel this request?' },
    ];
    case 'IN_PRODUCTION': return [
      { action: 'DISPATCH', label: 'Mark dispatched', primary: true, needsReason: false, blockedByHold: true, confirm: 'Confirm these plaques have actually been dispatched.' },
      { action: 'CANCEL', label: 'Cancel order', primary: false, needsReason: true, blockedByHold: false, confirm: 'Close this order as cancelled? Goods may already exist; this does not recall them or revoke room QR codes.' },
    ];
    case 'DISPATCHED': return [
      { action: 'COMPLETE', label: 'Mark completed', primary: true, needsReason: false, blockedByHold: true, confirm: 'Confirm this physical order is complete.' },
      { action: 'CANCEL', label: 'Cancel order', primary: false, needsReason: true, blockedByHold: false, confirm: 'Close this order as cancelled? Goods may already have been dispatched; this does not recall them or revoke room QR codes.' },
    ];
    default: return [];
  }
}

export function canPrintPlaques(status: string): boolean {
  return status === 'IN_PRODUCTION' || status === 'DISPATCHED' || status === 'COMPLETED';
}

/** 1–500 characters, no control characters. Returns an error string or null. */
export function validateReason(value: string): string | null {
  const normalized = value.normalize('NFC').trim();
  if (!normalized) return 'Enter a reason.';
  if (normalized.length > 500) return 'Keep the reason to 500 characters or fewer.';
  if (/[\u0000-\u001f\u007f]/u.test(normalized)) return 'Remove special control characters from the reason.';
  return null;
}
