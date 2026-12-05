import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';

/**
 * Outgoing mail — currently only for sending invoices.
 *
 * Two ways out. With RESEND_API_KEY set, mail goes to Resend's HTTPS API, which
 * works on hosts that block SMTP ports (Render's free plan does: a send there
 * just times out). Otherwise it goes over SMTP as before.
 *
 * One transport for the whole process, created on first use rather than at
 * import, so a server started without SMTP settings boots normally and only
 * the send itself reports that email is not set up.
 *
 * Port 465 is TLS from the first byte; anything else (587, the usual) starts
 * plain and upgrades with STARTTLS, which nodemailer does when `secure` is
 * false.
 */

let transporter: Transporter | null = null;

/** True when there is enough configured to attempt a send at all. */
export function mailConfigured(): boolean {
  if (env.RESEND_API_KEY) return Boolean(fromAddress());
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

function fromAddress(): string {
  return env.EMAIL_FROM || env.SMTP_FROM || env.SMTP_USER;
}

function transport(): Transporter {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
      // Fail in seconds, not nodemailer's 2 minutes, when the server cannot be
      // reached (e.g. a host blocking SMTP ports) — the operator is waiting.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
    });
  }
  return transporter;
}

export interface OutgoingMail {
  to: string[];
  cc?: string[];
  /** Where a customer's reply goes, when it should not be the sending mailbox. */
  replyTo?: string;
  subject: string;
  text: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
}

/** Send one message. Throws on any failure; the caller decides what to say. */
export async function sendMail(m: OutgoingMail): Promise<{ messageId: string }> {
  if (env.RESEND_API_KEY) return sendViaResend(m);

  const info = await transport().sendMail({
    from: fromAddress(),
    to: m.to,
    ...(m.cc && m.cc.length ? { cc: m.cc } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    subject: m.subject,
    text: m.text,
    attachments: m.attachments,
  });
  return { messageId: String(info.messageId ?? '') };
}

/**
 * POST https://api.resend.com/emails. Attachments travel base64-encoded; the
 * type is derived from the filename (invoice-1001.pdf). The key is server-only.
 */
async function sendViaResend(m: OutgoingMail): Promise<{ messageId: string }> {
  let res: Response;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: m.to,
        ...(m.cc && m.cc.length ? { cc: m.cc } : {}),
        ...(m.replyTo ? { reply_to: m.replyTo } : {}),
        subject: m.subject,
        text: m.text,
        ...(m.attachments && m.attachments.length
          ? {
              attachments: m.attachments.map((a) => ({
                filename: a.filename,
                content: a.content.toString('base64'),
              })),
            }
          : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new Error(`Resend could not be reached: ${e instanceof Error ? e.message : String(e)}`);
  }

  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!res.ok) {
    // e.g. 403 "The innovoxpress.com domain is not verified" or 401 "API key is invalid".
    throw new Error(`Resend (${res.status}): ${body.message ?? body.name ?? res.statusText}`);
  }
  return { messageId: String(body.id ?? '') };
}
