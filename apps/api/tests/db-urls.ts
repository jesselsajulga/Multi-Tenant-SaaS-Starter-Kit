// URL's own error repeats the whole address, password included.
function parse(address: string): URL {
  try {
    return new URL(address);
  } catch {
    throw new Error('A database address is not a valid URL (special characters in a password must be escaped)');
  }
}

// Moves an app login (TENANT_/SYSTEM_DATABASE_URL) onto the database that `databaseUrl` names.
// .env points the logins at the dev database; without this, a run that only overrides
// DATABASE_URL would write there.
export function onDatabaseOf(loginUrl: string | undefined, databaseUrl: string | undefined): string {
  if (!loginUrl || !databaseUrl) return '';
  const url = parse(databaseUrl);
  const login = parse(loginUrl);
  url.username = login.username;
  url.password = login.password;
  return url.href;
}
