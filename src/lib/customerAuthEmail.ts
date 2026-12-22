import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { brandEmailHtml, emailDate } from './brandEmail';
import { mfaCodeEmail, type MfaCodePurpose } from './noticeContent';

const CANONICAL_ORIGIN = 'https://dinodia-platform-v2.vercel.app';

export type CustomerAuthEmailPurpose = 'verify' | 'reset' | 'change' | 'ownership-transfer';

export class CustomerAuthEmailError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('Customer authentication email delivery failed');
    this.code = code;
  }
}

function required(name: string): string {
  const value = String(process.env[name] ?? '').trim();
  if (!value) throw new CustomerAuthEmailError(`missing_${name.toLowerCase()}`);
  return value;
}

function assertLoopbackTestEndpoint(value: string): void {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new CustomerAuthEmailError('invalid_test_mail_endpoint'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) {
    throw new CustomerAuthEmailError('invalid_test_mail_endpoint');
  }
}

function configuredSesClient(): { client: SESv2Client; source: string } {
  const testEndpoint = String(process.env.SES_TEST_ENDPOINT ?? '').trim();
  const testEnvironment = String(process.env.V2_ENVIRONMENT ?? '') === 'test';
  if (testEnvironment && !testEndpoint) throw new CustomerAuthEmailError('test_mail_endpoint_missing');
  if (testEndpoint && !testEnvironment) throw new CustomerAuthEmailError('invalid_test_mail_endpoint');
  if (testEndpoint) assertLoopbackTestEndpoint(testEndpoint);
  // A loopback fake SES endpoint needs only a syntactically valid SigV4
  // region. Keep the fallback confined to the explicitly configured test
  // environment and validated loopback endpoint; Production always requires
  // its explicit AWS_REGION.
  const region = testEndpoint
    ? (String(process.env.AWS_REGION ?? '').trim() || 'us-east-1')
    : required('AWS_REGION');
  const source = required('SES_FROM_EMAIL');
  return { client: new SESv2Client({ region, ...(testEndpoint ? { endpoint: testEndpoint } : {}) }), source };
}

/** "in 24 hours" or "in 10 minutes": a plain-language expiry instead of a timestamp. */
function friendlyExpiry(expiresAt: Date, now = new Date()): string {
  const minutes = Math.max(1, Math.round((expiresAt.getTime() - now.getTime()) / 60000));
  if (minutes >= 90) return `in ${Math.round(minutes / 60)} hours`;
  return `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

export type EmailContent = { subject: string; text: string; html: string };

/** Wording and design for the one-use account links. Pure, so the exact email can be tested. */
export function customerAuthEmailContent(input: { purpose: CustomerAuthEmailPurpose; token: string; challengeId: string; expiresAt: Date }): EmailContent {
  const what = {
    verify: { action: 'verify-email', subject: 'Confirm your email for Dinodia', heading: 'Confirm your email', button: 'Verify email address',
      explanation: 'Tap the button to confirm your email, then open the Dinodia app to continue.' },
    change: { action: 'change-email', subject: 'Confirm your new Dinodia Smart Living email', heading: 'Confirm your new email', button: 'Confirm new email address',
      explanation: 'Confirm this new email address to update your Dinodia account. Your current address remains active until confirmation.' },
    'ownership-transfer': { action: 'ownership-transfer', subject: 'Accept a Dinodia Smart Living home transfer', heading: 'A home is being transferred to you', button: 'Review home transfer',
      explanation: 'The current homeowner has invited this verified email address to receive the home. Review and accept only if you expected this transfer.' },
    reset: { action: 'reset-password', subject: 'Reset your Dinodia password', heading: 'Choose a new password', button: 'Choose a new password',
      explanation: 'Tap the button to choose a new password for your Dinodia account.' },
  }[input.purpose];
  // /app/* is the V2-only Associated Domains namespace. iOS handles the
  // fragment in-app (without sending the bearer to a request/referrer); the
  // canonical web route remains the safe fallback when the app is absent.
  const link = `${CANONICAL_ORIGIN}/app/auth#${what.action}=${encodeURIComponent(input.token)}&challenge=${encodeURIComponent(input.challengeId)}`;
  const expiry = input.purpose === 'ownership-transfer'
    ? 'The transfer does not expire automatically, but this link is disabled if the homeowner cancels or completes the transfer.'
    : `This link works once and expires ${friendlyExpiry(input.expiresAt)}.`;
  return { subject: what.subject,
    text: `${what.explanation}\n\nContinue securely: ${link}\n\n${expiry} If you did not request it, ignore this message.`,
    html: brandEmailHtml({ heading: what.heading, paragraphs: [what.explanation], button: { label: what.button, url: link },
      note: `${expiry} If you did not request this, ignore this email.`,
      footer: 'You are receiving this because this address was used with Dinodia Smart Living.' }) };
}

