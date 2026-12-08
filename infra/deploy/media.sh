#!/usr/bin/env bash
# Module média (ADR-089) : lecture des fichiers audio et vidéo reçus par messagerie.
#   bash infra/deploy/media.sh ensure        # met tout en place (idempotent)
#   bash infra/deploy/media.sh ensure quick  # ne fait rien si tout est déjà en place
#   bash infra/deploy/media.sh token         # crée le jeton (avant le démarrage du worker)
#   bash infra/deploy/media.sh status
#   bash infra/deploy/media.sh stop          # arrêt durable (MEDIA_MODULE=off)
#   bash infra/deploy/media.sh start         # remise en route après un arrêt
# Réglages facultatifs dans .env.production :
#   MEDIA_MODULE=off          ne pas installer le module
#   MEDIA_STT_MODEL=small-q5_1 | base-q5_1 | none   modèle de reconnaissance vocale (none : aucun)
# Non précisé, le modèle suit la mémoire du serveur (3,5 Go ou plus : small, 500 Mo en pointe
# pendant une transcription ; sinon : base, 230 Mo, moins précis).
# Un échec ici n'arrête jamais le reste du serveur : la messagerie fonctionne sans ce module.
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
MODEL_DIR="$APP_DIR/ops/media-models"
STAMP="$STATUS_DIR/media.stamp"
FAILED="$STATUS_DIR/media.failed"
MODEL_FAILED="$STATUS_DIR/media-model.failed"
MODEL_SOURCE="https://huggingface.co/ggerganov/whisper.cpp/resolve/main"
mkdir -p "$STATUS_DIR" "$MODEL_DIR"
chmod 755 "$MODEL_DIR"

mcompose() { compose --profile media "$@"; }
now() { date -u +%FT%TZ; }
status() { # état, détail
  printf '{"state":"%s","at":"%s","detail":"%s"}\n' "$1" "$(now)" \
    "$(printf '%s' "$2" | tr -d '"\\\n\r' | cut -c1-200)" >"$STATUS_DIR/media.json.tmp" &&
    chmod 644 "$STATUS_DIR/media.json.tmp" && mv "$STATUS_DIR/media.json.tmp" "$STATUS_DIR/media.json"
}
CHANGED=0
setenv() { # clé, valeur (vide : retirée) ; CHANGED=1 si le fichier change
  [ "$(envget "$1")" = "$2" ] && return 0
  sed -i "/^$1=/d" "$ENV_FILE"
  [ -n "$2" ] && echo "$1=$2" >>"$ENV_FILE"
  chmod 600 "$ENV_FILE"
  CHANGED=1
}
running() { [ -n "$(mcompose ps -q --status running media 2>/dev/null)" ]; }
token_ok() { grep -q '^MEDIA_TOKEN=[0-9a-f]\{48\}$' "$ENV_FILE"; }
ensure_token() {
  token_ok && return 0
  sed -i '/^MEDIA_TOKEN=/d' "$ENV_FILE"
  echo "MEDIA_TOKEN=$(openssl rand -hex 24)" >>"$ENV_FILE"
  chmod 600 "$ENV_FILE"
  CHANGED=1
}
# Empreinte de ce qui compose l'image : reconstruite seulement si elle change.
fingerprint() {
  git rev-parse HEAD:apps/media HEAD:infra/docker/media.Dockerfile 2>/dev/null | sha256sum | cut -d' ' -f1
}
# Modèle voulu : celui du fichier de réglages, sinon selon la mémoire du serveur.
model_name() {
  local m mem
  m="$(envget MEDIA_STT_MODEL)"
  if ! printf '%s' "$m" | grep -Eq '^[a-z0-9][a-z0-9._-]{1,40}$'; then
    mem="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "${mem:-0}" -ge 3500 ]; then m=small-q5_1; else m=base-q5_1; fi
  fi
  printf '%s' "$m"
}
model_ready() { [ "$1" != none ] && [ -s "$MODEL_DIR/ggml-$1.bin" ]; }
restart_worker() {
  [ "$CHANGED" -eq 1 ] || return 0
  echo "==> Module média : réglages mis à jour, redémarrage du worker"
  compose up -d --wait worker || {
    echo "Worker non redémarré : voir « docker compose logs worker »." >&2
    return 1
  }
}

