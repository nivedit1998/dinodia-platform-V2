'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useStaff } from '../../_staff/StaffProvider';
import { useQueryState } from '../../_staff/useQueryState';
import { Badge, Button, Card, ConfirmDialog, EmptyState, FilterChips, Notice, PageHeader, Skeleton } from '../../_staff/ui';
import type { ConfirmRequest } from '../../_staff/ui';
import { canPrintPlaques, formatDateTime, plaqueActionsFor } from '../../_staff/portalCore';
import type { PlaqueAction, Tone } from '../../_staff/portalCore';

type Item = { areaId: string; roomLabel: string; roomLabelSnapshot: string; kind: string; areaActive: boolean; generation: number | null };
type Order = { id: string; reference: string; homeId: string; status: string; revision: number; notes: string; items: Item[]; address?: string; blockedReason?: string | null; createdAt: string };
type Plaque = { areaId: string; roomLabel: string; roomLabelSnapshot: string; image: string; generation: number };
type Msg = { tone: Tone; text: string };

const LABELS: Record<string, string> = { REQUESTED: 'Requested', IN_PRODUCTION: 'In production', DISPATCHED: 'Dispatched', COMPLETED: 'Completed', CANCELLED: 'Cancelled' };
const TONES: Record<string, Tone> = { REQUESTED: 'info', IN_PRODUCTION: 'warning', DISPATCHED: 'info', COMPLETED: 'success', CANCELLED: 'neutral' };
const DONE: Record<string, string> = { START_PRODUCTION: 'is now in production', DISPATCH: 'is marked as dispatched', COMPLETE: 'is marked as completed', CANCEL: 'was cancelled' };
const FILTERS = [{ value: 'REQUESTED', label: 'Requested' }, { value: 'IN_PRODUCTION', label: 'In production' }, { value: 'DISPATCHED', label: 'Dispatched' }, { value: 'COMPLETED', label: 'Completed' }, { value: 'CANCELLED', label: 'Cancelled' }, { value: 'ALL', label: 'All' }];

