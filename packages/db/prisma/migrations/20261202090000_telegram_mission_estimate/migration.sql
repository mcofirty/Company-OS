-- Estimation affichée au lancement de la mission (message « MISSION LANCÉE »).
ALTER TABLE "telegram_pending_missions" ADD COLUMN "estimate_micros" INTEGER;
