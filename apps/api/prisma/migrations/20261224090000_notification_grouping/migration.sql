-- Repeated activity ("uploaded 12 files") updates one unread notification.
-- The table's existing grants and RLS policy cover the new columns.
ALTER TABLE "Notification" ADD COLUMN "groupKey" TEXT;
ALTER TABLE "Notification" ADD COLUMN "itemCount" INTEGER NOT NULL DEFAULT 1;

CREATE INDEX "Notification_userId_groupKey_idx" ON "Notification"("userId", "groupKey");
