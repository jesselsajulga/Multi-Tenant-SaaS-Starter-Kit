"use client";

import { ServerCrash } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";

export default function WorkspaceError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <EmptyState
      icon={ServerCrash}
      title="Something went wrong"
      description="We couldn't load this page. Try again."
      action={<Button onClick={() => retry()}>Try again</Button>}
    />
  );
}
