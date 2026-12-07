#!/usr/bin/env bash
# Sauvegarde de la base (format custom pg_dump), conservée 14 jours dans backups/, puis des
# environnements de travail des agents Claude Code (fichiers, sessions, mémoire), conservés 7 jours.
# Restauration : voir docs/DEPLOIEMENT-HOSTINGER.md (§ Restaurer).
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$APP_DIR/.env.production"
# shellcheck source=infra/deploy/common.sh
source "$APP_DIR/infra/deploy/common.sh"

mkdir -p "$APP_DIR/backups"
chmod 700 "$APP_DIR/backups"
FILE="$APP_DIR/backups/companyos-$(date -u +%Y%m%dT%H%M%SZ).dump"
compose exec -T postgres pg_dump -U companyos -Fc companyos >"$FILE.tmp"
mv "$FILE.tmp" "$FILE"
chmod 600 "$FILE"
find "$APP_DIR/backups" -name 'companyos-*.dump' -mtime +14 -delete
echo "$(date -u +%FT%TZ) sauvegarde OK : $FILE ($(du -h "$FILE" | cut -f1))"

# Environnements des agents Claude Code : dossier de travail, sessions et mémoire de chaque agent
# (sans les dépendances ni les caches, réinstallables). Un échec ici n'invalide pas la sauvegarde
# de la base. Taille maximale par archive : AGENT_BACKUP_MAX_MB (1024 par défaut).
backup_agents() {
  local stamp max ws out size
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  max="$(envget AGENT_BACKUP_MAX_MB)"
  case "$max" in '' | *[!0-9]*) max=1024 ;; esac
  for ws in ws-1 ws-2 ws-3 ws-4 ws-5 ws-6; do
    [ -n "$(compose --profile agents ps -q --status running "$ws" 2>/dev/null)" ] || continue
    out="$APP_DIR/backups/agent-$ws-$stamp.tar.gz"
    if compose --profile agents exec -T "$ws" tar -czf - -C /data \
      --exclude=node_modules --exclude=.venv --exclude=venv --exclude=__pycache__ \
      --exclude=.cache --exclude=target --exclude='*.pyc' \
      --ignore-failed-read work claude home >"$out.tmp" 2>/dev/null; then
      size=$(($(stat -c %s "$out.tmp") / 1048576))
      if [ "$size" -gt "$max" ]; then
        rm -f "$out.tmp"
        echo "$(date -u +%FT%TZ) environnement $ws non sauvegardé : ${size} Mo (limite ${max} Mo)"
      else
        mv "$out.tmp" "$out" && chmod 600 "$out"
        echo "$(date -u +%FT%TZ) environnement $ws sauvegardé : ${size} Mo"
      fi
    else
      rm -f "$out.tmp"
      echo "$(date -u +%FT%TZ) environnement $ws : sauvegarde impossible"
    fi
  done
  find "$APP_DIR/backups" -name 'agent-ws-*.tar.gz' -mtime +7 -delete
}
backup_agents || echo "$(date -u +%FT%TZ) sauvegarde des environnements d'agents : erreur ignorée"
