import {
  Mail,
  CheckCircle2,
  XCircle,
  UserMinus,
  FolderMinus,
  FolderPlus,
  Upload,
  Trash2,
  Bell,
  type LucideIcon,
} from "lucide-react";

export interface NotificationPresentation {
  icon: LucideIcon;
  iconBgColor: string;
  iconColor: string;
  badgeLabel: string;
  defaultTitle: string;
}

export function getNotificationPresentation(type: string): NotificationPresentation {
  switch (type) {
    case "MEMBER_INVITATION":
    case "WORKSPACE_INVITATION":
      return {
        icon: Mail,
        iconBgColor: "bg-blue-50",
        iconColor: "text-blue-600",
        badgeLabel: "Invitation",
        defaultTitle: "Workspace Invitation",
      };

    case "WORKSPACE_INVITATION_ACCEPTED":
      return {
        icon: CheckCircle2,
        iconBgColor: "bg-green-50",
        iconColor: "text-green-600",
        badgeLabel: "Accepted",
        defaultTitle: "Invitation Accepted",
      };

    case "WORKSPACE_INVITATION_REVOKED":
      return {
        icon: XCircle,
        iconBgColor: "bg-amber-50",
        iconColor: "text-amber-600",
        badgeLabel: "Revoked",
        defaultTitle: "Invitation Revoked",
      };

    case "WORKSPACE_MEMBER_REMOVED":
      return {
        icon: UserMinus,
        iconBgColor: "bg-red-50",
        iconColor: "text-red-600",
        badgeLabel: "Access Removed",
        defaultTitle: "Access Removed",
      };

    case "PROJECT_MEMBER_REMOVED":
      return {
        icon: FolderMinus,
        iconBgColor: "bg-purple-50",
        iconColor: "text-purple-600",
        badgeLabel: "Project Removed",
        defaultTitle: "Project Access Removed",
      };

    case "WORKSPACE_DELETED":
      return {
        icon: Trash2,
        iconBgColor: "bg-red-50",
        iconColor: "text-red-600",
        badgeLabel: "Deleted",
        defaultTitle: "Workspace Deleted",
      };

    case "PROJECT_CREATED":
      return {
        icon: FolderPlus,
        iconBgColor: "bg-green-50",
        iconColor: "text-green-600",
        badgeLabel: "Project",
        defaultTitle: "Project created",
      };

    case "PROJECT_DELETED":
      return {
        icon: FolderMinus,
        iconBgColor: "bg-red-50",
        iconColor: "text-red-600",
        badgeLabel: "Project",
        defaultTitle: "Project deleted",
      };

    case "FOLDER_CREATED":
      return {
        icon: FolderPlus,
        iconBgColor: "bg-blue-50",
        iconColor: "text-blue-600",
        badgeLabel: "Folder",
        defaultTitle: "Folder created",
      };

    case "FOLDER_DELETED":
      return {
        icon: FolderMinus,
        iconBgColor: "bg-red-50",
        iconColor: "text-red-600",
        badgeLabel: "Folder",
        defaultTitle: "Folder deleted",
      };

    case "FILE_UPLOADED":
      return {
        icon: Upload,
        iconBgColor: "bg-blue-50",
        iconColor: "text-blue-600",
        badgeLabel: "File",
        defaultTitle: "File uploaded",
      };

    case "FILE_DELETED":
      return {
        icon: Trash2,
        iconBgColor: "bg-red-50",
        iconColor: "text-red-600",
        badgeLabel: "File",
        defaultTitle: "File deleted",
      };

    default:
      return {
        icon: Bell,
        iconBgColor: "bg-zinc-100",
        iconColor: "text-zinc-600",
        badgeLabel: "Notice",
        defaultTitle: "Notification",
      };
  }
}
