import { describe, it, expect, afterEach, vi } from 'vitest';
import { billingPageUrl } from '../src/billing/urls';

// Stripe sends the user back here after checkout or the billing portal.
describe('billingPageUrl', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('points at the workspace billing page on FRONTEND_URL', () => {
    vi.stubEnv('FRONTEND_URL', 'https://app.example.com');
    expect(billingPageUrl('org-1', '?success=true')).toBe(
      'https://app.example.com/organizations/org-1/billing?success=true'
    );
  });

  it('falls back to the local web app on port 3000', () => {
    vi.stubEnv('FRONTEND_URL', '');
    expect(billingPageUrl('org-1')).toBe('http://localhost:3000/organizations/org-1/billing');
  });
});
