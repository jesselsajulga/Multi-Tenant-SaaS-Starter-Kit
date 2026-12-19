import { redirect } from "next/navigation";
import { AuthCard } from "@/components/auth/AuthCard";
import { getServerSession } from "@/lib/auth";
import { VerifyEmailClient } from "./VerifyEmailClient";

export default async function VerifyEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await searchParams;

  if (typeof token !== "string" || !token) {
    return (
      <AuthCard title="Verify your email">
        <p className="text-center text-sm text-zinc-600">This link is incomplete. Open it from the email again.</p>
      </AuthCard>
    );
  }

  // Only the signed-in account itself can be verified (see POST /auth/verify-email).
  const session = await getServerSession();
  if (!session) {
    redirect(`/login?returnTo=${encodeURIComponent(`/verify-email?token=${encodeURIComponent(token)}`)}`);
  }

  return (
    <AuthCard title="Verify your email" description={`Signed in as ${session.user.email}`}>
      <VerifyEmailClient token={token} />
    </AuthCard>
  );
}
