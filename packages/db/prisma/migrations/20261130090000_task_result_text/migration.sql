-- Résultat complet d'une mission (le résumé des événements reste limité à 280 caractères).
ALTER TABLE "tasks" ADD COLUMN "result_text" TEXT;
