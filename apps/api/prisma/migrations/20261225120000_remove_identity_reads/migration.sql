-- Deploy the code before this migration: the previous version joins "User" as app_user to show
-- who sent an invitation.

-- app_user could list every user's email and every workspace's name. Nothing needs that now:
-- the invitation list reads its senders' emails as app_system.
REVOKE SELECT ("id", "name") ON "Organization" FROM app_user;
REVOKE SELECT ("id", "email") ON "User" FROM app_user;

-- Never used: workspaces create their own subscription row as app_user.
REVOKE INSERT ON "Subscription" FROM app_system;
