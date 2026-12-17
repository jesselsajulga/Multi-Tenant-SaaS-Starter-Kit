// Messages for the `?error=` codes the API's sign-in callback sends back to /login.
// Only known codes show text, so a crafted link cannot put its own words on the page.
const MESSAGES: Record<string, string> = {
  account_exists_requires_linking:
    "An account with this email already exists. Sign in with your password instead.",
  email_not_verified: "Your Google account's email isn't verified. Sign in with your password instead.",
  sso_cancelled: "Google sign-in was cancelled.",
  sso_failed: "Google sign-in didn't work. Please try again.",
};

export function loginErrorMessage(code: string | string[] | undefined): string | null {
  return typeof code === "string" && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : null;
}
