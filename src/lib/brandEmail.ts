/**
 * The one Dinodia Smart Living email design. Every email the company sends is drawn here, so colours, type, logo and
 * spacing stay the same everywhere. Pure (no network, no database). Every value is escaped; callers pass plain text.
 *
 * The website carries a compiled copy (dinodia-smart-living-site/netlify/lib/brand-email.js). Change this file first,
 * then regenerate the copy. The written guide is the Notion page "Dinodia Smart Living Theme".
 */
export const BRAND = {
  ink: '#17202e', muted: '#56607a', ember: '#c2410c', emberBright: '#f26b3a',
  cream: '#fff8f1', line: '#efe3d6', white: '#ffffff',
  font: "-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Helvetica,Arial,sans-serif",
  mono: "'SF Mono',Menlo,Consolas,monospace",
  site: 'https://dinodiasmartliving.com',
  // White background, so the black lettering stays readable when a mail app switches to dark mode.
  logo: 'https://dinodiasmartliving.com/assets/brand/dinodia-mark-email.png',
} as const;

export type BrandEmail = {
  heading: string;
  /** The first paragraph is shown before the code and list, the rest after. */
  paragraphs: string[];
  /** Short preview line shown by the inbox. Defaults to the first paragraph. */
  preview?: string;
  /** A one-time code or temporary password, shown large and on its own. */
  code?: string;
  list?: string[];
  /** Paragraphs under a small heading, for example a quoted message to forward. */
  panel?: { title: string; text: string };
  facts?: Array<[string, string]>;
  /** The one question a marketing email asks, given its own emphasis. */
  question?: string;
  button?: { label: string; url: string };
  /** Small print under the button: expiry and what to do if it was unexpected. */
  note?: string;
  /** Why the person received this. */
  footer: string;
  /** Code emails carry no links at all, so nobody learns to click from one. */
  links?: boolean;
};

