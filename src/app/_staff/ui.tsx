"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { stateLabel, stateTone, validateReason } from "./portalCore";
import type { Tone } from "./portalCore";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "danger" | "danger-solid" | "ghost";
const VARIANT_CLASS: Record<Variant, string> = {
  primary: "dn-btn dn-btn-primary",
  secondary: "dn-btn",
  danger: "dn-btn dn-btn-danger",
  "danger-solid": "dn-btn dn-btn-danger-solid",
  ghost: "dn-btn dn-btn-ghost",
};

export function Spinner() {
  return <span className="dn-spinner" aria-hidden="true" />;
}

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & { variant?: Variant; small?: boolean; block?: boolean; loading?: boolean; loadingLabel?: string };

/** `loading` keeps the button focusable (aria-disabled) so focus is not lost mid-action. */
export function Button({ variant = "secondary", small, block, loading, loadingLabel, children, type = "button", onClick, disabled, ...rest }: ButtonProps) {
  const inert = Boolean(disabled || loading);
  return <button
    {...rest}
    type={type}
    aria-disabled={inert || undefined}
    aria-busy={loading || undefined}
    disabled={disabled && !loading ? true : undefined}
    onClick={(event) => { if (inert) { event.preventDefault(); return; } onClick?.(event); }}
    className={cx(VARIANT_CLASS[variant], small && "dn-btn-sm", block && "dn-btn-block")}
  >{loading && <Spinner />}{loading && loadingLabel ? loadingLabel : children}</button>;
}

export function LinkButton({ href, variant = "secondary", small, children, external }: { href: string; variant?: Variant; small?: boolean; children: ReactNode; external?: boolean }) {
  const className = cx(VARIANT_CLASS[variant], small && "dn-btn-sm");
  if (external) return <a className={className} href={href} target="_blank" rel="noreferrer">{children}</a>;
  return <Link className={className} href={href as never}>{children}</Link>;
}

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`dn-badge dn-badge-${tone}`}>{children}</span>;
}

export function StateBadge({ state }: { state: string | null | undefined }) {
  return <Badge tone={stateTone(state)}>{stateLabel(state)}</Badge>;
}

export function Notice({ tone = "info", title, children, onDismiss, live }: { tone?: Tone; title?: string; children?: ReactNode; onDismiss?: () => void; live?: "polite" | "assertive" | "off" }) {
  const role = live === "off" ? undefined : tone === "danger" || live === "assertive" ? "alert" : "status";
  return <div className={`dn-notice dn-notice-${tone}`} role={role}>
    <div className="dn-notice-body">{title && <strong>{title}</strong>}{children}</div>
    {onDismiss && <button type="button" className="dn-notice-close" onClick={onDismiss} aria-label="Dismiss message">×</button>}
  </div>;
}

export function Card({ children, attention, label }: { children: ReactNode; attention?: boolean; label?: string }) {
  return <section className={cx("dn-card", attention && "dn-attention")} aria-label={label}>{children}</section>;
}

export function PageHeader({ title, description, actions, back, eyebrow }: { title: string; description?: ReactNode; actions?: ReactNode; back?: { href: string; label: string }; eyebrow?: string }) {
  return <header className="dn-page-head">
    <div>
      {back && <Link className="dn-back" href={back.href as never}>← {back.label}</Link>}
      {eyebrow && <p className="dn-eyebrow" style={{ margin: "0 0 6px" }}>{eyebrow}</p>}
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </div>
    {actions && <div className="dn-row">{actions}</div>}
  </header>;
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="dn-empty"><h2>{title}</h2>{children && <p>{children}</p>}{action && <div style={{ marginTop: 16 }} className="dn-row" >{action}</div>}</div>;
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return <div className="dn-stack" aria-hidden="true">{Array.from({ length: lines }, (_, index) => <div key={index} className="dn-skeleton" style={{ height: index === 0 ? 24 : 54 }} />)}</div>;
}

