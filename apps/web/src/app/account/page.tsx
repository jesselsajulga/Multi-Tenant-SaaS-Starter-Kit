import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireSession } from "@/lib/auth";
import { linkErrorMessage } from "@/lib/sso-errors";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import { UserMenu } from "@/components/shell/UserMenu";
import { ChangePasswordForm } from "./ChangePasswordForm";
import { ConnectGoogleForm } from "./ConnectGoogleForm";

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const session = await requireSession();
  const { googleConnected, emailVerified } = session.user;
  // A repeated callback can fail after the first one connected the account.
  const linkError = googleConnected ? null : linkErrorMessage((await searchParams).error);

  return (
    <div className="min-h-screen bg-zinc-50 flex flex-col font-sans text-zinc-900">
      <header className="h-14 border-b border-zinc-200 bg-white flex items-center justify-between px-6">
        <Link
          href="/organizations"
          className="flex items-center gap-2 text-sm font-medium text-zinc-500 hover:text-zinc-900 transition-colors"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          <span>Workspaces</span>
        </Link>
        <div className="flex items-center gap-4">
          <NotificationBell />
          <UserMenu session={session} />
        </div>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto p-6 md:p-8">
        {!session.user.emailVerified && <VerifyEmailBanner email={session.user.email} />}
        <h1 className="text-2xl font-semibold tracking-tight">Account settings</h1>
        <p className="mt-1 mb-8 text-sm text-zinc-500 break-all">{session.user.email}</p>

        <section className="rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
          <h2 className="text-lg font-semibold">Change password</h2>
          <p className="mt-1 mb-6 text-sm text-zinc-500">
            Your other devices will be signed out. Forgot it, or signed up with Google?{" "}
            <Link href="/forgot-password" className="font-medium text-blue-600 hover:text-blue-500">
              Get a reset link
            </Link>
            .
          </p>
          <ChangePasswordForm />
        </section>

        <section className="mt-6 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
          <h2 className="text-lg font-semibold">Google sign-in</h2>
          {linkError && (
            <Alert variant="destructive" className="mt-4">
              <AlertDescription>{linkError}</AlertDescription>
            </Alert>
          )}
          <p className="mt-1 text-sm text-zinc-500">
            {googleConnected
              ? "Connected. You can sign in with Google."
              : emailVerified
                ? "Not connected. Confirm your password to connect it."
                : "Verify your email before connecting Google."}
          </p>
          {!googleConnected && emailVerified && (
            <div className="mt-6">
              <ConnectGoogleForm />
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
