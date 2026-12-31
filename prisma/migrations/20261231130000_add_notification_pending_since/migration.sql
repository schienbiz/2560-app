-- AlterTable: tell "being sent, result unknown" apart from "delivered".
--
-- The row used to be written before sending and removed on failure, so a process
-- killed in between left a row that looked delivered: that alert was never sent.
--
-- NULL means settled. Every existing row, and every row the previous version of
-- the code writes while a deploy is rolling over, is therefore already correct:
-- no backfill, and nothing old is ever sent again. Nullable, so applying this
-- ahead of the code is safe.
ALTER TABLE "SignalNotification" ADD COLUMN "pending_since" TIMESTAMP(3);
