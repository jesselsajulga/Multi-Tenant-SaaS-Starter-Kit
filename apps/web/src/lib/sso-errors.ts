// Messages for the `?error=` codes the API's Google callback sends back to /login and /account.
// Only known codes show text, so a crafted link cannot put its own words on the page.
const LOGIN_MESSAGES: Record<string, string> = {
  account_exists_requires_linking:
    "An account with this email already exists. Sign in with your password, then connect Google in Account settings.",
  email_not_verified: "Your Google account's email isn't verified. Sign in with your password instead.",
  sso_cancelled: "Google sign-in was cancelled.",
  sso_failed: "Google sign-in didn't work. Please try again.",
};

const LINK_MESSAGES: Record<string, string> = {
  sso_cancelled: "Connecting Google was cancelled.",
  sso_failed: "Connecting Google didn't work. Please try again.",
  email_not_verified: "Your account's email and your Google email must both be verified.",
  google_email_mismatch: "Choose the Google account that uses the same email as this account.",
  google_in_use: "That Google account is already connected to another account.",
};

type Code = string | string[] | undefined;

const messageFor = (messages: Record<string, string>, code: Code) =>
  typeof code === "string" && Object.hasOwn(messages, code) ? messages[code] : null;

export const loginErrorMessage = (code: Code) => messageFor(LOGIN_MESSAGES, code);
export const linkErrorMessage = (code: Code) => messageFor(LINK_MESSAGES, code);
