import { ReactNode } from "react";
import { Sidebar } from "@/components/shell/Sidebar";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Header } from "@/components/shell/Header";
import { getAiEnabled } from "@/lib/ai";
import { requireSession, requireOrganizationAccess, getUserOrganizations } from "@/lib/auth";

interface OrganizationLayoutProps {
  children: ReactNode;
  params: Promise<{
    organizationId: string;
  }>;
}

import { AppShell } from "@/components/layout/app-shell";

export default async function OrganizationLayout({ children, params }: OrganizationLayoutProps) {
  const { organizationId } = await params;

  // 1. Authenticate user
  const session = await requireSession();

  // 2. Authorize organization access
  const context = await requireOrganizationAccess(organizationId);

  // 3. Fetch all organizations for the switcher, and whether to link to Search
  const [organizations, aiEnabled] = await Promise.all([getUserOrganizations(), getAiEnabled(organizationId)]);

  return (
    <AppShell
      header={
        <Header 
          session={session} 
          organizations={organizations} 
          currentOrganizationId={organizationId} 
          aiEnabled={aiEnabled}
        />
      }
      sidebar={
        <Sidebar 
          organizationId={organizationId} 
          role={context.role} 
          aiEnabled={aiEnabled}
        />
      }
    >
      <div className="p-4 md:p-8 max-w-6xl mx-auto w-full">
        {!session.user.emailVerified && <VerifyEmailBanner email={session.user.email} />}
        {children}
      </div>
    </AppShell>
  );
}
