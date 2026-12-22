import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { brandEmailHtml, emailDate } from './brandEmail';

const ORIGIN = 'https://dinodia-platform-v2.vercel.app';

export class CustomerInvitationEmailError extends Error {
  constructor() { super('Customer invitation email could not be submitted'); }
}

export function customerInvitationEmailContent(input: {
  invitationId: string; role: 'PROPERTY_MANAGER' | 'TENANT'; postcode: string; expiresAt: Date;
  temporaryPassword: string | null; inviterName?: string;
}): { subject: string; text: string; html: string } {
  const link = `${ORIGIN}/app/auth#invitation=${encodeURIComponent(input.invitationId)}`;
  const inviter = input.inviterName?.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Someone in this Home';
  const roleText = input.role === 'TENANT' ? 'tenant' : 'property manager';
  const expires = input.expiresAt.toISOString();
  const intro = `${inviter} has invited you to join their Dinodia Smart Living Home as a ${roleText}.`;
  const steps = input.temporaryPassword
    ? 'Open the invitation and sign in using the email address this message was sent to and the one-time password below.'
    : 'Open the invitation, sign in with your current Dinodia account or create one using this email address, then choose this Home from your invitations and accept.';
  const passwordInstructions = 'After first sign-in, Dinodia will guide you to choose a new password and username, review the current policy, then choose this Home and accept the invitation.';
  const credentials = input.temporaryPassword
    ? `One-time temporary password: ${input.temporaryPassword}\n\n${passwordInstructions}`
    : 'If you already use Dinodia, sign in with your current details. Otherwise, create an account and verify this email address before accepting.';
  const subject = `${inviter} invited you to Dinodia Smart Living`.slice(0, 120);
  const text = `Hello,\n\n${intro}\n\nHome postcode: ${input.postcode}\n\n${steps}\n\n${credentials}\n\nReview invitation: ${link}\n\nThis invitation expires ${expires}. Opening this email or signing in does not grant Home access. If you were not expecting it, you can ignore this message.`;
  const html = brandEmailHtml({ heading: 'You’re invited to a Home',
    paragraphs: input.temporaryPassword ? [`${intro} ${steps}`, passwordInstructions] : [intro, steps],
    code: input.temporaryPassword ?? undefined,
    facts: [['Home postcode', input.postcode], ['Your role', roleText[0].toUpperCase() + roleText.slice(1)], ['Invitation expires', emailDate(input.expiresAt)]],
    button: { label: 'Choose this Home', url: link },
    note: 'Nothing is shared until you accept. If you weren’t expecting this invitation, you can ignore this email.',
    footer: 'You are receiving this because someone invited this email address to their Home.' });
  return { subject, text, html };
}

function assertLoopbackEndpoint(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new CustomerInvitationEmailError(); }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new CustomerInvitationEmailError();
}

/** Provider acceptance is not represented as inbox delivery or user acceptance. */
export async function sendCustomerInvitationEmail(input: {
  email: string;
  invitationId: string;
  role: 'PROPERTY_MANAGER' | 'TENANT';
  postcode: string;
  expiresAt: Date;
  temporaryPassword: string | null;
  inviterName?: string;
}): Promise<'ACCEPTED'> {
  const region = String(process.env.AWS_REGION ?? '').trim();
  const source = String(process.env.SES_FROM_EMAIL ?? '').trim();
  const testEndpoint = String(process.env.SES_TEST_ENDPOINT ?? '').trim();
  if (!region || !/^\S+@\S+\.\S+$/.test(source) || source.length > 320
    || !/^\S+@\S+\.\S+$/.test(input.email) || input.email.length > 320
    || !/^[0-9a-f-]{36}$/i.test(input.invitationId) || !/^.{1,32}$/.test(input.postcode)
    || !Number.isFinite(input.expiresAt.getTime())
    || (input.temporaryPassword !== null && (input.role !== 'TENANT' || input.temporaryPassword.length < 12))) {
    throw new CustomerInvitationEmailError();
  }
  if (testEndpoint && String(process.env.V2_ENVIRONMENT ?? '') !== 'test') throw new CustomerInvitationEmailError();
  if (testEndpoint) assertLoopbackEndpoint(testEndpoint);

  const content = customerInvitationEmailContent(input);
  const client = new SESv2Client({ region, ...(testEndpoint ? { endpoint: testEndpoint } : {}) });
  try {
    const result = await client.send(new SendEmailCommand({
      FromEmailAddress: source,
      Destination: { ToAddresses: [input.email] },
      Content: { Simple: {
        Subject: { Data: content.subject, Charset: 'UTF-8' },
        Body: {
          Text: { Data: content.text, Charset: 'UTF-8' },
          Html: { Data: content.html, Charset: 'UTF-8' },
        },
      } },
    }));
    if (!result.MessageId) throw new CustomerInvitationEmailError();
    return 'ACCEPTED';
  } catch {
    throw new CustomerInvitationEmailError();
  } finally {
    client.destroy();
  }
}
