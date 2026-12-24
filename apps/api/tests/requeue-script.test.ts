import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

// Runs the real script on the test database. Only a job id that does not exist is ever passed
// with a database name, so no job can change even if a check is missing.
const NO_JOB = 'no-such-job';
const database = new URL(process.env.DATABASE_URL!).pathname.slice(1);

function run(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'scripts/requeue-storage-cleanup-jobs.ts', ...args],
    { encoding: 'utf8', timeout: 25_000 }
  );
  return { code: result.status, output: result.stdout + result.stderr };
}

describe('requeue-storage-cleanup-jobs', { timeout: 30_000 }, () => {
  it.each([
    ['no database name', [NO_JOB], /Usage/],
    ['a different database', ['--database', 'some_other_db', NO_JOB], /connected to/],
    ['neither --all nor a job id', ['--database', database], /Usage/],
    ['--all together with a job id', ['--database', 'some_other_db', '--all', NO_JOB], /Usage/],
  ])('refuses %s', (_case, args, message) => {
    const { code, output } = run(...args);
    expect(output).toMatch(message);
    expect(output).not.toMatch(/Requeued/);
    expect(code).toBe(1);
  });

  it('runs when the name matches the connected database', () => {
    const { code, output } = run('--database', database, NO_JOB);
    expect(output).toContain(`Requeued 0 FAILED storage cleanup job(s) in ${database}.`);
    expect(code).toBe(0);
  });
});
