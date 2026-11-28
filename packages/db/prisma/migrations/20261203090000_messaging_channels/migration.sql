-- Messagerie multi-canal (Telegram, WhatsApp, Messenger) : état des conversations, liens, boîte d'entrée.

-- État d'une conversation : agent courant, saisie attendue (correction, suite, avis), briefing.
CREATE TABLE "chat_states" (
    "chat_id" TEXT NOT NULL,
    "org_id" UUID NOT NULL,
    "agent_id" TEXT,
    "awaiting" TEXT,
    "fresh" BOOLEAN NOT NULL DEFAULT false,
    "briefing_hour" INTEGER DEFAULT 8,
    "briefing_tz" TEXT NOT NULL DEFAULT 'Europe/Paris',
    "last_briefing_on" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_states_pkey" PRIMARY KEY ("chat_id")
);
CREATE INDEX "chat_states_org_id_idx" ON "chat_states"("org_id");

-- Suivi en direct : message de progression mis à jour pendant la mission.
ALTER TABLE "telegram_threads" ADD COLUMN "progress_message_id" TEXT;
ALTER TABLE "telegram_threads" ADD COLUMN "progress_text" TEXT;

-- Proposition de mission récurrente (planification validée par le dirigeant).
ALTER TABLE "telegram_pending_missions" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'mission';
ALTER TABLE "telegram_pending_missions" ADD COLUMN "schedule_spec" JSONB;

-- WhatsApp / Messenger (API Meta) : identifiants chiffrés, conversation reliée par code.
CREATE TABLE "channel_links" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "config_sealed" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "verify_token" TEXT NOT NULL,
    "link_code" TEXT NOT NULL,
    "chat_id" TEXT,
    "agent_id" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_approval_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_links_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "channel_links_org_id_channel_key" ON "channel_links"("org_id", "channel");

-- Messages reçus par webhook (API), traités par le worker (seul à disposer du modèle).
CREATE TABLE "channel_inbox" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "channel_inbox_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "channel_inbox_processed_at_received_at_idx" ON "channel_inbox"("processed_at", "received_at");
