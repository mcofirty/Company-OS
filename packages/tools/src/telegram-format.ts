/**
 * Messages Telegram normalisés : lancement d'une mission et compte rendu (réussite, échec,
 * blocage, annulation). Texte brut (pas de mise en forme Telegram à échapper), lisible sur mobile.
 */
const USD_PER_EUR = 1.08;
const LINE = '━━━━━━━━━━━━━━';

/** « 0,32 € » (conversion approximative depuis les micro-dollars). */
export const eurFromMicros = (micros: number): string =>
  `${(micros / 1_000_000 / USD_PER_EUR).toLocaleString('fr-FR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} €`;

/** Référence courte d'une mission (#A1B2C3), la même dans le QG et sur Telegram. */
export const missionRef = (taskId: string): string =>
  `#${taskId.replace(/-/g, '').slice(0, 6).toUpperCase()}`;

/** Raccourci propre (fin de mot) ; la consigne complète a été montrée dans la proposition. */
const shorten = (t: string, max: number): string => {
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
};

export const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
};

/** Cause lisible et marche à suivre pour chaque code d'échec. */
const FAILURES: Record<string, [string, string]> = {
  BUDGET_EXCEEDED: [
    'limite de coût ou budget atteint',
    'augmente la limite ou le budget (QG › Réglages › Budgets), puis relance.',
  ],
  PROVIDER_UNAVAILABLE: [
    'IA indisponible (clé Anthropic absente ou invalide)',
    'vérifie la clé sur le serveur, puis relance.',
  ],
  PROVIDER_ERROR: ['erreur temporaire du service IA', 'relance dans quelques minutes.'],
  RATE_LIMITED: ['service IA saturé', 'relance dans quelques minutes.'],
  POLICY_DENIED: [
    'action non autorisée par les droits de l’agent',
    'ajoute le droit manquant (fiche de l’agent › Droits), puis relance.',
  ],
  FORBIDDEN: [
    'action non autorisée',
    'ajoute le droit manquant (fiche de l’agent › Droits), puis relance.',
  ],
  KILL_SWITCH: ['système en pause', 'réactive le système dans le QG, puis relance.'],
  TIMEOUT: ['délai dépassé', 'découpe la demande en étapes plus courtes, ou relance.'],
  MAX_STEPS: ['trop d’étapes pour une seule mission', 'précise ou découpe la demande.'],
  TOOL_UNAVAILABLE: [
    'un outil n’a pas répondu',
    'vérifie sa connexion (QG › Réglages), puis relance.',
  ],
  TOOL_ERROR: ['erreur d’un outil', 'vérifie sa connexion (QG › Réglages), puis relance.'],
  AUTH: ['connexion refusée par un service', 'vérifie les identifiants dans QG › Réglages.'],
  VALIDATION_ERROR: ['demande invalide', 'reformule la demande, puis relance.'],
};

export interface MissionLaunchView {
  taskId: string;
  title: string;
  agentName: string;
  brief: string;
  followUp: boolean;
  estimateMicros: number | null;
  capMicros: number | null;
}

export function formatMissionLaunch(m: MissionLaunchView): string {
  const money = [
    m.estimateMicros !== null ? `💶 Estimation : ≈ ${eurFromMicros(m.estimateMicros)}` : '',
    m.capMicros !== null ? `🛑 Limite : ${eurFromMicros(m.capMicros)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const brief = m.brief.replace(/\s+/g, ' ').trim();
  return [
    m.followUp ? '🚀 SUITE DE MISSION LANCÉE' : '🚀 MISSION LANCÉE',
    LINE,
    `📌 ${m.title}`,
    `👤 Agent : ${m.agentName}`,
    brief ? `🎯 Consigne : ${shorten(brief, 300)}` : '',
    money,
    `🔖 Réf. ${missionRef(m.taskId)}`,
    '',
    '⏳ Je t’envoie le compte rendu ici dès que c’est terminé.',
  ]
    .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''))
    .join('\n');
}

export interface MissionOutcomeView {
  taskId: string;
  title: string;
  agentName: string;
  status: string;
  result: string | null;
  failureCode: string | null;
  durationMs: number | null;
  costMicros: number | null;
  capMicros: number | null;
}

export function formatMissionOutcome(r: MissionOutcomeView): string {
  const ok = r.status === 'succeeded';
  const cancelled = r.status === 'cancelled' || r.failureCode === 'TASK_CANCELLED';
  const head = ok
    ? '✅ MISSION RÉUSSIE'
    : cancelled
      ? '✖ MISSION ANNULÉE'
      : r.status === 'blocked'
        ? '⛔ MISSION BLOQUÉE'
        : '❌ MISSION ÉCHOUÉE';
  const meta = [
    `👤 ${r.agentName}`,
    r.durationMs !== null ? `⏱ ${formatDuration(r.durationMs)}` : '',
    r.costMicros !== null
      ? `💶 ${eurFromMicros(r.costMicros)}${r.capMicros !== null ? ` (limite ${eurFromMicros(r.capMicros)})` : ''}`
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const result = (r.result ?? '').trim();
  const lines = [head, LINE, `📌 ${r.title}`, meta, `🔖 Réf. ${missionRef(r.taskId)}`, ''];
  if (ok) {
    lines.push(
      '📋 Compte rendu',
      result || '(aucun texte rendu)',
      '',
      '💬 Réponds ici pour demander une suite.',
    );
  } else if (cancelled) {
    lines.push('Rien de plus ne sera fait pour cette mission.');
  } else {
    const [cause, todo] = FAILURES[r.failureCode ?? ''] ?? [
      r.failureCode ? `code ${r.failureCode}` : 'raison non précisée',
      'ouvre la mission dans le QG pour le détail, puis relance.',
    ];
    lines.push(`❓ Cause : ${cause}`);
    if (result) lines.push('', '📋 Dernier état', result);
    lines.push('', `🛠 À faire : ${todo}`);
  }
  return lines.join('\n');
}
