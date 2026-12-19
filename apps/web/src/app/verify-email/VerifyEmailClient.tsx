"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { apiClient } from "@/lib/api-client";

export function VerifyEmailClient({ token }: { token: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const verify = async () => {
    setLoading(true);
    setError(null);
    const res = await apiClient("/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) });
    if (res.error) setError(res.error);
    else setDone(true);
    setLoading(false);
  };

  // refresh() drops cached pages that still show the "verify your email" banner.
  const goToWorkspaces = () => {
    router.push("/organizations");
    router.refresh();
  };

  return (
    <div className="space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {done ? (
        <>
          <Alert variant="success">
            <AlertDescription>Your email is verified.</AlertDescription>
          </Alert>
          <Button className="w-full" onClick={goToWorkspaces}>Continue</Button>
        </>
      ) : (
        <>
          <Button className="w-full" onClick={verify} disabled={loading}>
            {loading ? "Verifying..." : "Verify email"}
          </Button>
          {error && (
            <Button variant="outline" className="w-full" onClick={goToWorkspaces}>Back to the app</Button>
          )}
        </>
      )}
    </div>
  );
}
