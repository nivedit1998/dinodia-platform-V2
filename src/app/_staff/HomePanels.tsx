import { Badge } from "./ui";
import { formatDateTime, formatRelative } from "./portalCore";
import type { HomePanelView } from "../../lib/homePanelReport";
import { noPanelsText, panelLinkLabel, panelLinkTone, panelSoftwareLabel } from "./homePanelView";

/** One line or card per Home Panel. `compact` is for the Hubs list: version and status only. */
export function HomePanels({ view, now, compact = false }: { view: HomePanelView | null | undefined; now: number; compact?: boolean }) {
  const nothing = noPanelsText(view);
  if (nothing || !view) return <span className="dn-sub">{nothing}</span>;
  return <div className="dn-stack" style={{ gap: compact ? 8 : 12 }}>
    {view.panels.map((panel, index) => <div key={index}>
      {!compact && <strong>{panel.name}</strong>}
      <div className="dn-row" style={{ gap: 8, flexWrap: "wrap" }}>
        {panel.version && (compact ? <strong>{panel.version}</strong> : <span>Version {panel.version}</span>)}
        <Badge tone={panelLinkTone(panel, view.lastKnown)}>{panelLinkLabel(panel)}</Badge>
      </div>
      <div className="dn-sub">{panelSoftwareLabel(panel, view.lastKnown)}</div>
      {(!compact || panel.link === "offline") && <div className="dn-sub">Last seen: {panel.lastSeenAt
        ? <><time dateTime={panel.lastSeenAt}>{formatDateTime(panel.lastSeenAt)}</time> ({formatRelative(panel.lastSeenAt, now)})</> : "not recorded"}</div>}
    </div>)}
    {view.lastKnown && <span className="dn-sub">Last reported; the Hub is not checking in.</span>}
  </div>;
}