export function KeyValues({ items }: { items: Array<{ label: string; value: ReactNode }> }) {
  return <dl className="dn-kv">{items.map((item) => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>;
}

type FieldBase = { label: string; hint?: string; error?: string | null; required?: boolean };

export function TextField({ label, hint, error, required, ...rest }: FieldBase & Omit<React.InputHTMLAttributes<HTMLInputElement>, "className" | "id">) {
  const id = useId();
  return <div className="dn-field">
    <label htmlFor={id}>{label}{required ? <span className="dn-sr"> (required)</span> : null}</label>
    <input {...rest} id={id} required={required} className="dn-input" aria-invalid={error ? true : undefined} aria-describedby={[hint ? `${id}-hint` : "", error ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined} />
    {hint && <span className="dn-hint" id={`${id}-hint`}>{hint}</span>}
    {error && <span className="dn-error-text" id={`${id}-err`}>{error}</span>}
  </div>;
}

export function TextAreaField({ label, hint, error, required, ...rest }: FieldBase & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "className" | "id">) {
  const id = useId();
  return <div className="dn-field">
    <label htmlFor={id}>{label}{required ? <span className="dn-sr"> (required)</span> : null}</label>
    <textarea {...rest} id={id} required={required} className="dn-textarea" aria-invalid={error ? true : undefined} aria-describedby={[hint ? `${id}-hint` : "", error ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined} />
    {hint && <span className="dn-hint" id={`${id}-hint`}>{hint}</span>}
    {error && <span className="dn-error-text" id={`${id}-err`}>{error}</span>}
  </div>;
}

export function SelectField({ label, hint, error, required, children, ...rest }: FieldBase & Omit<React.SelectHTMLAttributes<HTMLSelectElement>, "className" | "id"> & { children: ReactNode }) {
  const id = useId();
  return <div className="dn-field">
    <label htmlFor={id}>{label}{required ? <span className="dn-sr"> (required)</span> : null}</label>
    <select {...rest} id={id} required={required} className="dn-select" aria-invalid={error ? true : undefined} aria-describedby={[hint ? `${id}-hint` : "", error ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined}>{children}</select>
    {hint && <span className="dn-hint" id={`${id}-hint`}>{hint}</span>}
    {error && <span className="dn-error-text" id={`${id}-err`}>{error}</span>}
  </div>;
}

export function Checkbox({ label, checked, onChange }: { label: ReactNode; checked: boolean; onChange: (next: boolean) => void }) {
  return <label className="dn-check"><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} /><span>{label}</span></label>;
}

export function FilterChips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string; count?: number }>; onChange: (next: T) => void }) {
  return <div role="group" aria-label={label} className="dn-seg">{options.map((option) => <button key={option.value} type="button" className="dn-chip" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}{typeof option.count === "number" && <span className="dn-count">{option.count}</span>}</button>)}</div>;
}

/**
 * A modal built on the native <dialog>: the browser traps focus, closes on
 * Escape and returns focus to the control that opened it.
 */
export function Dialog({ open, title, onClose, children, dismissible = true, describedBy }: { open: boolean; title: string; onClose: () => void; children: ReactNode; dismissible?: boolean; describedBy?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return <dialog
    ref={ref}
    className="dn-dialog"
    aria-labelledby={titleId}
    aria-describedby={describedBy}
    onCancel={(event) => { event.preventDefault(); if (dismissible) onClose(); }}
    onClose={() => { if (open && dismissible) onClose(); }}
  >{open && <div className="dn-dialog-inner"><h2 id={titleId}>{title}</h2>{children}</div>}</dialog>;
}

export type ConfirmRequest = { title: string; body: ReactNode; confirmLabel: string; destructive?: boolean; reasonLabel?: string; reasonHint?: string };

export function ConfirmDialog({ request, busy, onCancel, onConfirm }: { request: ConfirmRequest | null; busy?: boolean; onCancel: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  const [touched, setTouched] = useState(false);
  const bodyId = useId();
  const reasonError = request?.reasonLabel && touched ? validateReason(reason) : null;
  function reset() { setReason(""); setTouched(false); }
  function cancel() { reset(); onCancel(); }
  return <Dialog open={Boolean(request)} title={request?.title ?? ""} onClose={cancel} describedBy={bodyId} dismissible={!busy}>
    {request && <form onSubmit={(event) => {
      event.preventDefault();
      if (request.reasonLabel) { setTouched(true); if (validateReason(reason)) return; }
      const value = reason.normalize("NFC").trim();
      reset();
      onConfirm(value);
    }} className="dn-stack">
      <div id={bodyId} className="dn-sub" style={{ margin: 0 }}>{request.body}</div>
      {request.reasonLabel && <TextAreaField label={request.reasonLabel} hint={request.reasonHint} value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} error={reasonError} autoFocus />}
      <div className="dn-dialog-actions">
        {/* Safe default: destructive or reason-bearing dialogs focus the harmless choice; plain confirmations focus the action. */}
        <Button onClick={cancel} disabled={busy} autoFocus={Boolean(request.destructive)}>Keep as is</Button>
        <Button type="submit" variant={request.destructive ? "danger-solid" : "primary"} loading={busy} autoFocus={!request.destructive && !request.reasonLabel}>{request.confirmLabel}</Button>
      </div>
    </form>}
  </Dialog>;
}