case "$ACTION" in
  token)
    # Avant le démarrage du worker (update.sh) : il lit ce jeton pour appeler le module.
    [ "$(envget MEDIA_MODULE)" = off ] || ensure_token
    exit 0
    ;;
  status)
    if running; then echo "Module média : en marche"; else echo "Module média : arrêté"; fi
    echo "Reconnaissance vocale locale : $([ "$(envget MEDIA_STT)" = 1 ] && echo "active ($(model_name))" || echo inactive)"
    cat "$STATUS_DIR/media.json" 2>/dev/null || true
    exit 0
    ;;
  stop)
    # Arrêt durable : sans ce réglage, l'agent hôte le remettrait en route dans la minute.
    setenv MEDIA_MODULE off
    mcompose stop media >/dev/null 2>&1 || true
    setenv MEDIA_URL ""
    setenv MEDIA_STT ""
    restart_worker || true
    status disabled "arrêt demandé"
    echo "Module média arrêté (la messagerie continue sans lui). Le relancer : media.sh start"
    exit 0
    ;;
  start)
    setenv MEDIA_MODULE ""
    QUICK=""
    ;;
  ensure) ;;
  *)
    echo "Usage : media.sh ensure [quick] | token | status | stop | start" >&2
    exit 2
    ;;
esac

if [ "$(envget MEDIA_MODULE)" = off ]; then
  if running; then mcompose stop media >/dev/null 2>&1 || true; fi
  setenv MEDIA_URL ""
  setenv MEDIA_STT ""
  restart_worker || true
  status disabled "MEDIA_MODULE=off"
  exit 0
fi

FP="$(fingerprint)"
MODEL="$(model_name)"
# Rien à faire : jeton, image à jour, conteneur en marche, modèle présent (ou échec récent).
if [ "$QUICK" = quick ]; then
  if [ "$(cat "$FAILED" 2>/dev/null)" = "$FP" ] && [ -n "$(find "$FAILED" -mmin -30 2>/dev/null)" ]; then
    exit 0
  fi
  if token_ok && [ "$(cat "$STAMP" 2>/dev/null)" = "$FP" ] && running &&
    [ "$(envget MEDIA_URL)" = "http://media:4200" ] &&
    { [ "$MODEL" = none ] || { model_ready "$MODEL" && [ "$(envget MEDIA_STT)" = 1 ]; } ||
      [ -n "$(find "$MODEL_FAILED" -mmin -30 2>/dev/null)" ]; }; then
    exit 0
  fi
fi

# 1) Jeton partagé entre le worker et le module (créé une fois, jamais affiché).
ensure_token
# Processeurs accordés au module : deux au plus, jamais plus que le serveur n'en a.
CPUS="$(nproc 2>/dev/null || echo 1)"
[ "$CPUS" -gt 2 ] && CPUS=2
[ -n "$(envget MEDIA_CPUS)" ] || setenv MEDIA_CPUS "$CPUS"
[ -n "$(envget MEDIA_THREADS)" ] || setenv MEDIA_THREADS "$CPUS"
[ -n "$(envget MEDIA_STT_MODEL)" ] || setenv MEDIA_STT_MODEL "$MODEL"

