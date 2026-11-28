#!/usr/bin/env bash
# Active les messages vocaux du bot (Telegram, WhatsApp, Messenger) : enregistre la clé de
# transcription (Groq, gratuite : console.groq.com → API Keys), puis redémarre le worker.
#   bash /opt/company-os/infra/deploy/set-voice-key.sh
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$APP_DIR/.env.production"
# shellcheck source=infra/deploy/common.sh
source "$APP_DIR/infra/deploy/common.sh"
[ "$(id -u)" -eq 0 ] || { echo "Lancer en root." >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Installer d'abord : bash infra/deploy/install.sh" >&2; exit 1; }

echo "Collez la clé Groq (console.groq.com → API Keys, commence par gsk_)."
echo "Rien ne s'affiche pendant le collage : c'est normal. Puis appuyez sur Entrée."
read -r -s -p "Clé : " KEY </dev/tty
echo
KEY="$(printf '%s' "$KEY" | tr -d '[:space:]')"
[ -n "$KEY" ] || { echo "Rien reçu." >&2; exit 1; }
echo "Clé reçue : $(mask "$KEY")"
# Vérification (liste des modèles : gratuite). La clé passe par un fichier temporaire.
HDR="$(mktemp)"
chmod 600 "$HDR"
printf 'Authorization: Bearer %s\n' "$KEY" >"$HDR"
CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -H @"$HDR" \
  https://api.groq.com/openai/v1/models || echo 000)"
rm -f "$HDR"
case "$CODE" in
  200) echo "Vérification : clé VALIDE." ;;
  401 | 403) echo "Clé REFUSÉE (HTTP $CODE). Rien n'a été modifié." >&2; exit 1 ;;
  *) echo "Vérification impossible (HTTP $CODE). Enregistrement quand même possible." >&2 ;;
esac
read -r -p "Enregistrer cette clé ? (o/n) : " OK </dev/tty
[ "$OK" = "o" ] || [ "$OK" = "O" ] || { echo "Annulé."; exit 0; }
TMP="$(mktemp "$APP_DIR/.env.production.XXXXXX")"
chmod 600 "$TMP"
grep -v '^STT_API_KEY=' "$ENV_FILE" >"$TMP" || true
printf 'STT_API_KEY=%s\n' "$KEY" >>"$TMP"
mv "$TMP" "$ENV_FILE"
chmod 600 "$ENV_FILE"
echo "Clé enregistrée. Redémarrage du worker…"
compose up -d --no-deps --force-recreate worker
echo "Fait : envoie un message vocal à ton bot."
