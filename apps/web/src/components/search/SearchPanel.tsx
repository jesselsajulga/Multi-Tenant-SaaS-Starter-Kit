"use client";

import { useState } from "react";
import Link from "next/link";
import { Download, FileSearch, Search } from "lucide-react";
import { downloadFile } from "@/components/files/FileRowActions";
import { projectPath } from "@/components/files/types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { apiClient } from "@/lib/api-client";

interface SearchResult {
  fileId: string;
  fileName: string;
  projectId: string;
  projectName: string;
  page: number | null;
  heading: string | null;
  content: string;
}

type SearchState =
  | { status: "start" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "done"; results: SearchResult[]; keywordOnly: boolean };

export function SearchPanel({ organizationId }: { organizationId: string }) {
  const [state, setState] = useState<SearchState>({ status: "start" });
  const loading = state.status === "loading";

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get("query")).trim();
    if (!query || loading) return;

    setState({ status: "loading" });
    const res = await apiClient(`/organizations/${organizationId}/search`, {
      method: "POST",
      body: JSON.stringify({ query }),
    });
    if (res.error) {
      const message = res.status === 429 ? "Too many searches. Wait a minute and try again." : res.error;
      setState({ status: "error", message });
      return;
    }
    setState({ status: "done", results: res.results, keywordOnly: res.keywordOnly });
  };

  return (
    <div className="space-y-6">
      <form role="search" onSubmit={handleSubmit} className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor="document-query" className="sr-only">Question or keywords</label>
        <Input
          id="document-query"
          name="query"
          type="search"
          required
          maxLength={500}
          autoComplete="off"
          placeholder="How long do refunds take?"
        />
        <Button type="submit" disabled={loading}>
          <Search className="mr-2 h-4 w-4" aria-hidden="true" /> {loading ? "Searching…" : "Search"}
        </Button>
      </form>

      <p role="status" className="sr-only">
        {loading && "Searching"}
        {state.status === "done" && `${state.results.length} ${state.results.length === 1 ? "result" : "results"}`}
      </p>

      {loading && (
        <div className="space-y-3" aria-hidden="true">
          {[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 w-full" />)}
        </div>
      )}

      {state.status === "error" && (
        <Alert variant="destructive">
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
      )}

      {state.status === "done" && (
        <>
          {state.keywordOnly && (
            <Alert variant="warning">
              <AlertDescription>
                Search by meaning is unavailable right now. These results match your words only.
              </AlertDescription>
            </Alert>
          )}
          {state.results.length === 0 ? (
            <EmptyState
              icon={FileSearch}
              title="No results"
              description="Try other words. New files can take a few minutes to become searchable."
            />
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border bg-card">
              {state.results.map((result, i) => (
                <ResultItem key={i} organizationId={organizationId} result={result} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function ResultItem({ organizationId, result }: { organizationId: string; result: SearchResult }) {
  const { toast } = useToast();

  const handleDownload = async () => {
    const failure = await downloadFile(organizationId, result.projectId, result.fileId);
    if (failure) toast({ title: failure, variant: "destructive" });
  };

  return (
    <li className="p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="break-words text-sm font-semibold text-foreground">{result.fileName}</h2>
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            {result.page !== null && <span>Page {result.page}</span>}
            {result.heading && <span className="break-words">{result.heading}</span>}
            <Link href={projectPath(organizationId, result.projectId)} className="hover:text-foreground hover:underline">
              {result.projectName}
            </Link>
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={handleDownload} aria-label={`Download ${result.fileName}`}>
          <Download className="h-4 w-4 sm:mr-2" aria-hidden="true" />
          <span className="hidden sm:inline">Download</span>
        </Button>
      </div>
      <p className="mt-3 whitespace-pre-wrap break-words text-sm text-foreground">{result.content}</p>
    </li>
  );
}
