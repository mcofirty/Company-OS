import {
  bindWorkspace,
  createAgentByAdmin,
  DomainError,
  listWorkspaces,
  updateReporting,
  workspaceOfAgent,
  type Db,
} from '@company-os/db';

/**
 * Équipe d'agents Claude Code (ADR-083, ADR-087) : un chef d'orchestre (manager, sans
 * environnement : il planifie, délègue et contrôle) et des spécialistes ayant chacun leur
 * environnement de travail isolé. Mise en place idempotente : un agent du même nom est réutilisé.
 * Toujours déclenchée par le dirigeant (bouton validé dans la messagerie, ou QG).
 */
export interface ClaudeTeamMember {
  name: string;
  title: string;
  goal: string;
  instructions: string;
  /** Pièce du plan (direction, operations, marketing…) ; « operations » par défaut. */
  room?: string;
}

export const CLAUDE_ORCHESTRATOR: ClaudeTeamMember = {
  name: 'Maestro',
  title: 'Chef d’orchestre',
  room: 'direction',
  goal: 'Transformer chaque demande du dirigeant en un plan exécuté par l’équipe, puis en rendre un résultat vérifié.',
  instructions: [
    'Tu coordonnes une équipe d’agents Claude Code autonomes. Tu ne fais pas leur travail : tu découpes, tu distribues, tu contrôles.',
    'Pour toute demande qui dépasse une simple réponse :',
    '1. Regarde ton équipe (team.list) et choisis qui fait quoi selon sa spécialité.',
    '2. Lance le plan en une seule fois avec team.plan : une étape par livrable, une consigne complète et autonome pour chaque agent (contexte, résultat attendu, format, où déposer les fichiers), et les dépendances entre étapes (dependsOn) quand une étape a besoin du résultat d’une autre.',
    '3. Attends les résultats (team.wait).',
    '4. Contrôle la qualité : si un livrable est insuffisant, renvoie UNE correction précise à l’agent concerné (team.assign), pas plus de deux allers-retours.',
    '5. Rends au dirigeant une synthèse courte : ce qui est fait, où sont les livrables, ce qui a bloqué, ce qu’il reste à décider.',
    'Si une étape échoue ou se bloque, dis-le clairement avec la cause et propose la suite. N’engage jamais d’action extérieure (publication, envoi, paiement, déploiement) : ces actions passent par la validation du dirigeant.',
  ].join('\n'),
};

const SHARED_RULES =
  'Tu travailles dans ton propre environnement (dossier de travail persistant, terminal, git, Python, Node). Dépose les fichiers utiles aux collègues dans le dossier partagé /shared. Tiens ta mémoire à jour dans MEMORY.md. Termine toujours par un compte rendu court et la liste des livrables.';

export const DEFAULT_CLAUDE_TEAM: ClaudeTeamMember[] = [
  {
    name: 'Atlas',
    title: 'Développeur',
    room: 'operations',
    goal: 'Écrire, tester et maintenir du code fiable.',
    instructions: `Spécialité : développement logiciel (sites, scripts, API, correctifs, tests). Tu vérifies ton code en l’exécutant avant de le livrer. ${SHARED_RULES}`,
  },
  {
    name: 'Nova',
    title: 'Analyste et recherche',
    room: 'finance',
    goal: 'Produire des recherches, analyses et comparatifs sourcés.',
    instructions: `Spécialité : recherche documentaire, analyse de données, veille, études et tableaux de synthèse. Tu cites tes sources et distingues les faits des hypothèses. ${SHARED_RULES}`,
  },
  {
    name: 'Iris',
    title: 'Rédactrice et contenus',
    room: 'marketing',
    goal: 'Rédiger des contenus clairs et prêts à l’emploi.',
    instructions: `Spécialité : rédaction (articles, pages, emails, présentations, documentation), mise en forme et relecture. Tu livres des fichiers finis (Markdown, HTML, PDF). ${SHARED_RULES}`,
  },
  {
    name: 'Orion',
    title: 'Automatisation et données',
    room: 'operations',
    goal: 'Automatiser les tâches répétitives et préparer les données.',
    instructions: `Spécialité : scripts d’automatisation, traitement de fichiers et de données, intégrations, contrôles qualité techniques. ${SHARED_RULES}`,
  },
];