# 2) Image (une à deux minutes la première fois).
IMAGE_TAG_NOW="$(envget IMAGE_TAG)"
if [ "$(cat "$STAMP" 2>/dev/null)" != "$FP" ] ||
  ! docker image inspect "company-os-media:${IMAGE_TAG_NOW:-latest}" >/dev/null 2>&1; then
  # Jamais au risque de remplir le disque du serveur (l'image pèse environ 1 Go).
  DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)"
  FREE_MB="$(df -Pm "${DOCKER_ROOT:-/var/lib/docker}" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [ "${FREE_MB:-0}" -lt 4000 ]; then
    status error "espace disque insuffisant (${FREE_MB:-0} Mo libres, 4000 nécessaires)"
    echo "$FP" >"$FAILED"
    echo "Espace disque insuffisant pour le module média (${FREE_MB:-0} Mo libres) : non installé." >&2
    restart_worker || true
    exit 1
  fi
  echo "==> Construction de l'image du module média"
  if ! mcompose build media; then
    status error "construction de l'image impossible"
    echo "$FP" >"$FAILED"
    echo "Construction impossible : la messagerie fonctionne, sans lecture audio / vidéo locale." >&2
    restart_worker || true
    exit 1
  fi
  echo "$FP" >"$STAMP"
  rm -f "$FAILED"
fi

# 3) Conteneur (recréé si l'image ou ses réglages ont changé).
echo "==> Démarrage du module média"
if ! mcompose up -d --wait media; then
  status error "démarrage du module impossible"
  echo "$FP" >"$FAILED"
  echo "Démarrage impossible : voir « docker compose --profile media logs media »." >&2
  restart_worker || true
  exit 1
fi
setenv MEDIA_URL "http://media:4200"

# 4) Modèle de reconnaissance vocale : téléchargé une fois sur le serveur, lu seulement par le
#    module (qui n'a pas accès à Internet).
if [ "$MODEL" != none ] && ! model_ready "$MODEL"; then
  FREE_MB="$(df -Pm "$MODEL_DIR" | awk 'NR==2 {print $4}')"
  if [ "${FREE_MB:-0}" -lt 1500 ]; then
    echo "Espace disque insuffisant pour le modèle de reconnaissance vocale (${FREE_MB} Mo libres)." >&2
    touch "$MODEL_FAILED"
  else
    echo "==> Téléchargement du modèle de reconnaissance vocale ($MODEL)"
    PART="$MODEL_DIR/ggml-$MODEL.bin.part"
    if curl -fsSL --retry 3 --retry-delay 5 --max-time 1800 -o "$PART" "$MODEL_SOURCE/ggml-$MODEL.bin" &&
      [ "$(stat -c %s "$PART" 2>/dev/null || echo 0)" -gt 20000000 ] &&
      [ "$(head -c 4 "$PART" | od -An -tx1 | tr -d ' \n')" = 6c6d6767 ]; then
      chmod 644 "$PART" && mv "$PART" "$MODEL_DIR/ggml-$MODEL.bin"
      rm -f "$MODEL_FAILED"
      # Un seul modèle gardé : les anciens sont retirés.
      find "$MODEL_DIR" -maxdepth 1 -name 'ggml-*.bin' ! -name "ggml-$MODEL.bin" -delete
    else
      rm -f "$PART"
      touch "$MODEL_FAILED"
      echo "Modèle non téléchargé pour l'instant : nouvel essai automatique dans 30 minutes." >&2
    fi
  fi
fi
# La transcription locale n'est annoncée au worker que si le modèle et le programme sont là.
if model_ready "$MODEL" && mcompose exec -T media sh -c 'command -v whisper-cli' >/dev/null 2>&1; then
  setenv MEDIA_STT 1
else
  setenv MEDIA_STT ""
fi

# 5) Le worker relit ses réglages (adresse du module, transcription disponible ou non).
if ! restart_worker; then
  status error "worker non redémarré"
  exit 1
fi
if [ "$(envget MEDIA_STT)" = 1 ]; then
  status ok "en marche, reconnaissance vocale $MODEL"
  echo "==> Module média : en marche (images des vidéos, photos HEIC, reconnaissance vocale $MODEL)"
else
  status ok "en marche, sans reconnaissance vocale"
  echo "==> Module média : en marche (images des vidéos, photos HEIC), sans reconnaissance vocale"
fi
