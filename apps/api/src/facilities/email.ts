// Legacy "Relatório Comodatos" mail (routes/reports.ts). Goes through the platform mailer
// (src/lib/mail.ts: SMTP from settings, D61); the recipient is still TO_EMAIL.
import { sendMail } from "../lib/mail";

export async function sendEmail(pdf: ArrayBufferLike) {
  const to = process.env.TO_EMAIL;
  if (!to) {
    console.log("[mail] TO_EMAIL not set: Relatório Comodatos not sent");
    return;
  }
  try {
    await sendMail(to, "Relatório Comodatos", "O relatório segue em anexo", {
      attachments: [{ filename: "relatorio-comodatos.pdf", content: new Uint8Array(pdf), contentType: "application/pdf" }],
    });
  } catch (e) {
    console.log(e);
  }
}
