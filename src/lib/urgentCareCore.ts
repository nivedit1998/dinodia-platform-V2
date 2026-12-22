export function compareHubPriority(left: { state: string; reference: string }, right: { state: string; reference: string }) {
  const priority = (state: string) => state === 'OFFLINE' ? 0 : state === 'ONLINE' ? 2 : 1;
  return priority(left.state) - priority(right.state) || left.reference.localeCompare(right.reference, undefined, { numeric: true });
}

export function summarizeDevices(devices: readonly { state: string; battery: number | null }[]) {
  const online = devices.filter(device => device.state === 'ONLINE').length;
  const offline = devices.filter(device => device.state === 'OFFLINE').length;
  return {
    total: devices.length, online, offline, unknown: devices.length - online - offline,
    lowBattery: devices.filter(device => device.battery !== null && device.battery < 30).length,
  };
}

export function batteryPercentage(summary: unknown): number | null {
  const value = (summary as { batteryReading?: { percent?: unknown } } | null)?.batteryReading?.percent;
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : null;
}


export function batteryReportedAt(summary: unknown): string | null {
  if (batteryPercentage(summary) === null) return null;
  const time = (summary as { batteryReading?: { observedAt?: unknown } })?.batteryReading?.observedAt;
  return typeof time === 'string' && Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : null;
}
