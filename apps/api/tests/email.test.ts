import { describe, it, expect, afterEach, vi } from 'vitest';
import { invitationEmail } from '../src/email/invitation';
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
