import { defineConfig } from 'vitest/config';
import dotenv from 'dotenv';

dotenv.config();

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Never send real email from tests, even if the local settings name a mail provider:
    // without SMTP_HOST, NODE_ENV=test uses a no-network transport (src/email/transport.ts).
    env: { SMTP_HOST: '' },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
