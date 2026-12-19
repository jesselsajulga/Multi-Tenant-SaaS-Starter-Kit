"use client";

import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { apiClient } from "@/lib/api-client";

export function VerifyEmailBanner({ email }: { email: string }) {
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const resend = async () => {
    setSending(true);
    setResult(null);
    const res = await apiClient("/auth/verify-email/resend", { method: "POST" });
    setResult(res.error ?? (res.emailSent ? "Verification email sent." : "The email could not be sent. Try again later."));
    setSending(false);
  };

  return (
    <Alert variant="warning" className="mb-6">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>
          Verify your email to create workspaces and work with others. We sent a link to{" "}
          <span className="font-medium break-all">{email}</span>.
          <span role="status" className="block">{result}</span>
        </span>
        <Button variant="outline" size="sm" onClick={resend} disabled={sending}>
          {sending ? "Sending..." : "Resend email"}
        </Button>
      </AlertDescription>
    </Alert>
  );
}
