-- Telegram : chaque nouvelle mission proposée attend la validation du dirigeant (Lancer / Annuler).
CREATE TABLE "telegram_pending_missions" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "cost_cap_micros" INTEGER,
    "follow_up_of" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ(3),

    CONSTRAINT "telegram_pending_missions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "telegram_pending_missions_org_id_chat_id_status_idx" ON "telegram_pending_missions"("org_id", "chat_id", "status");
