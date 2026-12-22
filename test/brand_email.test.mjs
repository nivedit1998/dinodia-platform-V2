import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const cache = {};
function load(name) {
  if (cache[name]) return cache[name].exports;
  const loaded = (cache[name] = { exports: {} });
  const code = ts.transpileModule(fs.readFileSync(`src/lib/${name}.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('module', 'exports', 'require', code)(loaded, loaded.exports, (id) => (id.startsWith('./') ? load(id.slice(2)) : id === '@aws-sdk/client-sesv2' ? { SESv2Client: class {}, SendEmailCommand: class {} } : require(id)));
  return loaded.exports;
}
const { BRAND } = load('brandEmail');
const auth = load('customerAuthEmail');
const { customerInvitationEmailContent } = load('customerInvitationEmail');
const { mfaCodeEmail, composeNotice, noticeEmail } = load('noticeContent');
const expiresAt = new Date(Date.now() + 86_400_000);
const id = '11111111-2222-4222-8222-333333333333';
const token = 'A'.repeat(43);
const home = '12 High Street, London';

const links = {
  ...Object.fromEntries(['verify', 'reset', 'change', 'ownership-transfer'].map((purpose) => [purpose, auth.customerAuthEmailContent({ purpose, token, challengeId: id, expiresAt })])),
  'invite-existing': customerInvitationEmailContent({ invitationId: id, role: 'TENANT', postcode: 'SW1A 1AA', expiresAt, temporaryPassword: null, inviterName: 'Emily Rose' }),
  'invite-new': customerInvitationEmailContent({ invitationId: id, role: 'TENANT', postcode: 'SW1A 1AA', expiresAt, temporaryPassword: 'Example_Temporary_Password_1234', inviterName: 'Emily Rose' }),
  'room-request': noticeEmail(composeNotice('ROOM_ACCESS_REQUEST_NOTICE', { homeLabel: home, roomName: 'Living Room', requesterName: 'Priya Shah', requesterEmail: 'priya@example.com', at: '2026-10-31T14:05:00Z' })),
  'new-devices': noticeEmail(composeNotice('NEW_DEVICES_NOTICE', { homeLabel: home, reference: 'DIN-ABC123', audience: 'OWNER', devices: [{ name: 'Ceiling light', room: 'Kitchen' }, { name: 'Radiator', room: 'Hall' }] })),
};
const codes = {
  mfa: mfaCodeEmail('SIGN_IN', '482913'),
  'support-code': auth.publicSupportCodeEmailContent({ code: '482913', expiresAt }),
  'room-code': auth.roomAccessCodeEmailContent({ code: '482913', expiresAt }),
};
if (process.env.EMAIL_PREVIEW_DIR) for (const [name, mail] of Object.entries({ ...links, ...codes })) fs.writeFileSync(`${process.env.EMAIL_PREVIEW_DIR}/${name}.html`, mail.html);

test('every email uses the one Dinodia design', () => {
  for (const [name, mail] of Object.entries({ ...links, ...codes })) {
    assert.ok(mail.html.includes(`src="${BRAND.logo}"`) && mail.html.includes('Dinodia</strong> Smart Living'), `${name} logo`);
    assert.ok(mail.html.includes(BRAND.cream) && mail.html.includes(BRAND.font), `${name} theme`);
    assert.ok(mail.text.length > 40, `${name} plain text`);
    assert.ok(!/undefined|\[object|\d{4}-\d\d-\d\dT/.test(mail.html), `${name} has no placeholder or machine date`);
  }
});

test('link emails carry the exact link in both versions; code emails carry no link at all', () => {
  for (const [purpose, action] of [['verify', 'verify-email'], ['reset', 'reset-password'], ['change', 'change-email'], ['ownership-transfer', 'ownership-transfer']]) {
    const fragment = `https://dinodia-platform-v2.vercel.app/app/auth#${action}=${token}&challenge=${id}`;
    assert.ok(links[purpose].text.includes(fragment), purpose);
    assert.ok(links[purpose].html.includes(`href="${fragment.replaceAll('&', '&amp;')}"`), purpose);
  }
  for (const [name, mail] of Object.entries(codes)) {
    assert.ok(!mail.html.includes('href='), name);
    assert.ok(mail.html.includes('>482913<') && mail.text.includes('482913'), name);
  }
});

test('no sender keeps its own markup or colours', () => {
  for (const file of ['customerAuthEmail', 'customerInvitationEmail', 'initialCxoInvitation', 'installationRequestDelivery', 'noticeContent']) {
    const source = fs.readFileSync(`src/lib/${file}.ts`, 'utf8');
    assert.ok(source.includes('brandEmailHtml('), file);
    assert.ok(!/<p>|<table|<!doctype|#[0-9a-f]{6}\b/i.test(source), file);
  }
});
