-- Infrastructure multi-agents : environnements de travail isolés (agents Claude Code), travaux,
-- fichiers livrés, messages entre agents, dépendances entre tâches (orchestrateur), alertes poussées.

-- Environnement de travail (un conteneur + un volume) ; au plus un agent par environnement.
CREATE TABLE "workspaces" (
    "slot" TEXT NOT NULL,
    "org_id" UUID,
    "agent_id" TEXT,
    "last_seen_at" TIMESTAMPTZ(3),
    "runner_version" TEXT,
    "sdk_version" TEXT,
    "info" JSONB,
    "offline_alerted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("slot")
);
CREATE UNIQUE INDEX "workspaces_agent_id_key" ON "workspaces"("agent_id");

-- Travail confié à un environnement : une exécution (run) d'une mission par un agent Claude Code.
CREATE TABLE "workspace_jobs" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "slot" TEXT NOT NULL,
    "agent_id" TEXT NOT NULL,
    "task_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "prompt" TEXT NOT NULL,
    "system_append" TEXT NOT NULL,
    "model" TEXT,
    "effort" TEXT,
    "limits" JSONB NOT NULL,
    "resume_session_id" TEXT,
    "session_id" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "heal_attempts" INTEGER NOT NULL DEFAULT 0,
    "llm_seq" INTEGER NOT NULL DEFAULT 0,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "progress" JSONB NOT NULL DEFAULT '[]',
    "result_status" TEXT,
    "result_text" TEXT,
    "error_code" TEXT,
    "cancel_requested" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_at" TIMESTAMPTZ(3),
    "heartbeat_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "workspace_jobs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "workspace_jobs_run_id_key" ON "workspace_jobs"("run_id");
CREATE INDEX "workspace_jobs_slot_status_created_at_idx" ON "workspace_jobs"("slot", "status", "created_at");
CREATE INDEX "workspace_jobs_org_id_created_at_idx" ON "workspace_jobs"("org_id", "created_at");

-- Fichiers livrés par une mission (remis sur la messagerie et dans le QG).
CREATE TABLE "task_files" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_files_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "task_files_org_id_task_id_idx" ON "task_files"("org_id", "task_id");

-- Messages entre agents (information partagée ; une demande de travail reste une mission).
CREATE TABLE "agent_messages" (
    "id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "from_agent_id" TEXT NOT NULL,
    "to_agent_id" TEXT,
    "task_id" UUID,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_messages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "agent_messages_org_id_to_agent_id_created_at_idx" ON "agent_messages"("org_id", "to_agent_id", "created_at");

-- Accusés de lecture par destinataire (un message « à tous » est lu séparément par chacun).
CREATE TABLE "agent_message_reads" (
    "message_id" UUID NOT NULL,
    "agent_id" TEXT NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_message_reads_pkey" PRIMARY KEY ("message_id", "agent_id")
);

-- Orchestrateur : plan de tâches avec dépendances (une tâche ne démarre qu'après ses prérequis).
ALTER TABLE "tasks" ADD COLUMN "depends_on" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "tasks" ADD COLUMN "plan_key" TEXT;

-- Alertes d'infrastructure poussées sur la messagerie (curseur par conversation).
ALTER TABLE "chat_states" ADD COLUMN "last_alert_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