export default function RoomPlaqueRequestsClient() {
  const { call, announce } = useStaff();
  const [orders, setOrders] = useState<Order[]>([]);
  const [order, setOrder] = useState<Order | null>(null);
  const [plaques, setPlaques] = useState<Plaque[]>([]);
  const [filter, setFilter] = useQueryState('status', 'REQUESTED');
  const [selected, setSelected] = useQueryState('order', '');
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<Msg | null>(null);
  const [confirm, setConfirm] = useState<(ConfirmRequest & { run: (reason: string) => Promise<void> }) | null>(null);
  const keys = useRef(new Map<string, string>());
  const printing = useRef(false);
  const orderRef = useRef<HTMLDivElement>(null);

  const loadList = useCallback(async (after: string | null = null) => {
    setLoading(true); setError('');
    const query = new URLSearchParams({ ...(filter !== 'ALL' ? { status: filter } : {}), ...(after ? { after } : {}) });
    const result = await call<{ requests?: Order[]; nextCursor?: string | null }>(`/api/company/room-plaque-requests?${query}`, undefined, { fallback: 'The plaque requests could not be loaded.' });
    setLoading(false);
    if (!result.ok) { setError(result.message); return; }
    const next = result.body.requests ?? [];
    setOrders((old) => after ? [...old, ...next] : next);
    setCursor(result.body.nextCursor ?? null);
  }, [call, filter]);

  // The list follows the chosen status; there is no background polling.
  // Initial data load: state is set after the awaited request, not synchronously.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadList(); }, [loadList]);

  const loadDetail = useCallback(async (id: string) => {
    setPlaques([]); setBusy('detail'); setError('');
    const result = await call<{ request?: Order }>(`/api/company/room-plaque-requests/${encodeURIComponent(id)}`, undefined, { fallback: 'The request could not be opened.' });
    setBusy(null);
    if (!result.ok || !result.body.request) { setError(result.message || 'The request could not be opened.'); setOrder(null); return; }
    setOrder(result.body.request);
  }, [call]);

  // Initial data load: state is set after the awaited request, not synchronously.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (selected) void loadDetail(selected); else setOrder(null); }, [selected, loadDetail]);

  useEffect(() => {
    const clearWhenHidden = () => { if (document.hidden && !printing.current) setPlaques([]); };
    const afterPrint = () => { printing.current = false; setPlaques([]); };
    document.addEventListener('visibilitychange', clearWhenHidden);
    window.addEventListener('afterprint', afterPrint);
    window.addEventListener('pagehide', afterPrint);
    return () => { document.removeEventListener('visibilitychange', clearWhenHidden); window.removeEventListener('afterprint', afterPrint); window.removeEventListener('pagehide', afterPrint); };
  }, []);

  function transition(action: PlaqueAction) {
    if (!order) return;
    const current = order;
    setConfirm({
      title: action.label + '?',
      body: <>{action.confirm}{current.blockedReason && action.blockedByHold ? <> This order is on hold, so it cannot proceed.</> : null}</>,
      confirmLabel: action.label,
      destructive: action.action === 'CANCEL',
      ...(action.needsReason ? { reasonLabel: 'Why is it being cancelled?', reasonHint: 'Up to 500 characters. Do not include personal details or QR codes.' } : {}),
      run: async (reason) => {
        const identity = `${current.id}:${current.revision}:${action.action}:${reason}`;
        if (!keys.current.has(identity)) keys.current.set(identity, crypto.randomUUID());
        setBusy(action.action); setError(''); setNotice(null); setPlaques([]);
        const result = await call(`/api/company/room-plaque-requests/${encodeURIComponent(current.id)}/transition`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': keys.current.get(identity)! },
          body: JSON.stringify({ action: action.action, expectedRevision: current.revision, ...(action.needsReason ? { reason } : {}) }),
        }, { fallback: 'The change was not accepted.' });
        if (!result.ok) {
          setBusy(null);
          if (result.kind === 'conflict') { await loadDetail(current.id); await loadList(); setNotice({ tone: 'warning', text: 'This order changed since you opened it. It has been reloaded; check its current status.' }); return; }
          setError(result.kind === 'network' ? 'We could not confirm whether the change was saved. Press the same button again to check; it will not be applied twice.' : result.message);
          return;
        }
        keys.current.delete(identity);
        await loadDetail(current.id); await loadList();
        const text = `${current.reference} ${DONE[action.action] ?? 'updated'}.`;
        setNotice({ tone: 'success', text }); announce(text);
        setBusy(null);
      },
    });
  }

  async function preparePrint() {
    if (!order) return;
    setBusy('print'); setError(''); setPlaques([]);
    const result = await call<{ plaques?: Plaque[] }>(`/api/company/room-plaque-requests/${encodeURIComponent(order.id)}/print`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: order.revision }),
    }, { fallback: 'The plaque sheet could not be prepared.' });
    setBusy(null);
    if (!result.ok) { setError(result.kind === 'conflict' ? 'This order changed. Reopen it and prepare the sheet again.' : result.message); return; }
    setPlaques(result.body.plaques ?? []);
    announce('Plaque sheet ready to print');
  }

  const actions = order ? plaqueActionsFor(order.status) : [];

  return <>
    <div className="plaque-controls">
      <PageHeader title="Room plaque orders" description="Fulfil printed room QR plaques: start production, print the sheet, dispatch, then complete. QR images stay in this page only and are cleared when you leave it." actions={<Button onClick={() => { void loadList(); if (selected) void loadDetail(selected); }}>Refresh</Button>} />
      <div style={{ marginBottom: 14 }}><FilterChips label="Order status" value={filter} onChange={(next) => { setSelected(''); setPlaques([]); setFilter(next); }} options={FILTERS} /></div>
      {notice && <div style={{ marginBottom: 14 }}><Notice tone={notice.tone} onDismiss={() => setNotice(null)}>{notice.text}</Notice></div>}
      {error && <div style={{ marginBottom: 14 }}><Notice tone="danger">{error}</Notice></div>}
      <div className="dn-split">
        <div>
          {loading && orders.length === 0 ? <Skeleton lines={4} /> : orders.length === 0 ? <EmptyState title="No orders here">{filter === 'REQUESTED' ? 'No new plaque requests are waiting.' : 'Nothing has this status.'}</EmptyState>
            : <ul className="dn-list" aria-label="Plaque orders">{orders.map((row) => <li key={row.id}>
              <button type="button" className="dn-item dn-item-link" style={{ width: '100%', textAlign: 'left', cursor: 'pointer', borderColor: selected === row.id ? 'var(--accent)' : undefined, minHeight: 44 }} aria-current={selected === row.id ? 'true' : undefined} onClick={() => { setSelected(row.id); window.setTimeout(() => orderRef.current?.focus(), 0); }}>
                <span className="dn-row-between"><strong>{row.reference}</strong><Badge tone={TONES[row.status] ?? 'neutral'}>{LABELS[row.status] ?? row.status}</Badge></span>
                <span className="dn-sub" style={{ display: 'block' }}>{row.items.map((item) => item.roomLabel).join(', ') || 'No rooms'}</span>
                <span className="dn-hint">{formatDateTime(row.createdAt)}{row.blockedReason ? ' · On hold' : ''}</span>
              </button></li>)}</ul>}
          {cursor && <div style={{ marginTop: 12 }}><Button loading={loading} loadingLabel="Loading…" onClick={() => void loadList(cursor)}>Load more</Button></div>}
        </div>
        <div ref={orderRef} tabIndex={-1} style={{ outline: 'none' }}>
          {!selected ? <EmptyState title="Choose an order">Pick an order on the left to see its rooms, any hold, and what you can do next.</EmptyState>
            : busy === 'detail' && !order ? <Skeleton lines={3} />
            : order && <Card label="Plaque order details">
              <div className="dn-row-between"><div><p className="dn-ref" style={{ margin: 0 }}>{order.reference}</p><h2 style={{ marginTop: 4 }}>{LABELS[order.status] ?? order.status}</h2></div><Badge tone={TONES[order.status] ?? 'neutral'}>{LABELS[order.status] ?? order.status}</Badge></div>
              <p className="dn-sub">Ship to: {order.address || 'Fulfilment address is still needed'}</p>
              {order.blockedReason && actions.length > 0 && <div style={{ marginTop: 12 }}><Notice tone="warning" title="This order is on hold">{order.blockedReason} Production, dispatch and completion are unavailable until it is resolved. You can still cancel with a reason.</Notice></div>}
              {order.notes && <p style={{ fontSize: 14 }}>{order.notes}</p>}
              <h3 style={{ marginTop: 14 }}>Rooms in this order</h3>
              <ul className="dn-list" style={{ marginTop: 8 }}>{order.items.map((item) => <li key={item.areaId} className="dn-item">{item.roomLabel} · {item.kind === 'FIRST_ISSUE' ? 'first plaque' : 'replacement copy'}{item.roomLabel !== item.roomLabelSnapshot ? ' · renamed since requested' : ''}{!item.areaActive ? ' · room no longer active' : ''}</li>)}</ul>
              <div className="dn-row" style={{ marginTop: 16 }}>
                {actions.map((action) => <Button key={action.action} variant={action.action === 'CANCEL' ? 'danger' : action.primary ? 'primary' : 'secondary'} disabled={action.blockedByHold && Boolean(order.blockedReason)} loading={busy === action.action} loadingLabel="Working…" onClick={() => transition(action)}>{action.label}</Button>)}
                {canPrintPlaques(order.status) && <Button disabled={Boolean(order.blockedReason)} loading={busy === 'print'} loadingLabel="Preparing…" onClick={() => void preparePrint()}>Prepare plaque sheet</Button>}
                {actions.length === 0 && !canPrintPlaques(order.status) && <span className="dn-hint">This order is closed. No further action is available.</span>}
              </div>
              {!!plaques.length && <div className="dn-sensitive" style={{ marginTop: 16 }}><p style={{ margin: 0, fontWeight: 600 }}>Plaque sheet ready ({plaques.length})</p><p className="dn-sub">These QR codes are live. Print them now, then close the sheet. They are not stored or shown again.</p><div className="dn-row" style={{ marginTop: 10 }}><Button variant="primary" onClick={() => { printing.current = true; window.print(); }}>Print plaque sheet</Button><Button onClick={() => setPlaques([])}>Close sheet</Button></div></div>}
            </Card>}
        </div>
      </div>
    </div>
    <section className="plaque-sheet" aria-label="Printable room plaques">{plaques.map((plaque) => <article className="plaque" key={plaque.areaId}>
      <p>Dinodia Smart Living</p><h2>{plaque.roomLabel}</h2>
      {/* A local, authenticated PNG is required to preserve QR module sharpness. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={plaque.image} alt={`Room access QR for ${plaque.roomLabel}`} width={320} height={320} />
      <p>Scan to request access to this room.</p><p>Homeowner approval is required.</p><small>{order?.reference} · generation {plaque.generation}</small>
    </article>)}</section>
    <ConfirmDialog request={confirm} onCancel={() => setConfirm(null)} onConfirm={(reason) => { const run = confirm?.run; setConfirm(null); void run?.(reason); }} />
    <style>{`.plaque-sheet{display:flex;flex-wrap:wrap;gap:24px;margin-top:24px}.plaque{background:white;color:black;text-align:center;border:1px solid #777;padding:20px;break-inside:avoid;max-width:100%}.plaque h2{font-size:20px;font-weight:600}.plaque img{width:160px;height:160px;max-width:100%;image-rendering:pixelated;margin:auto}.plaque p{margin:6px 0}@media print{body *{visibility:hidden}.plaque-sheet,.plaque-sheet *{visibility:visible}.plaque-sheet{position:absolute;left:0;top:0;margin:0;gap:8mm}.plaque{width:75mm;padding:5mm}.plaque img{width:40mm;height:40mm}.plaque-controls{display:none!important}}`}</style>
  </>;
}
