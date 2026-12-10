// Transactional mail: invitations, verification, alerts, report deliveries. SMTP from settings (the
// legacy restaurant mailer, src/facilities/email.ts, sends through here too). With no mail host --
// local dev -- the message is logged instead (attachments by name and size only).
import { createTransport, type Transporter } from "nodemailer";
import { onSettingsChange, setting } from "../settings/store";

// SMTP comes from settings (D61: /admin > Settings > Mail; EMAIL_* is the fallback). Rebuilt when
// a value changes, so a new server applies without a restart.
let transporter: Transporter | null = null;
let builtFor = "";
function smtp(): Transporter | null {
  // MAIL_DISABLED=true: mail switched off for this process (tests, local runs), whatever the
  // database holds -- messages are logged instead.
  const host = process.env.MAIL_DISABLED === "true" ? undefined : setting("mail.host");
  const sig = [host, setting("mail.port"), setting("mail.user"), setting("mail.password")].join("|");
  if (sig !== builtFor) {
    builtFor = sig;
    transporter = host
      ? createTransport({ host, port: Number(setting("mail.port") ?? 587), auth: { user: setting("mail.user"), pass: setting("mail.password") } })
      : null;
  }
  return transporter;
}
onSettingsChange(() => void smtp());

export type MailAttachment = { filename: string; content: Uint8Array; contentType: string };

export const mailConfigured = () => smtp() !== null;

export async function sendMail(
  to: string | string[],
  subject: string,
  text: string,
  opts: { html?: string; attachments?: MailAttachment[] } = {},
): Promise<void> {
  const recipients = Array.isArray(to) ? to : [to];
  const transporter = smtp();
  if (!transporter) {
    const files = (opts.attachments ?? []).map((a) => `${a.filename} (${a.content.byteLength} bytes)`).join(", ");
    console.log(`[mail] (no mail host, not sent) to=${recipients.join(",")} subject=${subject}${files ? ` attachments=${files}` : ""}\n${text}`);
    return;
  }
  await transporter.sendMail({
    from: setting("mail.from"),
    to: recipients.join(", "),
    subject,
    text,
    html: opts.html,
    attachments: opts.attachments?.map((a) => ({ filename: a.filename, content: Buffer.from(a.content), contentType: a.contentType })),
  });
}