export function publicSupportCodeEmailContent(input: { code: string; expiresAt: Date }): EmailContent {
  return { subject: 'Verify your Dinodia Smart Living support request',
    text: `Your one-time support verification code is ${input.code}. It expires at ${input.expiresAt.toISOString()}. If you did not request this, ignore this message.`,
    html: brandEmailHtml({ heading: 'Your support code', paragraphs: ['Enter this one-time code to submit your Dinodia Smart Living support request.'], code: input.code,
      note: `The code expires on ${emailDate(input.expiresAt)}. If you did not request this, ignore this email.`,
      footer: 'You are receiving this because this address was entered on a Dinodia support request.', links: false }) };
}

export function roomAccessCodeEmailContent(input: { code: string; expiresAt: Date }): EmailContent {
  return { subject: 'Verify your Dinodia Room access request',
    text: `Your one-time Room QR email verification code is ${input.code}. It expires at ${input.expiresAt.toISOString()}. If you did not scan a Room QR, ignore this email. Verifying your email does not grant access.`,
    html: brandEmailHtml({ heading: 'Your room access code', paragraphs: ['Enter this one-time code to verify the email for your Dinodia Room access request.', 'Verifying your email does not grant access. The homeowner decides that.'], code: input.code,
      note: `The code expires on ${emailDate(input.expiresAt)}. If you did not scan a Room QR, ignore this email.`,
      footer: 'You are receiving this because this address was entered after scanning a Dinodia Room QR.', links: false }) };
}

/**
 * Sends a one-use customer verification or password-reset link through the
 * existing SES authority. The bearer stays in a URL fragment (not an HTTP
 * request, referrer or server access log). A successful SES response means
 * provider-accepted, never inbox-delivered or user-verified.
 */
export async function sendCustomerAuthEmail(input: {
  email: string;
  purpose: CustomerAuthEmailPurpose;
  token: string;
  challengeId: string;
  expiresAt: Date;
}): Promise<'ACCEPTED'> {
  const { client, source } = configuredSesClient();
  if (!/^\S+@\S+\.\S+$/.test(source) || source.length > 320) throw new CustomerAuthEmailError('invalid_sender_configuration');
  const tokenValid = input.purpose === 'ownership-transfer'
    ? /^dno_transfer_[0-9a-f-]{36}_[A-Za-z0-9_-]{40,64}$/.test(input.token)
    : /^[A-Za-z0-9_-]{40,64}$/.test(input.token);
  if (!/^\S+@\S+\.\S+$/.test(input.email) || input.email.length > 320
    || !tokenValid
    || !/^[0-9a-f-]{36}$/i.test(input.challengeId)
    || !Number.isFinite(input.expiresAt.getTime())) throw new CustomerAuthEmailError('invalid_message');

  const mail = customerAuthEmailContent(input);
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: source,
      Destination: { ToAddresses: [input.email] },
      Content: { Simple: {
        Subject: { Data: mail.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: mail.text, Charset: 'UTF-8' }, Html: { Data: mail.html, Charset: 'UTF-8' } },
      } },
    }));
    if (!result.MessageId) throw new CustomerAuthEmailError('provider_not_accepted');
    return 'ACCEPTED';
  } catch (error) {
    if (error instanceof CustomerAuthEmailError) throw error;
    throw new CustomerAuthEmailError('provider_send_failed');
  } finally {
    client.destroy();
  }
}

