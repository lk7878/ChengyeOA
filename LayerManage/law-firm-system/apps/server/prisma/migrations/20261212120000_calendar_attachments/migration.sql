CREATE TABLE "calendar_attachment" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "ownerId" TEXT NOT NULL,
  "eventId" TEXT,
  "name" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" > 0 AND "size" <= 10485760),
  "bytes" BYTEA NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removedAt" TIMESTAMP(3),
  CONSTRAINT "calendar_attachment_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "calendar_event"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "calendar_attachment_eventId_removedAt_idx" ON "calendar_attachment"("eventId", "removedAt");
CREATE INDEX "calendar_attachment_ownerId_createdAt_idx" ON "calendar_attachment"("ownerId", "createdAt");
