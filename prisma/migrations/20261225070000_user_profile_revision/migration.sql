-- Monotonic revision of profile writes broadcast as updated-user (SCRUM-90).
ALTER TABLE "user" ADD COLUMN "profileRevision" INTEGER NOT NULL DEFAULT 0;
