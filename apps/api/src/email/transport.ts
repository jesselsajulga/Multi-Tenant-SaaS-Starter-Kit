import nodemailer, { type Transporter } from "nodemailer";

// SMTP_HOST set: that server (Mailpit, or any provider in production).
// Unset: production refuses to start (assertEmailConfigured); tests use a no-network transport;
// development uses Mailpit from docker-compose.yml.
function createTransporter(): Transporter {
  const host = process.env.SMTP_HOST;
  if (!host && process.env.NODE_ENV === "test") {
    return nodemailer.createTransport({ jsonTransport: true });
  }
  const user = process.env.SMTP_USER;
  const secure = process.env.SMTP_SECURE === "true";
  // A server off this machine must use TLS (STARTTLS when not `secure`): no plaintext fallback
  // for credentials and accept links. Mailpit on loopback has no TLS and nothing leaves the host.
  const loopback = !host || host === "localhost" || host === "127.0.0.1";
  return nodemailer.createTransport({
    host: host || "localhost",
    port: Number(process.env.SMTP_PORT) || (host ? 587 : 1025),
    secure,
    requireTLS: !secure && !loopback,
    auth: user ? { user, pass: process.env.SMTP_PASS } : undefined,
    // Bounded, so a slow mail server cannot hold a request open.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
}

let transporter: Transporter | undefined;

export function assertEmailConfigured(): void {
  if (process.env.NODE_ENV === "production" && !process.env.SMTP_HOST) {
    throw new Error("SMTP_HOST must be set in production: invitation emails cannot be sent.");
  }
}

export async function sendEmail(message: { to: string; subject: string; text: string; html: string }): Promise<void> {
  transporter ??= createTransporter();
  await transporter.sendMail({
    from: process.env.EMAIL_FROM || "SaaS Starter <no-reply@localhost>",
    ...message,
  });
}
