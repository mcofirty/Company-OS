-- Action d'administration proposée depuis la messagerie (exécutée seulement après validation).
ALTER TABLE "telegram_pending_missions" ADD COLUMN "admin_action" JSONB;
