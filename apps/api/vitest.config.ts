import { defineConfig } from 'vitest/config';
import dotenv from 'dotenv';
import { onDatabaseOf } from './tests/db-urls';

dotenv.config();

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Never send real email from tests, even if the local settings name a mail provider:
    // without SMTP_HOST, NODE_ENV=test uses a no-network transport (src/email/transport.ts).
    env: {
      SMTP_HOST: '',
      // The app's logins always follow DATABASE_URL, so choosing a test database moves all three.
      TENANT_DATABASE_URL: onDatabaseOf(process.env.TENANT_DATABASE_URL, process.env.DATABASE_URL),
      SYSTEM_DATABASE_URL: onDatabaseOf(process.env.SYSTEM_DATABASE_URL, process.env.DATABASE_URL),
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
