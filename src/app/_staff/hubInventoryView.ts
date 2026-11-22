/**
 * Plain-language labels and tones for the Hubs inventory. Pure text: no React, no network.
 * Online, sync and update status are three separate signals and never merged into one badge.
 */
import type { Tone } from './portalCore';

export const LIFECYCLE_OPTIONS = [
  { value: 'current', label: 'Current Hubs' },
  { value: 'pending', label: 'Pending / being installed' },
  { value: 'unlinked', label: 'Not linked to a Home' },
  { value: 'replaced', label: 'Replaced' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All lifecycles' },
] as const;

export const ONLINE_OPTIONS = [
  { value: 'all', label: 'Any status' },
  { value: 'online', label: 'Online' },
  { value: 'offline', label: 'Offline' },
  { value: 'never', label: 'Never reported' },
] as const;

export function onlineLabel(state: string): string {
  return state === 'ONLINE' ? 'Online' : state === 'OFFLINE' ? 'Offline' : 'Never reported';
}
export function onlineTone(state: string): Tone {
  return state === 'ONLINE' ? 'success' : state === 'OFFLINE' ? 'danger' : 'neutral';
}

const UPDATE_LABELS: Record<string, string> = {
  NO_REPORT: 'No update report', IDLE: 'No update running', IN_PROGRESS: 'Update in progress',
  COMPLETED: 'Update completed', FAILED: 'Update failed', ROLLED_BACK: 'Update rolled back',
};
const UPDATE_TONES: Record<string, Tone> = {
  NO_REPORT: 'neutral', IDLE: 'neutral', IN_PROGRESS: 'warning', COMPLETED: 'success', FAILED: 'danger', ROLLED_BACK: 'warning',
};
export const updateStatusLabel = (status: string) => UPDATE_LABELS[status] ?? 'No update report';
export const updateStatusTone = (status: string): Tone => UPDATE_TONES[status] ?? 'neutral';

export function lifecycleTone(key: string): Tone {
  return key === 'CURRENT' ? 'success' : key === 'REVOKED' ? 'danger' : key === 'REPLACED' ? 'neutral' : key === 'UNLINKED' ? 'warning' : 'info';
}

export function countLabel(value: number | null | undefined, noun: string, notApplicable = 'Not applicable'): string {
  if (value === null || value === undefined) return notApplicable;
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

/** The only keys carried between the list and a Hub's detail page, so Back returns to the same view. */
export const LIST_KEYS = ['q', 'lifecycle', 'online', 'page'] as const;
export function listQueryFrom(params: { get(name: string): string | null }): string {
  const out = new URLSearchParams();
  for (const key of LIST_KEYS) {
    const value = params.get(key);
    if (value && value.length <= 80 && /^[\w .@:-]*$/.test(value)) out.set(key, value);
  }
  return out.toString();
}
