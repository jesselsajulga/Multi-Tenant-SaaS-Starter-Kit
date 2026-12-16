"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

export function ProjectTabs({ organizationId, projectId }: { organizationId: string; projectId: string }) {
  const pathname = usePathname();
  const base = `/organizations/${organizationId}/projects/${projectId}`;
  const tabs = [
    { label: "Files", href: base, active: pathname === base },
    { label: "Settings", href: `${base}/settings`, active: pathname === `${base}/settings` },
  ];

  return (
    <nav aria-label="Project sections" className="flex gap-1 border-b border-border">
      {tabs.map((tab) => (
        <Link
          key={tab.href}
          href={tab.href}
          aria-current={tab.active ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            tab.active
              ? "border-primary text-foreground"
              : "border-transparent text-muted-foreground hover:text-foreground"
          )}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
