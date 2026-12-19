"use client";

import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiClient } from "@/lib/api-client";

export function ChangePasswordForm() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setDone(false);
    const res = await apiClient("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    if (res.error) {
      setError(res.error);
    } else {
      setDone(true);
      setCurrentPassword("");
      setNewPassword("");
    }
    setLoading(false);
  };

  return (
    <form onSubmit={handleSubmit} className="max-w-sm space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {done && (
        <Alert variant="success">
          <AlertDescription>Password changed. Your other devices were signed out.</AlertDescription>
        </Alert>
      )}
      <div>
        <label htmlFor="current-password" className="block text-sm font-medium text-zinc-700">Current password</label>
        <Input
          id="current-password"
          type="password"
          autoComplete="current-password"
          required
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          className="mt-1"
        />
      </div>
      <div>
        <label htmlFor="new-password" className="block text-sm font-medium text-zinc-700">New password</label>
        <Input
          id="new-password"
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          className="mt-1"
        />
        <p className="mt-1 text-xs text-zinc-500">At least 8 characters.</p>
      </div>
      <Button type="submit" disabled={loading}>
        {loading ? "Saving..." : "Change password"}
      </Button>
    </form>
  );
}
