#!/usr/bin/env bash
# Environnements de travail des agents Claude Code (ADR-083) : jetons, image, conteneurs.
#   bash infra/deploy/agents.sh ensure        # met tout en place (idempotent)
#   bash infra/deploy/agents.sh ensure quick  # ne fait rien si tout est déjà en place
#   bash infra/deploy/agents.sh status
#   bash infra/deploy/agents.sh stop
# Nombre d'environnements : AGENT_WORKSPACES dans .env.production (0 à 6). Non précisé : choisi
# selon la mémoire du serveur (8 Go ou plus : 4 ; 4 Go : 2 ; moins : 1).
# Un échec ici n'arrête jamais le reste du serveur : le QG fonctionne sans les agents Claude Code.
set -uo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="$APP_DIR/.env.production"
# shellcheck source=infra/deploy/common.sh
source "$APP_DIR/infra/deploy/common.sh"
[ "$(id -u)" -eq 0 ] || { echo "Lancer en root." >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Installer d'abord : bash infra/deploy/install.sh" >&2; exit 1; }
cd "$APP_DIR" || exit 1
ACTION="${1:-ensure}"
QUICK="${2:-}"
STATUS_DIR="$APP_DIR/ops/status"
STAMP="$STATUS_DIR/runner.stamp"
mkdir -p "$STATUS_DIR"

COUNT="$(envget AGENT_WORKSPACES)"
case "$COUNT" in
  0 | 1 | 2 | 3 | 4 | 5 | 6) ;;
  *)
    # Non précisé : selon la mémoire du serveur (un agent au travail peut occuper 1 Go ou plus).
    # Le choix est écrit dans .env.production : le worker n'ouvre que ces environnements-là.
    MEM_MB="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "${MEM_MB:-0}" -ge 7000 ]; then COUNT=4; elif [ "${MEM_MB:-0}" -ge 3500 ]; then COUNT=2; else COUNT=1; fi
    sed -i '/^AGENT_WORKSPACES=/d' "$ENV_FILE"
    echo "AGENT_WORKSPACES=$COUNT" >>"$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "==> Agents Claude Code : $COUNT environnement(s) pour ${MEM_MB} Mo de mémoire (AGENT_WORKSPACES)"
    ;;
esac
WANTED=()
EXTRA=()
for i in 1 2 3 4 5 6; do
  if [ "$i" -le "$COUNT" ]; then WANTED+=("ws-$i"); else EXTRA+=("ws-$i"); fi
done
acompose() { compose --profile agents "$@"; }
now() { date -u +%FT%TZ; }
status() { # état, détail
  printf '{"state":"%s","at":"%s","count":%s,"detail":"%s"}\n' "$1" "$(now)" "$COUNT" \
    "$(printf '%s' "$2" | tr -d '"\\\n\r' | cut -c1-200)" >"$STATUS_DIR/agents.json.tmp" &&
    chmod 644 "$STATUS_DIR/agents.json.tmp" && mv "$STATUS_DIR/agents.json.tmp" "$STATUS_DIR/agents.json"
}
running() { # nombre d'environnements voulus réellement en marche
  local n=0 s
  for s in "${WANTED[@]:-}"; do
    [ -n "$s" ] || continue
    [ -n "$(acompose ps -q --status running "$s" 2>/dev/null)" ] && n=$((n + 1))
  done
  echo "$n"
}
# Empreinte de ce qui compose l'image : reconstruite seulement si elle change.
fingerprint() {
  {
    git rev-parse HEAD:apps/runner HEAD:infra/docker/runner.Dockerfile \
      HEAD:infra/docker/runner-entrypoint.sh 2>/dev/null
    sha256sum pnpm-lock.yaml 2>/dev/null | cut -d' ' -f1
  } | sha256sum | cut -d' ' -f1
}
tokens_missing() {
  local i
  for i in 1 2 3 4 5 6; do
    grep -q "^WS_TOKEN_$i=[0-9a-f]\{48\}$" "$ENV_FILE" || return 0
  done
  return 1
}