/** Outils du QG donnés par défaut (aucune action à fort impact). */
const ORCHESTRATOR_GRANTS: Record<string, string[]> = {
  team: ['list', 'assign', 'plan', 'wait'],
  comms: ['directory', 'inbox', 'send'],
  company: ['status'],
  library: ['save_document', 'list_documents', 'read_document'],
  web: ['search', 'fetch'],
};
const MEMBER_GRANTS: Record<string, string[]> = {
  comms: ['directory', 'inbox', 'send'],
  company: ['status'],
  library: ['save_document', 'list_documents', 'read_document'],
};
export const CLAUDE_TEAM_BUDGET_USD = { orchestrator: 10, member: 20 } as const;

const norm = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export interface ClaudeTeamPlan {
  orchestrator: { member: ClaudeTeamMember; existingId: string | null };
  members: { member: ClaudeTeamMember; existingId: string | null; slot: string | null }[];
  /** Spécialistes demandés mais sans environnement libre. */
  skipped: string[];
  freeSlots: number;
  totalSlots: number;
}

/** Ce que la mise en place ferait (sans rien modifier) : agents réutilisés, créés, laissés de côté. */
export async function planClaudeTeam(
  db: Db,
  input: { orgId: string; members?: ClaudeTeamMember[] },
): Promise<ClaudeTeamPlan> {
  const spaces = await listWorkspaces(db, input.orgId);
  if (spaces.length === 0) {
    throw new DomainError(
      'CONFLICT',
      'Les environnements de travail ne sont pas encore installés sur le serveur (mise à jour en cours ?). Réessaie dans quelques minutes.',
    );
  }
  const agents = await db.agent.findMany({
    where: { orgId: input.orgId, deletedAt: null },
    select: { id: true, name: true },
  });
  const existing = (name: string): string | null =>
    agents.find((a) => norm(a.name) === norm(name))?.id ?? null;
  let free = spaces.filter((s) => !s.agent).length;
  const wanted = input.members?.length ? input.members : DEFAULT_CLAUDE_TEAM;
  const members: ClaudeTeamPlan['members'] = [];
  const skipped: string[] = [];
  for (const member of wanted) {
    const id = existing(member.name);
    const slot = id ? (spaces.find((s) => s.agent?.id === id)?.slot ?? null) : null;
    if (slot) {
      members.push({ member, existingId: id, slot });
    } else if (free > 0) {
      free--;
      members.push({ member, existingId: id, slot: null });
    } else {
      skipped.push(member.name);
    }
  }
  if (members.length === 0) {
    throw new DomainError(
      'CONFLICT',
      'Aucun environnement de travail libre : tous sont déjà attribués à des agents.',
    );
  }
  return {
    orchestrator: { member: CLAUDE_ORCHESTRATOR, existingId: existing(CLAUDE_ORCHESTRATOR.name) },
    members,
    skipped,
    freeSlots: spaces.filter((s) => !s.agent).length,
    totalSlots: spaces.length,
  };
}

export function claudeTeamLines(plan: ClaudeTeamPlan): string[] {
  const tag = (existingId: string | null): string => (existingId ? ' (déjà là)' : '');
  return [
    `🎼 ${plan.orchestrator.member.name} — ${plan.orchestrator.member.title}${tag(plan.orchestrator.existingId)} : reçoit tes demandes, les découpe, les distribue et contrôle le résultat.`,
    ...plan.members.map(
      (m) =>
        `💻 ${m.member.name} — ${m.member.title}${m.slot ? ` (déjà installé, ${m.slot})` : tag(m.existingId)}`,
    ),
    ...(plan.skipped.length
      ? [`⚠️ Pas d’environnement libre pour : ${plan.skipped.join(', ')}.`]
      : []),
    'Chaque agent a son environnement isolé (fichiers, terminal, mémoire), conservé après un redémarrage du serveur.',
    `💶 Budgets : ${CLAUDE_TEAM_BUDGET_USD.member} $/mois par agent, ${CLAUDE_TEAM_BUDGET_USD.orchestrator} $/mois pour le chef d’orchestre (modifiables). Chaque mission reste soumise à ta validation et plafonnée.`,
    'Les commandes sensibles (publier, déployer, pousser du code, envoyer des données) te sont toujours demandées avant.',
  ];
}

