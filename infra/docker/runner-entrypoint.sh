#!/bin/sh
# Prépare le volume de l'agent (premier démarrage ou volume restauré), puis lance le runner.
set -eu
mkdir -p "$HOME" "$WORK_DIR" "$CLAUDE_CONFIG_DIR" "$TMPDIR" "$XDG_CACHE_HOME"
# Identité git locale de l'agent (commits dans son dossier de travail) ; aucun identifiant distant.
if [ ! -f "$HOME/.gitconfig" ]; then
  git config --global user.name "Agent ${WORKSPACE_SLOT:-ws}"
  git config --global user.email "agent-${WORKSPACE_SLOT:-ws}@company-os.local"
  git config --global init.defaultBranch main
  git config --global --add safe.directory '*'
fi
exec "$@"