ensure_tokens() { # crée les jetons manquants ; ADDED=1 si au moins un a été créé
  local i
  ADDED=0
  for i in 1 2 3 4 5 6; do
    if ! grep -q "^WS_TOKEN_$i=[0-9a-f]\{48\}$" "$ENV_FILE"; then
      sed -i "/^WS_TOKEN_$i=/d" "$ENV_FILE"
      echo "WS_TOKEN_$i=$(openssl rand -hex 24)" >>"$ENV_FILE"
      ADDED=1
    fi
  done
  chmod 600 "$ENV_FILE"
}

case "$ACTION" in
  tokens)
    # Avant le démarrage du worker (update.sh) : il lit ces jetons pour ouvrir sa passerelle.
    ensure_tokens
    exit 0
    ;;
  status)
    echo "Environnements voulus : $COUNT · en marche : $(running)"
    acompose ps --format 'table {{.Service}}\t{{.Status}}' "${WANTED[@]:-ws-1}" 2>/dev/null || true
    exit 0
    ;;
  stop)
    acompose stop ws-1 ws-2 ws-3 ws-4 ws-5 ws-6 >/dev/null 2>&1 || true
    status stopped "arrêt demandé"
    echo "Environnements arrêtés (les fichiers des agents restent sur leurs volumes)."
    exit 0
    ;;
  ensure) ;;
  *)
    echo "Usage : agents.sh ensure [quick] | tokens | status | stop" >&2
    exit 2
    ;;
esac

if [ "$COUNT" -eq 0 ]; then
  acompose stop ws-1 ws-2 ws-3 ws-4 ws-5 ws-6 >/dev/null 2>&1 || true
  status disabled "AGENT_WORKSPACES=0"
  exit 0
fi
FP="$(fingerprint)"
FAILED="$STATUS_DIR/runner.failed"
# Construction déjà en échec pour cette version : l'agent hôte ne réessaie que toutes les 30 min.
if [ "$QUICK" = "quick" ] && [ "$(cat "$FAILED" 2>/dev/null)" = "$FP" ] &&
  [ -n "$(find "$FAILED" -mmin -30 2>/dev/null)" ]; then
  exit 0
fi
if [ "$QUICK" = "quick" ] && ! tokens_missing && [ "$(cat "$STAMP" 2>/dev/null)" = "$FP" ] &&
  [ "$(running)" -eq "$COUNT" ]; then
  exit 0
fi

# 1) Jetons : un par environnement, créés une seule fois (jamais affichés).
ensure_tokens
if [ "$ADDED" -eq 1 ]; then
  echo "==> Jetons des environnements créés ; redémarrage du worker (passerelle des agents)"
  if ! compose up -d --wait worker; then
    status error "worker non redémarré"
    echo "Worker non redémarré : voir « docker compose logs worker »." >&2
    exit 1
  fi
fi

# 2) Image des environnements (quelques minutes la première fois).
if [ "$(cat "$STAMP" 2>/dev/null)" != "$FP" ] ||
  ! docker image inspect "company-os-runner:$(envget IMAGE_TAG | sed 's/^$/latest/')" >/dev/null 2>&1; then
  echo "==> Construction de l'image des agents Claude Code"
  if ! acompose build ws-1; then
    status error "construction de l'image impossible"
    echo "$FP" >"$FAILED"
    echo "Construction impossible : le QG fonctionne, les agents Claude Code restent arrêtés." >&2
    exit 1
  fi
  echo "$FP" >"$STAMP"
  rm -f "$FAILED"
fi

# 3) Conteneurs : ceux voulus démarrés (recréés si l'image a changé), les autres arrêtés.
echo "==> Démarrage de ${COUNT} environnement(s) : ${WANTED[*]}"
if ! acompose up -d --wait "${WANTED[@]}"; then
  status error "démarrage des environnements impossible"
  echo "Démarrage impossible : voir « docker compose --profile agents logs ws-1 »." >&2
  exit 1
fi
if [ "${#EXTRA[@]}" -gt 0 ]; then acompose stop "${EXTRA[@]}" >/dev/null 2>&1 || true; fi
status ok "$(running)/$COUNT en marche"
echo "==> Agents Claude Code : $(running)/$COUNT environnement(s) en marche"
