/** Plain words for the Home Panels a Hub reports. Pure text: no React, no network. */
import type { Tone } from './portalCore';
import type { HomePanelView } from '../../lib/homePanelReport';

type Panel = HomePanelView['panels'][number];

export function panelLinkLabel(panel: Pick<Panel, 'link'>): string {
  return panel.link === 'connected' ? 'Online' : panel.link === 'reconnecting' ? 'Reconnecting' : 'Offline';
}
export function panelLinkTone(panel: Pick<Panel, 'link'>, lastKnown: boolean): Tone {
  return lastKnown ? 'neutral' : panel.link === 'connected' ? 'success' : panel.link === 'reconnecting' ? 'info' : 'warning';
}
export function panelSoftwareLabel(panel: Pick<Panel, 'software' | 'carriedVersion'>, lastKnown = false): string {
  switch (panel.software) {
    case 'UP_TO_DATE': return 'Up to date';
    case 'UPDATE_WAITING': return `Update ${lastKnown ? 'was ' : ''}waiting: ${panel.carriedVersion}`;
    case 'NEWER': return `Newer than the Hub carries (${panel.carriedVersion})`;
    case 'NOT_COMPARED': return 'The Hub carries no panel software';
    default: return 'Version not reported';
  }
}
/** What to say instead of a list, or null when there are panels to show. */
export function noPanelsText(view: HomePanelView | null | undefined): string | null {
  if (!view || view.report === 'NOT_REPORTED') return 'Not reported';
  if (view.report === 'NOT_APPLICABLE') return 'Not applicable';
  if (view.report === 'UNREADABLE') return 'Report could not be read';
  return view.panels.length ? null : 'None';
}
