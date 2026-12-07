-- Mission récurrente créée depuis la messagerie : conversation qui reçoit chaque compte rendu.
ALTER TABLE "schedules" ADD COLUMN "notify_chat_id" TEXT;
