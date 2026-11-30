-- Messagerie : conversation directe avec Claude (assistant généraliste) et modèle choisi.
ALTER TABLE "chat_states" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE "chat_states" ADD COLUMN "claude_model" TEXT;