/**
 * Public Get Help proves control of the reply address before a standalone
 * support ticket is created. The one-time code is deliberately not an account
 * credential and the message contains no household/account-existence signal.
 */
export async function sendPublicSupportVerificationCode(input: { email: string; code: string; expiresAt: Date }): Promise<'ACCEPTED'> {
  const { client, source } = configuredSesClient();
  if (!/^\S+@\S+\.\S+$/.test(source) || source.length > 320
    || !/^\S+@\S+\.\S+$/.test(input.email) || input.email.length > 320
    || !/^\d{6}$/.test(input.code) || !Number.isFinite(input.expiresAt.getTime())) {
    throw new CustomerAuthEmailError('invalid_message');
  }
  const mail = publicSupportCodeEmailContent(input);
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: source,
      Destination: { ToAddresses: [input.email] },
      Content: { Simple: {
        Subject: { Data: mail.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: mail.text, Charset: 'UTF-8' }, Html: { Data: mail.html, Charset: 'UTF-8' } },
      } },
    }));
    if (!result.MessageId) throw new CustomerAuthEmailError('provider_not_accepted');
    return 'ACCEPTED';
  } catch (error) {
    if (error instanceof CustomerAuthEmailError) throw error;
    throw new CustomerAuthEmailError('provider_send_failed');
  } finally {
    client.destroy();
  }
}

/** Public Room QR email proof remains an onboarding attempt, not an account or access grant. */
export async function sendRoomAccessVerificationCode(input: { email: string; code: string; expiresAt: Date }): Promise<'ACCEPTED'> {
  const { client, source } = configuredSesClient();
  if (!/^\S+@\S+\.\S+$/.test(source) || source.length > 320
    || !/^\S+@\S+\.\S+$/.test(input.email) || input.email.length > 320
    || !/^\d{6}$/.test(input.code) || !Number.isFinite(input.expiresAt.getTime())) {
    throw new CustomerAuthEmailError('invalid_message');
  }
  const mail = roomAccessCodeEmailContent(input);
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: source,
      Destination: { ToAddresses: [input.email] },
      Content: { Simple: {
        Subject: { Data: mail.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: mail.text, Charset: 'UTF-8' }, Html: { Data: mail.html, Charset: 'UTF-8' } },
      } },
    }));
    if (!result.MessageId) throw new CustomerAuthEmailError('provider_not_accepted');
    return 'ACCEPTED';
  } catch (error) {
    if (error instanceof CustomerAuthEmailError) throw error;
    throw new CustomerAuthEmailError('provider_send_failed');
  } finally {
    client.destroy();
  }
}

/** The two-step verification code: one email, sent straight away, fails closed (the caller refuses the sign-in if this throws). */
export async function sendMfaCodeEmail(input: { email: string; code: string; purpose: MfaCodePurpose }): Promise<'ACCEPTED'> {
  const { client, source } = configuredSesClient();
  if (!/^\S+@\S+\.\S+$/.test(source) || source.length > 320
    || !/^\S+@\S+\.\S+$/.test(input.email) || input.email.length > 320 || !/^\d{6}$/.test(input.code)) {
    throw new CustomerAuthEmailError('invalid_message');
  }
  const mail = mfaCodeEmail(input.purpose, input.code);
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: source,
      Destination: { ToAddresses: [input.email] },
      Content: { Simple: {
        Subject: { Data: mail.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: mail.text, Charset: 'UTF-8' }, Html: { Data: mail.html, Charset: 'UTF-8' } },
      } },
    }), { abortSignal: AbortSignal.timeout(10_000) });
    if (!result.MessageId) throw new CustomerAuthEmailError('provider_not_accepted');
    return 'ACCEPTED';
  } catch (error) {
    if (error instanceof CustomerAuthEmailError) throw error;
    throw new CustomerAuthEmailError('provider_send_failed');
  } finally {
    client.destroy();
  }
}
