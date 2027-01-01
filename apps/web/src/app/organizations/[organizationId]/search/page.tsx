import { SearchX } from "lucide-react";
import { SearchPanel } from "@/components/search/SearchPanel";
import { EmptyState } from "@/components/ui/empty-state";
import { getAiEnabled } from "@/lib/ai";
import { requireOrganizationAccess, requireSession } from "@/lib/auth";

export default async function SearchPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = await params;
  await requireSession();
  await requireOrganizationAccess(organizationId);
  const enabled = await getAiEnabled(organizationId);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-foreground">Search documents</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Documents in this workspace are processed by Voyage AI to make them searchable.
        </p>
      </div>
      {enabled ? (
        <SearchPanel organizationId={organizationId} />
      ) : (
        <EmptyState
          icon={SearchX}
          title="Search isn't available"
          description="Document search is not enabled for this workspace."
        />
      )}
    </div>
  );
}
