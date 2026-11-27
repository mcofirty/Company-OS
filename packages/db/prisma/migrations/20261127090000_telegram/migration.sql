-- Canal Telegram : bot relié à une conversation, missions envoyées depuis Telegram.
CREATE TABLE "telegram_links" (
    "org_id" UUID NOT NULL,
    "token_sealed" TEXT NOT NULL,
    "bot_name" TEXT,
    "agent_id" TEXT,
    "chat_id" TEXT,
    "link_code" TEXT NOT NULL,
    "update_offset" BIGINT NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "last_approval_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_links_pkey" PRIMARY KEY ("org_id")
);

CREATE TABLE "telegram_threads" (
    "task_id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "replied_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_threads_pkey" PRIMARY KEY ("task_id")
);

CREATE INDEX "telegram_threads_org_id_replied_at_idx" ON "telegram_threads"("org_id", "replied_at");
