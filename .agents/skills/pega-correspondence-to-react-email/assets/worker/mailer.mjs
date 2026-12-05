// SMTP sending (nodemailer). Pega Data-EmailAccount passwords are encrypted and are NEVER migrated:
// configure one account per Pega account name through environment variables / your secret store.
//   SMTP_HOST, SMTP_PORT, SMTP_SECURE (true|false), SMTP_USER, SMTP_PASS, MAIL_FROM          default account
//   SMTP_<ACCOUNT>_HOST ... MAIL_<ACCOUNT>_FROM                                             per Pega account (e.g. SMTP_PAYMENT_HOST)
//   MAIL_DRY_RUN=true   log instead of sending (tests, local dev)
import nodemailer from 'nodemailer';

const transports = new Map();

function env(account, key) {
  const a = account ? String(account).toUpperCase().replace(/[^A-Z0-9]/g, '_') : null;
  return (a && process.env[`${key.replace('_', `_${a}_`)}`]) ?? process.env[key];
}

function transportFor(account) {
  const k = account || 'default';
  if (!transports.has(k)) {
    transports.set(k, nodemailer.createTransport({
      host: env(account, 'SMTP_HOST'),
      port: Number(env(account, 'SMTP_PORT') || 587),
      secure: String(env(account, 'SMTP_SECURE') || 'false') === 'true',
      auth: env(account, 'SMTP_USER') ? { user: env(account, 'SMTP_USER'), pass: env(account, 'SMTP_PASS') } : undefined,
    }));
  }
  return transports.get(k);
}

export async function sendMail({ account, to, cc, bcc, subject, html, text }) {
  if (!to) throw new Error('No recipient resolved for this e-mail');
  const from = env(account, 'MAIL_FROM');
  if (String(process.env.MAIL_DRY_RUN) === 'true') {
    console.log(`[dry-run] ${account || 'default'} -> ${to}: ${subject}`);
    return { messageId: `dry-run-${Date.now()}` };
  }
  const info = await transportFor(account).sendMail({ from, to, cc, bcc, subject, html, text });
  return { messageId: info.messageId };
}
