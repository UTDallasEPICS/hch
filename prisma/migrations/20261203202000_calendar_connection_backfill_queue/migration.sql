ALTER TABLE "CalendarConnection"
ADD COLUMN "backfillPending" BOOLEAN NOT NULL DEFAULT false;