export function escapeEmailHtml(value: string): string {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/** "23 December 2026 at 14:05 UTC" for people, instead of a machine timestamp. */
export function emailDate(date: Date): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()} at ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function brandEmailHtml(mail: BrandEmail): string {
  const e = escapeEmailHtml;
  const table = (style: string, inner: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${style}">${inner}</table>`;
  const row = (style: string, inner: string) => `<tr><td class="px" style="padding:0 36px;${style}">${inner}</td></tr>`;
  const paragraph = (text: string) => row(`padding-top:14px;font-size:16px;line-height:1.6;color:${BRAND.ink};`, e(text));
  const box = `border-collapse:separate;background:${BRAND.cream};border:1px solid ${BRAND.line};border-radius:16px;`;
  const links = mail.links !== false;
  const [lead, ...rest] = mail.paragraphs;
  // Quiz questions are long and their answers short, so the label gets the room.
  const wideLabels = mail.facts?.some(([label]) => label.length > 24);
  const long = (mail.code?.length ?? 0) > 8;

  const parts = [
    row('padding-top:30px;', `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding-right:11px;"><img src="${BRAND.logo}" width="43" height="44" alt="" style="display:block;border:0;width:43px;height:44px;"></td><td style="font-family:${BRAND.font};font-size:21px;line-height:1.2;letter-spacing:-0.02em;color:${BRAND.ink};"><strong style="font-weight:700;">Dinodia</strong> Smart Living</td></tr></table>`),
    row(`padding-top:18px;`, `<h1 style="margin:0;font-size:28px;line-height:1.18;font-weight:800;letter-spacing:-.02em;color:${BRAND.ink};">${e(mail.heading)}</h1>`),
    lead ? paragraph(lead) : '',
    mail.code ? row('padding-top:22px;', table(box, `<tr><td align="center" style="padding:20px 14px;font-family:${BRAND.mono};font-weight:700;color:${BRAND.ink};${long ? 'font-size:18px;word-break:break-all;' : 'font-size:36px;letter-spacing:.28em;'}">${e(mail.code)}</td></tr>`)) : '',
    mail.list?.length ? row('padding-top:18px;', table('', mail.list.map((item) =>
      `<tr><td width="26" valign="top" style="padding:7px 0;font-size:16px;line-height:1.5;font-weight:800;color:${BRAND.ember};">&#10003;</td><td style="padding:7px 0;font-size:16px;line-height:1.5;color:${BRAND.ink};">${e(item)}</td></tr>`).join(''))) : '',
    ...rest.map(paragraph),
    mail.panel ? row('padding-top:22px;', table(box, `<tr><td style="padding:16px 20px;font-size:15px;line-height:1.55;color:${BRAND.ink};"><strong>${e(mail.panel.title)}</strong><br>${e(mail.panel.text)}</td></tr>`)) : '',
    mail.facts?.length ? row('padding-top:22px;', table(`${box}`, mail.facts.map(([label, value], index) => {
      const edge = `padding:${index ? 6 : 16}px 0 ${index === mail.facts!.length - 1 ? 16 : 6}px`;
      return `<tr><td width="${wideLabels ? '74%' : '36%'}" valign="top" style="${edge} 20px;font-size:14px;line-height:1.5;color:${BRAND.muted};">${e(label)}</td><td valign="top" style="${edge} 12px;padding-right:20px;font-size:15px;line-height:1.5;font-weight:600;color:${BRAND.ink};word-break:break-word;">${e(value)}</td></tr>`;
    }).join(''))) : '',
    mail.question ? row('padding-top:26px;', table('', `<tr><td style="border-left:4px solid ${BRAND.emberBright};padding:2px 0 2px 16px;"><div style="font-size:13px;font-weight:700;color:${BRAND.ember};">One question, just hit reply</div><div style="padding-top:4px;font-size:19px;line-height:1.4;font-weight:700;color:${BRAND.ink};">${e(mail.question)}</div></td></tr>`)) : '',
    mail.button ? row('padding-top:28px;', `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;"><tr><td bgcolor="${BRAND.ember}" style="background:${BRAND.ember};border-radius:999px;"><a href="${e(mail.button.url)}" style="display:inline-block;padding:15px 30px;font-size:16px;font-weight:700;color:${BRAND.white};text-decoration:none;">${e(mail.button.label)}</a></td></tr></table>`) : '',
    mail.note ? row(`padding-top:22px;font-size:14px;line-height:1.55;color:${BRAND.muted};`, e(mail.note)) : '',
    row('padding-top:36px;font-size:0;line-height:0;', '&nbsp;'),
  ].join('');

  const foot = `<tr><td align="center" class="px" style="padding:22px 36px 0;font-size:13px;line-height:1.6;color:${BRAND.muted};"><strong style="color:${BRAND.ink};">Dinodia Smart Living</strong>`
    + (links ? `<br><a href="${BRAND.site}" style="color:${BRAND.ember};text-decoration:none;">dinodiasmartliving.com</a>` : '')
    + `<br>${e(mail.footer)}</td></tr>`;
  const preview = `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${BRAND.cream};">${e(mail.preview ?? lead ?? '')}</div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${e(mail.heading)}</title>`
    + `<style>@media (max-width:480px){.px{padding-left:24px!important;padding-right:24px!important}}</style></head>`
    + `<body style="margin:0;padding:0;background:${BRAND.cream};font-family:${BRAND.font};color:${BRAND.ink};">${preview}`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.cream}" style="background:${BRAND.cream};"><tr><td align="center" style="padding:32px 14px;font-family:${BRAND.font};">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">`
    + `<tr><td>${table(`border-collapse:separate;background:${BRAND.white};border:1px solid ${BRAND.line};border-radius:24px;overflow:hidden;`,
      `<tr><td height="6" bgcolor="${BRAND.emberBright}" style="height:6px;font-size:0;line-height:0;background:${BRAND.emberBright};background-image:linear-gradient(90deg,${BRAND.emberBright},${BRAND.ember});border-radius:23px 23px 0 0;">&nbsp;</td></tr>${parts}`)}</td></tr>`
    + `${foot}</table></td></tr></table></body></html>`;
}