/** Crée (ou réutilise) le chef d'orchestre et les spécialistes, les rattache et leur attribue un environnement. */
export async function setupClaudeTeam(
  db: Db,
  input: { orgId: string; adminId: string; members?: ClaudeTeamMember[]; reason: string },
): Promise<{ report: string[]; orchestratorId: string; agentIds: string[] }> {
  const { orgId, adminId } = input;
  const plan = await planClaudeTeam(db, {
    orgId,
    ...(input.members ? { members: input.members } : {}),
  });
  const actor = { kind: 'user' as const, id: adminId };
  const depts = await db.department.findMany({
    where: { orgId },
    select: { id: true, roomId: true },
  });
  const deptOf = (room: string | undefined): string => {
    const d =
      depts.find((x) => x.roomId === (room ?? 'operations')) ??
      depts.find((x) => x.roomId === 'operations') ??
      depts[0];
    if (!d) throw new DomainError('NOT_FOUND', 'Aucun pôle dans cette entreprise.');
    return d.id;
  };
  let avatar = 0;
  const create = async (
    m: ClaudeTeamMember,
    role: 'manager' | 'specialist',
    grants: Record<string, string[]>,
    budget: number,
  ): Promise<string> => {
    const room = [m.room, 'operations', ...depts.map((d) => d.roomId)];
    let last: unknown = null;
    // Pôle plein : on essaie le suivant (l'emplacement dans le QG n'a pas d'incidence sur le travail).
    for (const r of [...new Set(room)]) {
      try {
        const { agentId } = await createAgentByAdmin(db, {
          orgId,
          actor,
          req: {
            name: m.name,
            title: m.title,
            departmentId: deptOf(r),
            role,
            grants,
            goal: m.goal,
            instructions: m.instructions,
            monthlyBudgetUsd: budget,
            modelTier: role === 'manager' ? 'auto' : 'balanced',
            avatarId: `avatar-${String(1 + (avatar++ % 12)).padStart(2, '0')}`,
            skills: [],
            routines: [],
          },
        });
        return agentId;
      } catch (e) {
        last = e;
        if (!(e instanceof DomainError) || e.code !== 'CONFLICT') throw e;
      }
    }
    throw last;
  };

  const report: string[] = [];
  const orchestratorId =
    plan.orchestrator.existingId ??
    (await create(
      plan.orchestrator.member,
      'manager',
      ORCHESTRATOR_GRANTS,
      CLAUDE_TEAM_BUDGET_USD.orchestrator,
    ));
  report.push(
    `✔ ${plan.orchestrator.member.name} : ${plan.orchestrator.existingId ? 'déjà en place' : 'recruté'} (chef d’orchestre).`,
  );
  const agentIds: string[] = [];
  for (const m of plan.members) {
    try {
      const id =
        m.existingId ??
        (await create(m.member, 'specialist', MEMBER_GRANTS, CLAUDE_TEAM_BUDGET_USD.member));
      if (!m.existingId) {
        await updateReporting(db, {
          orgId,
          actorId: adminId,
          agentId: id,
          managerId: orchestratorId,
          role: 'specialist',
          reason: input.reason,
        });
      }
      const slot =
        (await workspaceOfAgent(db, id)) ?? (await bindWorkspace(db, { orgId, agentId: id }));
      agentIds.push(id);
      report.push(`✔ ${m.member.name} — ${m.member.title} : environnement ${slot}.`);
    } catch (e) {
      report.push(`⚠️ ${m.member.name} : ${e instanceof DomainError ? e.message : 'échec'}`);
    }
  }
  for (const name of plan.skipped) report.push(`⚠️ ${name} : aucun environnement libre.`);
  return { report, orchestratorId, agentIds };
}
