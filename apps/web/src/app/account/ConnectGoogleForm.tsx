"use client";

import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiClient } from "@/lib/api-client";

export function ConnectGoogleForm() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const res = await apiClient("/auth/sso/google/link", {
      method: "POST",
      body: JSON.stringify({ currentPassword }),
    });
    // Before leaving too: the Back button can restore this page as it was.
    setLoading(false);
    if (res.error) {
      setError(res.error);
    } else {
      window.location.href = res.url;
    }
  };

  return (
    <form onSubmit={handleSubmit} className="max-w-sm space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div>
        <label htmlFor="google-password" className="block text-sm font-medium text-zinc-700">Your password</label>
        <Input
          id="google-password"
          type="password"
          autoComplete="current-password"
          required
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          className="mt-1"
        />
      </div>
      <Button type="submit" disabled={loading}>
        {loading ? "Connecting..." : "Connect Google"}
      </Button>
    </form>
  );
}
