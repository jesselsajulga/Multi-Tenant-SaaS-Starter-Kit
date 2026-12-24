import { describe, it, expect, afterEach, vi } from 'vitest';
import { invitationEmail, invitationRevokedEmail } from '../src/email/invitation';
import { assertEmailConfigured } from '../src/email/transport';

describe('invitation email', () => {
  const base = {
    workspaceName: 'Acme',
    inviterEmail: 'owner@example.com',
    acceptUrl: 'http://localhost:3000/invitations/accept?token=abc123',
    expiresAt: new Date('2026-12-24T12:00:00Z'),
  };

  it('names the workspace and inviter, and carries the link and expiry', () => {
    const email = invitationEmail(base);
    expect(email.subject).toBe('owner@example.com invited you to Acme');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('Acme');
      expect(body).toContain('owner@example.com');
      expect(body).toContain(base.acceptUrl);
      expect(body).toContain('December 24, 2026');
    }
  });

  it('escapes workspace and inviter text in the HTML', () => {
    const email = invitationEmail({ ...base, workspaceName: '<script>alert(1)</script> & "co"' });
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;co&quot;');
  });

  it('cannot add mail headers through the subject', () => {
    const email = invitationEmail({ ...base, workspaceName: 'Acme\r\nBcc: victim@example.com' });
    expect(email.subject).not.toMatch(/[\r\n]/);
  });
});

describe('revoked invitation email', () => {
  it('says who revoked what, with no link', () => {
    const email = invitationRevokedEmail({ workspaceName: 'Acme', inviterEmail: 'owner@example.com' });
    expect(email.subject).toBe('Your invitation to Acme was revoked');
    for (const body of [email.text, email.html]) {
      expect(body).toContain('Acme');
      expect(body).toContain('owner@example.com');
      expect(body).not.toContain('http');
    }
  });

  it('escapes the workspace name and keeps line breaks out of the subject', () => {
    const email = invitationRevokedEmail({ workspaceName: '<b>A</b>\r\nBcc: x', inviterEmail: 'owner@example.com' });
    expect(email.html).not.toContain('<b>');
    expect(email.html).toContain('&lt;b&gt;A&lt;/b&gt;');
    expect(email.subject).not.toMatch(/[\r\n]/);
  });
});

describe('email configuration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('production without SMTP_HOST refuses to start', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', '');
    expect(() => assertEmailConfigured()).toThrow(/SMTP_HOST/);
  });

  it('production with SMTP_HOST is fine, and development needs nothing', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');
    expect(() => assertEmailConfigured()).not.toThrow();
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('SMTP_HOST', '');
    expect(() => assertEmailConfigured()).not.toThrow();
  });
});

describe('SMTP transport', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('nodemailer');
    vi.resetModules();
  });

  // The options the transport is created with, for the current environment.
  async function transportOptions(): Promise<Record<string, unknown>> {
    vi.resetModules();
    const createTransport = vi.fn(() => ({ sendMail: vi.fn(async () => ({})) }));
    vi.doMock('nodemailer', () => ({ default: { createTransport } }));
    const { sendEmail } = await import('../src/email/transport');
    await sendEmail({ to: 'a@example.com', subject: 's', text: 't', html: 'h' });
    return createTransport.mock.calls[0][0] as Record<string, unknown>;
  }

  // vitest.config.ts clears SMTP_HOST, so a provider in the local settings file is never used by API tests.
  it('API tests never reach a mail server, whatever the local settings say', async () => {
    const options = await transportOptions();
    expect(options.jsonTransport).toBe(true);
  });

  it('a real mail server must use TLS: no plaintext fallback', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');
    vi.stubEnv('SMTP_PORT', '587');
    const options = await transportOptions();
    expect(options.requireTLS).toBe(true);
  });

  it('local Mailpit (no SMTP_HOST in development) does not require TLS', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('SMTP_HOST', '');
    const options = await transportOptions();
    expect(options.host).toBe('localhost');
    expect(options.requireTLS).toBeFalsy();
  });

  it('Mailpit named explicitly on this machine (browser tests) does not require TLS', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SMTP_HOST', 'localhost');
    vi.stubEnv('SMTP_PORT', '1025');
    const options = await transportOptions();
    expect(options.requireTLS).toBeFalsy();
  });
});
