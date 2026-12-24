"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Clock, XCircle, MailCheck, Send } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

export interface InvitationData {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  inviter: {
    email: string;
  };
}

interface InvitationsListProps {
  organizationId: string;
  invitations: InvitationData[];
  isOwner: boolean;
}

export function InvitationsList({ organizationId, invitations, isOwner }: InvitationsListProps) {
  const router = useRouter();

  // State for destructive revocation confirmation dialog
  const [confirmInvitation, setConfirmInvitation] = useState<{ id: string; email: string } | null>(null);
  const [isRevoking, setIsRevoking] = useState(false);
  const [isRevokeSuccess, setIsRevokeSuccess] = useState(false);
  const [revokeEmailFailed, setRevokeEmailFailed] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  // Result of the last Resend, shown on its row.
  const [resend, setResend] = useState<{ id: string; state: "sending" | "sent" | "failed"; message?: string } | null>(null);

  const handleResend = async (id: string) => {
    if (resend?.state === "sending") return;
    setResend({ id, state: "sending" });
    try {
      const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";
      const res = await fetch(`${API_URL}/organizations/${organizationId}/invitations/${id}/resend`, {
        method: "POST",
        credentials: "include",
      });
      const data: { error?: string; emailSent?: boolean } = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Unable to resend this invitation.");
      router.refresh(); // new expiry date
      setResend(
        data.emailSent === false
          ? { id, state: "failed", message: "New link created, but the email couldn't be sent." }
          : { id, state: "sent", message: "Invitation resent." }
      );
    } catch (err) {
      setResend({ id, state: "failed", message: (err as Error).message });
    }
  };

  const handleOpenRevokeDialog = (id: string, email: string) => {
    setDialogError(null);
    setIsRevokeSuccess(false);
    setConfirmInvitation({ id, email });
  };

  const handleConfirmRevoke = async () => {
    if (!confirmInvitation || isRevoking || isRevokeSuccess) return;

    setIsRevoking(true);
    setDialogError(null);

    try {
      const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

      // Match standard minimum loading duration from auth & invite flows so the spinner is clearly visible
      const minDelay = new Promise((resolve) => setTimeout(resolve, 2500));

      const fetchPromise = fetch(`${API_URL}/organizations/${organizationId}/invitations/${confirmInvitation.id}`, {
        method: "DELETE",
        credentials: "include",
      });

      const [res] = await Promise.all([fetchPromise, minDelay]);

      if (!res.ok) {
        let errorMessage = "Unable to revoke this invitation. Please try again.";
        try {
          const data = await res.json();
          if (data.error) errorMessage = data.error;
        } catch {
          errorMessage = `Request failed with status ${res.status}`;
        }
        throw new Error(errorMessage);
      }

      // Nothing is sent for an expired invitation, so that is not a failure.
      const data: { emailSent?: boolean } = await res.json().catch(() => ({}));
      const revoked = invitations.find((inv) => inv.id === confirmInvitation.id);
      setRevokeEmailFailed(data.emailSent === false && !!revoked && new Date(revoked.expiresAt) > new Date());

      // Explicit success feedback within modal before auto-close
      setIsRevokeSuccess(true);

      setTimeout(() => {
        router.refresh();
        setConfirmInvitation(null);
        setIsRevokeSuccess(false);
      }, 2000);
    } catch (err) {
      // Keep modal open and display actionable error for retry
      setDialogError((err as Error).message || "Unable to revoke this invitation. Please try again.");
    } finally {
      setIsRevoking(false);
    }
  };

  const pending = invitations.filter((inv) => inv.status === "PENDING");

  if (pending.length === 0) {
    return (
      <Card className="mt-8 bg-zinc-50/50 border-dashed">
        <CardContent className="p-8 text-center">
          <div className="w-8 h-8 rounded-full bg-zinc-100 flex items-center justify-center mx-auto mb-2 text-zinc-400">
            <MailCheck className="w-4 h-4" />
          </div>
          <h3 className="text-xs font-semibold text-zinc-900 mb-0.5">No pending invitations</h3>
          <p className="text-xs text-zinc-500">There are no outstanding invitations for this workspace.</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <Card className="mt-8 overflow-hidden">
        <CardHeader className="pb-4 border-b border-zinc-100">
          <CardTitle className="text-base font-semibold text-zinc-900">Pending Invitations</CardTitle>
          <p className="text-xs text-zinc-500 mt-0.5">
            {pending.length} pending {pending.length === 1 ? "invitation" : "invitations"} awaiting acceptance
          </p>
        </CardHeader>
        
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-zinc-50/80 border-b border-zinc-100 text-[11px] font-semibold text-zinc-500 uppercase tracking-wider">
                  <th className="px-5 py-2.5">Invited Email</th>
                  <th className="px-5 py-2.5">Invited By</th>
                  <th className="px-5 py-2.5">Status</th>
                  <th className="px-5 py-2.5">Expires</th>
                  {isOwner && <th className="px-5 py-2.5 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 text-sm">
                {pending.map((inv) => {
                  const expired = new Date(inv.expiresAt) < new Date();
                  const rowResend = resend?.id === inv.id ? resend : null;
                  return (
                  <tr key={inv.id} className="hover:bg-zinc-50/60 transition-colors">
                    <td className="px-5 py-3 font-medium text-xs text-zinc-900">
                      {inv.email}
                    </td>
                    <td className="px-5 py-3 text-xs text-zinc-500">
                      {inv.inviter?.email || "Workspace Owner"}
                    </td>
                    <td className="px-5 py-3">
                      {expired ? (
                        <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500 font-medium">
                          <Clock className="w-3 h-3 text-zinc-400" />
                          Expired
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs text-amber-700 font-medium">
                          <Clock className="w-3 h-3 text-amber-500" />
                          Pending
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3 text-xs text-zinc-500 font-mono">
                      {new Date(inv.expiresAt).toLocaleDateString(undefined, {
                        month: "short",
                        day: "numeric",
                        year: "numeric"
                      })}
                    </td>
                    {isOwner && (
                      <td className="px-5 py-3 text-right">
                        {rowResend?.message && (
                          <span
                            role="status"
                            className={`mr-2 text-xs ${rowResend.state === "failed" ? "text-red-600" : "text-green-700"}`}
                          >
                            {rowResend.message}
                          </span>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={rowResend?.state === "sending"}
                          onClick={() => handleResend(inv.id)}
                          className="h-7 px-2 text-xs text-zinc-500 hover:text-zinc-900"
                        >
                          <Send className="w-3.5 h-3.5 mr-1" />
                          <span>{rowResend?.state === "sending" ? "Resending..." : "Resend"}</span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleOpenRevokeDialog(inv.id, inv.email)}
                          className="h-7 px-2 text-xs text-zinc-500 hover:text-red-600 hover:bg-red-50"
                        >
                          <XCircle className="w-3.5 h-3.5 mr-1" />
                          <span>Revoke</span>
                        </Button>
                      </td>
                    )}
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmInvitation !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmInvitation(null);
            setIsRevokeSuccess(false);
            setDialogError(null);
          }
        }}
        title="Revoke invitation?"
        description={
          confirmInvitation
            ? `Revoke the pending invitation sent to ${confirmInvitation.email}? The invitation link will no longer work. If it has not expired yet, they will get an email saying so.`
            : ""
        }
        confirmLabel="Revoke invitation"
        loadingLabel="Revoking invitation..."
        successLabel={revokeEmailFailed ? "Revoked, but the email could not be sent" : "Invitation revoked!"}
        variant="destructive"
        isLoading={isRevoking}
        isSuccess={isRevokeSuccess}
        error={dialogError}
        onConfirm={handleConfirmRevoke}
        onCancel={() => {
          setConfirmInvitation(null);
          setIsRevokeSuccess(false);
          setDialogError(null);
        }}
      />
    </>
  );
}
