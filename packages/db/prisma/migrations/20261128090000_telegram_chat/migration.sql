-- Conversation Telegram : réponses directes de l'agent (contexte, audit, coût).
CREATE TABLE "telegram_messages" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "model" TEXT,
    "cost_micros" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_messages_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "telegram_messages_org_id_chat_id_created_at_idx" ON "telegram_messages"("org_id", "chat_id", "created_at");
