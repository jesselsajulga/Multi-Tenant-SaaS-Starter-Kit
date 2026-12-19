import Link from "next/link";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/auth/LoginForm";
import { getServerSession } from "@/lib/auth";
import { safeReturnTo } from "@/lib/safe-redirect";
import { loginErrorMessage } from "@/lib/sso-errors";
import { Alert, AlertDescription } from "@/components/ui/alert";

export default async function LoginPage({
  searchParams,
}: {
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const resolvedSearchParams = searchParams ? await searchParams : {};
  const returnTo = typeof resolvedSearchParams.returnTo === "string" ? resolvedSearchParams.returnTo : undefined;

  const session = await getServerSession();
  if (session) {
    redirect(safeReturnTo(returnTo));
  }

  const NEXT_PUBLIC_API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";
  const signupHref = returnTo ? `/signup?returnTo=${encodeURIComponent(returnTo)}` : "/signup";
  const ssoError = loginErrorMessage(resolvedSearchParams.error);

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 font-sans text-zinc-900">
      <div className="w-full max-w-sm rounded-lg border border-zinc-200 bg-white p-8 shadow-sm">
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-semibold">Welcome back</h1>
          <p className="mt-2 text-sm text-zinc-500">Sign in to your account</p>
        </div>

        {ssoError && (
          <Alert variant="destructive" className="mb-4">
            <AlertDescription>{ssoError}</AlertDescription>
          </Alert>
        )}

        <LoginForm />

        <p className="mt-4 text-center text-sm">
          <Link href="/forgot-password" className="font-medium text-blue-600 hover:text-blue-500">
            Forgot password?
          </Link>
        </p>

        <div className="my-6 flex items-center">
          <div className="flex-1 border-t border-zinc-200"></div>
          <span className="px-4 text-xs text-zinc-500">or</span>
          <div className="flex-1 border-t border-zinc-200"></div>
        </div>

        <div className="space-y-3">
          <form method="GET" action={`${NEXT_PUBLIC_API_URL}/auth/sso/google`}>
            <button 
              type="submit"
              className="flex w-full items-center justify-center rounded-md border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus:ring-2 focus:ring-zinc-900 focus:ring-offset-2"
            >
              Continue with Google
            </button>
          </form>
          {/* We can add Microsoft/Generic OIDC later, they are not configured yet */}
        </div>

        <p className="mt-6 text-center text-sm text-zinc-600">
          Don&apos;t have an account?{" "}
          <Link href={signupHref} className="font-medium text-blue-600 hover:text-blue-500">
            Sign up
          </Link>
        </p>
      </div>
    </div>
  );
}
