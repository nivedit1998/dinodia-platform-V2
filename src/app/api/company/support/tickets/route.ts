import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { viewHomePanels } from '@/lib/homePanelReport';
import { authErrorResponse, requireEmployee } from '@/lib/stage1Auth';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const employee = await requireEmployee(request, ['CXO', 'SENIOR_OPERATIONS_MANAGER', 'INSTALLER', 'SENIOR_CUSTOMER_SUPPORT']);
    const tickets = await prisma.supportTicket.findMany({
      where: { assignedEmployeeId: employee.id, status: 'OPEN' },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: { id: true, publicReference: true, category: true, status: true, homeId: true, description: true },
    });
    const accessRequests = await prisma.supportAccessRequest.findMany({ where: { ticketId: { in: tickets.map((ticket) => ticket.id) } }, orderBy: { createdAt: 'desc' }, take: 500, select: { id: true, ticketId: true, status: true, requestedScope: true, createdAt: true } });
    const requestsByTicket = new Map<string, typeof accessRequests>();
    for (const requestRow of accessRequests) requestsByTicket.set(requestRow.ticketId, [...(requestsByTicket.get(requestRow.ticketId) || []), requestRow]);
    // Only the Homes of this employee's own open tickets, and only the Hub each Home uses now.
    const homes = await prisma.home.findMany({ where: { id: { in: [...new Set(tickets.flatMap((ticket) => ticket.homeId ?? []))] } }, select: { id: true,
      activeHubInstallation: { select: { homeId: true, capabilitySummary: true, lastSeenAt: true, lifecycleStatus: true, cleanupState: true, manufacturingIdentity: { select: { identityGeneration: true } } } } } });
    const now = Date.now();
    const panelsByHome = new Map(homes.map(({ id, activeHubInstallation: hub }) => [id, hub && hub.homeId === id
      ? viewHomePanels({ ...hub, identityGeneration: hub.manufacturingIdentity.identityGeneration }, now, true) : null]));
    return NextResponse.json({ ok: true, employeeRole: employee.role,
      tickets: tickets.map((ticket) => ({ ...ticket, accessRequests: requestsByTicket.get(ticket.id) || [], homePanels: (ticket.homeId && panelsByHome.get(ticket.homeId)) || null })) },
    { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) { return authErrorResponse(error); }
}
