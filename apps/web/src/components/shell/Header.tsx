import { OrganizationSwitcher } from "./OrganizationSwitcher";
import { UserMenu } from "./UserMenu";
import { MobileNav } from "./MobileNav";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import type { SessionData, OrganizationContext } from "@/lib/auth";

interface HeaderProps {
  session: SessionData;
  organizations: OrganizationContext[];
  currentOrganizationId: string;
  aiEnabled: boolean;
}

export function Header({ session, organizations, currentOrganizationId, aiEnabled }: HeaderProps) {
  return (
    <header className="flex items-center justify-between w-full">
      <div className="flex items-center gap-2 md:gap-4">
        <MobileNav organizationId={currentOrganizationId} role={organizations.find(o => o.organization.id === currentOrganizationId)?.role || "MEMBER"} aiEnabled={aiEnabled} />
        <OrganizationSwitcher 
          organizations={organizations} 
          currentOrganizationId={currentOrganizationId} 
        />
      </div>

      <div className="flex items-center gap-4 text-zinc-500">
        <NotificationBell />
        
        <UserMenu session={session} />
      </div>
    </header>
  );
}
