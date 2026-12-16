const PLACEHOLDER_ORIGIN = "http://placeholder.invalid";

// A post-login target from the query string: only a path on this site. Parsing it the
// way the browser will ("//evil.com", "/\evil.com", "/\t/evil.com" all mean another
// host) and comparing origins catches the tricks a prefix check misses.
export function safeReturnTo(value: string | null | undefined, fallback = "/organizations"): string {
  if (!value || !value.startsWith("/")) return fallback;
  try {
    const url = new URL(value, PLACEHOLDER_ORIGIN);
    return url.origin === PLACEHOLDER_ORIGIN ? `${url.pathname}${url.search}${url.hash}` : fallback;
  } catch {
    return fallback;
  }
}
