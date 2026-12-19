import Link from "next/link";
import { AuthCard } from "@/components/auth/AuthCard";
import { ResetPasswordForm } from "./ResetPasswordForm";

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;

  return (
    <AuthCard title="Choose a new password" description="You'll be signed out everywhere else.">
      {typeof token === "string" && token ? (
        <ResetPasswordForm token={token} />
      ) : (
        <p className="text-center text-sm text-zinc-600">This link is incomplete. Open it from the email again.</p>
      )}
      <p className="mt-6 text-center text-sm">
        <Link href="/forgot-password" className="font-medium text-blue-600 hover:text-blue-500">
          Request a new link
        </Link>
      </p>
    </AuthCard>
  );
}
