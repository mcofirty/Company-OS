/**
 * Politique des commandes d'un agent Claude Code (docs : ADR-083). Le conteneur de l'agent est
 * isolé (pas de secrets, réseau filtré) : ce qui se passe DANS son dossier de travail est permis.
 * Une action qui sort de l'environnement (publier, déployer, envoyer, supprimer chez un tiers)
 * exige la validation du dirigeant ; quelques commandes sont toujours refusées.
 *
 * Cette classification lit le texte de la commande : c'est une défense en profondeur et un
 * point de contrôle lisible pour l'humain, pas la frontière de sécurité (qui reste l'isolement
 * du conteneur, le filtrage réseau et l'absence d'identifiants dans l'environnement).
 */
export type CommandDecision =
  | { decision: 'allow' }
  | { decision: 'ask'; reason: string }
  | { decision: 'deny'; reason: string };

const DENY: [RegExp, string][] = [
  [/\bsudo\b|\bsu\s+-|\bdoas\b/, 'élévation de privilèges'],
  [/\b(docker|podman|nsenter|chroot|mount|umount)\b/, 'accès au système hôte'],
  [
    /\brm\s+(-[a-zA-Z]*\s+)*(\/|\/\*|~|\$HOME)(\s|$)/,
    'suppression de la racine ou du dossier personnel',
  ],
  [/\b(mkfs|fdisk|dd\s+if=)/, 'écriture disque bas niveau'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'bombe fork'],
  [/\b(shutdown|reboot|halt|poweroff)\b/, 'arrêt du système'],
  [/\b(nc|ncat|netcat|socat)\b.*\s-(e|c)\b/, 'shell distant'],
  [/\/proc\/\d+\/environ|\/proc\/self\/environ/, 'lecture de l’environnement des processus'],
];

const ASK: [RegExp, string][] = [
  // « git … push » dans la même commande, options avec argument comprises (git -C dossier push) ;
  // « git stash push » reste local.
  [/\bgit\b[^|;&]*(?<!\bstash\s)\bpush\b/, 'publier du code (git push)'],
  [
    /\bgh\s+(pr\s+(create|merge|close)|release|repo\s+(create|delete)|workflow\s+run|secret)\b/,
    'action GitHub',
  ],
  [
    /\b(npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bgem\s+push\b/,
    'publier un paquet',
  ],
  [
    /\b(vercel|netlify|flyctl|fly|wrangler|firebase|heroku|railway|render)\b.*\b(deploy|publish|release|up|--prod)\b/,
    'déployer',
  ],
  [
    /\b(kubectl|helm)\s+(apply|delete|rollout|install|upgrade)\b|\bterraform\s+(apply|destroy)\b/,
    'modifier une infrastructure',
  ],
  [/\b(aws|gcloud|az)\s+\S+/, 'commande cloud'],
  [/\b(ssh|scp|sftp|rsync)\b.*@/, 'connexion à une machine distante'],
  [
    /\bcurl\b.*(\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s(-d|--data\S*|-F|--form\S*|-T|--upload-file)\b)/i,
    'envoyer des données vers un service externe',
  ],
  [
    /\bwget\b.*--(post-data|post-file|method=(POST|PUT|PATCH|DELETE))/i,
    'envoyer des données vers un service externe',
  ],
  [/\b(sendmail|mail|mutt|msmtp|swaks)\b/, 'envoyer un email'],
  [/\brm\s+(-[a-zA-Z]*\s+)*\/shared(\/|\s|$)/, 'supprimer des fichiers du dossier partagé'],
  [/\b(stripe|paypal)\b/, 'paiement'],
];

/** Classe une commande shell (les commandes composées sont évaluées dans leur ensemble). */
export function classifyCommand(command: string): CommandDecision {
  const c = command.replace(/\s+/g, ' ').trim();
  for (const [re, reason] of DENY) {
    if (re.test(c)) return { decision: 'deny', reason: `Commande interdite : ${reason}.` };
  }
  for (const [re, reason] of ASK) {
    if (re.test(c)) return { decision: 'ask', reason: `Validation requise : ${reason}.` };
  }
  return { decision: 'allow' };
}

const inside = (path: string, roots: string[]): boolean => {
  const p = path.replace(/\/+/g, '/');
  if (p.includes('/../') || p.endsWith('/..')) return false;
  return roots.some((r) => p === r || p.startsWith(`${r}/`));
};

/**
 * Décision pour un appel d'outil Claude Code (hors lecture) : Bash classé par commande ; écriture
 * de fichiers permise dans le dossier de travail et le dossier partagé ; reste : validation.
 */
export function classifyWorkspaceTool(
  toolName: string,
  input: Record<string, unknown>,
  roots: string[] = ['/data/work', '/shared', '/tmp'],
): CommandDecision {
  if (toolName === 'Bash') {
    return classifyCommand(typeof input['command'] === 'string' ? input['command'] : '');
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const path = String(input['file_path'] ?? input['notebook_path'] ?? '');
    if (!path.startsWith('/')) return { decision: 'allow' }; // relatif au dossier de travail
    return inside(path, roots)
      ? { decision: 'allow' }
      : { decision: 'deny', reason: 'Écriture hors du dossier de travail interdite.' };
  }
  if (toolName === 'WebFetch') return { decision: 'allow' }; // filtré par le proxy de sortie
  if (toolName.startsWith('mcp__hq__')) return { decision: 'allow' }; // gouverné côté serveur
  if (toolName.startsWith('mcp__')) {
    return { decision: 'deny', reason: 'Serveur MCP non autorisé dans cet environnement.' };
  }
  // Outils internes de Claude Code (tâches, recherche, sous-agents) : sans effet externe.
  return { decision: 'allow' };
}
