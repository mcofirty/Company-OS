import { z } from 'zod';
import { choiceOfPolicy, TOOL_CATALOG, toolAvailableIn } from '@company-os/contracts';
import {
  addAgentCatalogTool,
  bindWorkspace,
  cancelTask,
  createAgentByAdmin,
  deleteAgent,
  DomainError,
  replaceAgentGrants,
  retryTask,
  setAgentLifecycle,
  setSystemPaused,
  unbindWorkspace,
  updateAgentVersion,
  updateBudgetLimit,
  updateReporting,
  validateGrants,
  workspaceOfAgent,
  type Db,
} from '@company-os/db';
import { claudeTeamLines, planClaudeTeam, setupClaudeTeam } from './claude-team';

/**
 * Actions d'administration depuis la messagerie. L'agent de conversation ne fait que PROPOSER
 * (ligne « ACTION: {json} ») ; le serveur résout les cibles (noms → identifiants), affiche ce qui
 * sera fait, et n'exécute qu'après « ✅ Exécuter » du dirigeant, en son nom, avec les mêmes
 * services (contrôles, audit, événements) que le QG. L'agent ne s'accorde jamais rien seul.
 */
const Names = z.array(z.string().trim().min(1).max(60)).min(1).max(60);
const Tools = z.array(z.string().trim().min(1).max(80)).min(1).max(80);

export const AdminActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pause_agents'), agents: Names }),
  z.object({ type: z.literal('resume_agents'), agents: Names }),
  z.object({ type: z.literal('deactivate_agents'), agents: Names }),
  z.object({ type: z.literal('delete_agents'), agents: Names }),
  z.object({
    type: z.literal('create_agent'),
    name: z.string().trim().min(2).max(40),
    title: z.string().trim().min(2).max(60),
    department: z.string().trim().min(1).max(60),
    role: z.enum(['manager', 'specialist']).optional(),
    goal: z.string().trim().min(5).max(300),
    instructions: z.string().trim().min(20).max(4000),
    tools: z.array(z.string().max(80)).max(80).optional(),
    monthlyBudgetUsd: z.number().min(0.5).max(500).optional(),
    manager: z.string().trim().max(60).nullable().optional(),
  }),
  z.object({
    type: z.literal('set_instructions'),
    agent: z.string().trim().min(1).max(60),
    goal: z.string().trim().min(5).max(300).optional(),
    instructions: z.string().trim().min(20).max(4000).optional(),
  }),
  z.object({
    type: z.literal('grant_tools'),
    agent: z.string().trim().min(1).max(60),
    tools: Tools,
  }),
  z.object({
    type: z.literal('revoke_tools'),
    agent: z.string().trim().min(1).max(60),
    tools: Tools,
  }),
  z.object({
    type: z.literal('set_budget'),
    agent: z.string().trim().min(1).max(60),
    monthlyUsd: z.number().min(0.5).max(500),
  }),
  z.object({
    type: z.literal('set_manager'),
    agent: z.string().trim().min(1).max(60),
    manager: z.string().trim().max(60).nullable(),
    role: z.enum(['manager', 'specialist']).optional(),
  }),
  // Agents Claude Code (environnements de travail isolés).
  z.object({
    type: z.literal('setup_claude_team'),
    agents: z
      .array(
        z.object({
          name: z.string().trim().min(2).max(40),
          title: z.string().trim().min(2).max(60),
          goal: z.string().trim().min(5).max(300),
          instructions: z.string().trim().min(20).max(4000),
        }),
      )
      .min(1)
      .max(6)
      .optional(),
  }),
  z.object({ type: z.literal('assign_workspace'), agent: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal('release_workspace'), agent: z.string().trim().min(1).max(60) }),
  z.object({
    type: z.literal('set_model'),
    agent: z.string().trim().min(1).max(60),
    model: z.enum(['auto', 'economy', 'balanced', 'quality']),
  }),
  z.object({ type: z.literal('cancel_missions'), scope: z.enum(['bloquees', 'toutes']) }),
  z.object({ type: z.literal('retry_blocked') }),
  z.object({ type: z.literal('pause_system') }),
  z.object({ type: z.literal('resume_system') }),
]);
export type AdminAction = z.infer<typeof AdminActionSchema>;

const ACTION_LINE = /^\s*ACTION\s*:\s*(\{.*\})\s*$/gim;

/** Lignes « ACTION: {…} » de la réponse du modèle (les invalides sont signalées, pas exécutées). */
export function parseAdminActions(text: string): {
  actions: AdminAction[];
  invalid: number;
  rest: string;
} {
  const actions: AdminAction[] = [];
  let invalid = 0;
  const rest = text.replace(ACTION_LINE, (_m, json: string) => {
    try {
      const a = AdminActionSchema.safeParse(JSON.parse(json));
      if (a.success) actions.push(a.data);
      else invalid++;
    } catch {
      invalid++;
    }
    return '';
  });
  return { actions: actions.slice(0, 5), invalid, rest: rest.trim() };
}

/* ---------- résolution des cibles ---------- */

const norm = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const ALL = ['tous', 'toutes', 'tout le monde', 'tous les agents', 'tous les employes', 'all', '*'];

interface AgentRow {
  id: string;
  name: string;
  status: string;
}

/** Action prête à exécuter : cibles résolues, description lisible, gravité. */
export interface ResolvedAdminAction {
  action: AdminAction;
  agentIds: string[];
  /** Identifiants résolus annexes (gestionnaire, pôle). */
  extra: Record<string, string | null>;
  title: string;
  lines: string[];
  irreversible: boolean;
}

async function agentsOf(db: Db, orgId: string): Promise<AgentRow[]> {
  return db.agent.findMany({
    where: { orgId, deletedAt: null },
    select: { id: true, name: true, status: true },
    orderBy: { name: 'asc' },
  });
}

function pick(all: AgentRow[], name: string): AgentRow {
  const n = norm(name);
  const found =
    all.find((a) => norm(a.name) === n) ??
    all.find((a) => norm(a.name).startsWith(n)) ??
    all.find((a) => norm(a.name).split(/\s+/).includes(n));
  if (!found) {
    throw new DomainError(
      'NOT_FOUND',
      `Agent « ${name} » introuvable. Agents : ${all.map((a) => a.name).join(', ') || 'aucun'}.`,
    );
  }
  return found;
}

/** « tous » : tous les agents sauf celui qui parle (sauf s'il est nommé explicitement). */
function pickMany(all: AgentRow[], names: string[], self: string | null): AgentRow[] {
  if (names.some((n) => ALL.includes(norm(n)))) return all.filter((a) => a.id !== self);
  return [...new Map(names.map((n) => pick(all, n)).map((a) => [a.id, a])).values()];
}

/** « gmail.read_email », « gmail » (toutes ses actions) ou « * » (tout le catalogue réel). */
function expandTools(tools: string[], role: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const live = TOOL_CATALOG.filter(
    (t) =>
      toolAvailableIn(t, 'live') && t.id !== 'platform' && (t.id !== 'team' || role === 'manager'),
  );
  const addAll = (id: string): void => {
    const t = live.find((x) => x.id === id);
    if (!t) throw new DomainError('VALIDATION_ERROR', `Outil inconnu ou indisponible : ${id}`);
    out[id] = t.actions.filter((a) => a.risk !== 'high_impact').map((a) => a.action);
  };
  for (const raw of tools) {
    const v = raw.trim().toLowerCase();
    if (v === '*' || v === 'tout' || v === 'tous') {
      for (const t of live) addAll(t.id);
      continue;
    }
    const [id, action] = v.split('.');
    if (!action) addAll(id!);
    else out[id!] = [...new Set([...(out[id!] ?? []), action])];
  }
  return out;
}

const MODEL_LABEL = {
  auto: 'automatique (selon la mission)',
  economy: 'léger (Haiku)',
  balanced: 'équilibré (Sonnet)',
  quality: 'le plus puissant (Opus)',
} as const;

const toolsLabel = (g: Record<string, string[]>): string =>
  Object.entries(g)
    .map(([id, acts]) => `${TOOL_CATALOG.find((t) => t.id === id)?.name ?? id} (${acts.length})`)
    .join(', ');

export async function resolveAdminAction(
  db: Db,
  input: { orgId: string; selfAgentId: string | null; action: AdminAction },
): Promise<ResolvedAdminAction> {
  const { orgId, action: a } = input;
  const all = await agentsOf(db, orgId);
  const names = (rows: AgentRow[]): string => rows.map((r) => r.name).join(', ');
  const base = { action: a, extra: {} as Record<string, string | null>, irreversible: false };
  switch (a.type) {
    case 'pause_agents':
    case 'resume_agents':
    case 'deactivate_agents':
    case 'delete_agents': {
      const rows = pickMany(all, a.agents, input.selfAgentId);
      if (rows.length === 0) throw new DomainError('VALIDATION_ERROR', 'Aucun agent concerné.');
      const verb = {
        pause_agents: '⏸ Mettre en pause',
        resume_agents: '▶️ Réactiver',
        deactivate_agents: '🚫 Désactiver (renvoyer)',
        delete_agents: '🗑 Supprimer définitivement',
      }[a.type];
      return {
        ...base,
        agentIds: rows.map((r) => r.id),
        title: `${verb} ${rows.length} agent(s)`,
        lines: [
          `👥 ${names(rows)}`,
          a.type === 'deactivate_agents'
            ? 'Ils ne prennent plus aucune mission ; leurs missions en attente sont annulées. Historique conservé.'
            : a.type === 'delete_agents'
              ? '⚠️ Définitif : agents retirés du QG, missions en cours annulées, équipe rattachée au niveau supérieur.'
              : a.type === 'pause_agents'
                ? 'Aucune nouvelle mission tant qu’ils sont en pause (réversible).'
                : 'Ils reprennent leurs missions.',
        ],
        irreversible: a.type === 'delete_agents',
      };
    }
    case 'create_agent': {
      const dept = await db.department.findMany({
        where: { orgId },
        select: { id: true, name: true },
      });
      const d =
        dept.find((x) => norm(x.name) === norm(a.department)) ??
        dept.find((x) => norm(x.name).startsWith(norm(a.department)));
      if (!d) {
        throw new DomainError(
          'NOT_FOUND',
          `Pôle « ${a.department} » introuvable. Pôles : ${dept.map((x) => x.name).join(', ')}.`,
        );
      }
      const mgr = a.manager ? pick(all, a.manager) : null;
      const grants = expandTools(a.tools ?? [], a.role ?? 'specialist');
      return {
        ...base,
        agentIds: [],
        extra: { departmentId: d.id, managerId: mgr?.id ?? null },
        title: `👤 Recruter ${a.name} — ${a.title}`,
        lines: [
          `🏢 Pôle : ${d.name}${a.role === 'manager' ? ' · manager' : ''}${mgr ? ` · rattaché à ${mgr.name}` : ''}`,
          `🎯 Objectif : ${a.goal}`,
          `📋 Consignes : ${a.instructions}`,
          `🧰 Outils : ${toolsLabel(grants) || 'aucun'}`,
          `💶 Budget : ${a.monthlyBudgetUsd ?? 5} $/mois`,
        ],
      };
    }
    case 'set_instructions': {
      const r = pick(all, a.agent);
      if (!a.goal && !a.instructions) throw new DomainError('VALIDATION_ERROR', 'Rien à modifier.');
      return {
        ...base,
        agentIds: [r.id],
        title: `✏️ Modifier les consignes de ${r.name}`,
        lines: [
          ...(a.goal ? [`🎯 Nouvel objectif : ${a.goal}`] : []),
          ...(a.instructions ? [`📋 Nouvelles consignes : ${a.instructions}`] : []),
          'Ancienne version conservée (historique des versions).',
        ],
      };
    }
    case 'grant_tools':
    case 'revoke_tools': {
      const r = pick(all, a.agent);
      const role = (
        await db.agent.findUniqueOrThrow({ where: { id: r.id }, select: { role: true } })
      ).role;
      const g = expandTools(a.tools, role);
      return {
        ...base,
        agentIds: [r.id],
        title: `${a.type === 'grant_tools' ? '🔓 Donner des droits à' : '🔒 Retirer des droits à'} ${r.name}`,
        lines: [
          `🧰 ${toolsLabel(g)}`,
          ...(a.type === 'grant_tools'
            ? ['Les actions externes (envoi, publication…) resteront soumises à ta validation.']
            : []),
        ],
      };
    }
    case 'set_budget': {
      const isOrg = ['entreprise', 'organisation', 'org', 'societe'].includes(norm(a.agent));
      const r = isOrg ? null : pick(all, a.agent);
      return {
        ...base,
        agentIds: r ? [r.id] : [],
        title: `💶 Budget mensuel ${r ? `de ${r.name}` : 'de l’entreprise'} : ${a.monthlyUsd} $`,
        lines: ['Plafond dur : les missions s’arrêtent quand il est atteint.'],
      };
    }
    case 'set_manager': {
      const r = pick(all, a.agent);
      const m = a.manager ? pick(all, a.manager) : null;
      return {
        ...base,
        agentIds: [r.id],
        extra: { managerId: m?.id ?? null },
        title: `⑂ Rattacher ${r.name} ${m ? `à ${m.name}` : 'directement à toi'}`,
        lines: a.role ? [`Rôle : ${a.role === 'manager' ? 'manager' : 'spécialiste'}`] : [],
      };
    }
    case 'setup_claude_team': {
      const plan = await planClaudeTeam(db, { orgId, ...(a.agents ? { members: a.agents } : {}) });
      return {
        ...base,
        agentIds: [],
        title: `🤖 Mettre en place l’équipe Claude Code (${plan.members.length} agent(s) + chef d’orchestre)`,
        lines: claudeTeamLines(plan),
      };
    }
    case 'assign_workspace': {
      const r = pick(all, a.agent);
      if (await workspaceOfAgent(db, r.id)) {
        throw new DomainError('CONFLICT', `${r.name} a déjà un environnement Claude Code.`);
      }
      return {
        ...base,
        agentIds: [r.id],
        title: `💻 Donner un environnement Claude Code à ${r.name}`,
        lines: [
          'Ses missions s’exécuteront dans son propre environnement isolé (terminal, fichiers, mémoire).',
          'Missions plus puissantes mais plus coûteuses ; commandes sensibles toujours soumises à ta validation.',
        ],
      };
    }
    case 'release_workspace': {
      const r = pick(all, a.agent);
      if (!(await workspaceOfAgent(db, r.id))) {
        throw new DomainError('CONFLICT', `${r.name} n’a pas d’environnement Claude Code.`);
      }
      return {
        ...base,
        agentIds: [r.id],
        title: `↩️ Retirer l’environnement Claude Code de ${r.name}`,
        lines: [
          'Il redevient un agent classique. Les fichiers restent sur le volume de l’environnement, qui devient libre pour un autre agent.',
        ],
      };
    }
    case 'set_model': {
      const r = pick(all, a.agent);
      return {
        ...base,
        agentIds: [r.id],
        title: `🧠 Modèle de ${r.name} : ${MODEL_LABEL[a.model]}`,
        lines: ['Un modèle plus puissant coûte plus cher par mission.'],
      };
    }
    case 'cancel_missions':
      return {
        ...base,
        agentIds: [],
        title: `⏹ Annuler ${a.scope === 'toutes' ? 'toutes les missions en cours' : 'les missions bloquées'}`,
        lines: ['Les missions annulées restent visibles dans l’historique.'],
      };
    case 'retry_blocked':
      return {
        ...base,
        agentIds: [],
        title: '🔁 Relancer toutes les missions bloquées',
        lines: ['Chaque mission bloquée est relancée à l’identique.'],
      };
    case 'pause_system':
      return { ...base, agentIds: [], title: '⏸ Mettre tout le système en pause', lines: [] };
    case 'resume_system':
      return { ...base, agentIds: [], title: '▶️ Relancer le système', lines: [] };
  }
}

export function adminProposalText(r: ResolvedAdminAction): string {
  return [
    `🛠 ACTION PROPOSÉE${r.irreversible ? ' (DÉFINITIVE)' : ''}`,
    '━━━━━━━━━━━━━━',
    r.title,
    ...r.lines,
    '',
    'Je l’exécute ?',
  ].join('\n');
}

/* ---------- exécution (au nom du dirigeant, après validation) ---------- */

export async function executeAdminAction(
  db: Db,
  input: { orgId: string; adminId: string; label: string; resolved: ResolvedAdminAction },
): Promise<string> {
  const { orgId, adminId, resolved: r } = input;
  const actor = { kind: 'user' as const, id: adminId };
  const a = r.action;
  const reason = `Décidé par le dirigeant depuis ${input.label}`;
  const report: string[] = [];
  const each = async (fn: (id: string, name: string) => Promise<string>): Promise<void> => {
    const rows = await db.agent.findMany({
      where: { orgId, id: { in: r.agentIds } },
      select: { id: true, name: true },
    });
    for (const row of rows) {
      try {
        report.push(`✔ ${row.name} : ${await fn(row.id, row.name)}`);
      } catch (e) {
        report.push(`⚠️ ${row.name} : ${e instanceof DomainError ? e.message : 'échec'}`);
      }
    }
  };
  switch (a.type) {
    case 'pause_agents':
    case 'resume_agents':
    case 'deactivate_agents': {
      const action =
        a.type === 'pause_agents' ? 'pause' : a.type === 'resume_agents' ? 'resume' : 'deactivate';
      await each(async (id) => {
        const s = await setAgentLifecycle(db, { orgId, agentId: id, action, reason, actor });
        return s.changed
          ? { pause: 'en pause', resume: 'réactivé', deactivate: 'désactivé' }[action]
          : 'déjà dans cet état';
      });
      break;
    }
    case 'delete_agents':
      await each(async (id) => {
        const d = await deleteAgent(db, { orgId, actorId: adminId, agentId: id, reason });
        return `supprimé (${d.cancelledTasks} mission(s) annulée(s))`;
      });
      break;
    case 'create_agent': {
      const grants = expandTools(a.tools ?? [], a.role ?? 'specialist');
      const { agentId } = await createAgentByAdmin(db, {
        orgId,
        actor,
        req: {
          name: a.name,
          title: a.title,
          departmentId: r.extra['departmentId']!,
          role: a.role ?? 'specialist',
          grants,
          goal: a.goal,
          instructions: a.instructions,
          monthlyBudgetUsd: a.monthlyBudgetUsd ?? 5,
          modelTier: 'auto',
          avatarId: `avatar-${String(1 + Math.floor(Math.random() * 12)).padStart(2, '0')}`,
          skills: [],
          routines: [],
        },
      });
      if (r.extra['managerId']) {
        await updateReporting(db, {
          orgId,
          actorId: adminId,
          agentId,
          managerId: r.extra['managerId'],
          role: a.role ?? 'specialist',
          reason,
        });
      }
      report.push(`✔ ${a.name} recruté(e).`);
      break;
    }
    case 'set_instructions':
      await each(async (id) => {
        const v = await db.agentVersion.findFirstOrThrow({
          where: { agentId: id },
          orderBy: { version: 'desc' },
        });

        const out = await updateAgentVersion(db, {
          orgId,
          actorId: adminId,
          agentId: id,
          goal: a.goal ?? v.goal,
          instructions: a.instructions ?? v.instructions,
          modelTier: choiceOfPolicy(v.modelPolicy as { model?: string; auto?: boolean }),
          note: reason,
        });
        return `consignes mises à jour (version ${out.version})`;
      });
      break;
    case 'grant_tools':
      await each(async (id) => {
        const role = (await db.agent.findUniqueOrThrow({ where: { id }, select: { role: true } }))
          .role;
        for (const [toolId, actions] of Object.entries(expandTools(a.tools, role))) {
          await addAgentCatalogTool(db, {
            orgId,
            actorId: adminId,
            agentId: id,
            toolId,
            actions,
            validateCatalog: (g, allowDemoTools, rl) =>
              validateGrants(g, { allowDemoTools, role: rl }),
          });
        }
        return 'droits ajoutés';
      });
      break;
    case 'revoke_tools':
      await each(async (id) => {
        const role = (await db.agent.findUniqueOrThrow({ where: { id }, select: { role: true } }))
          .role;
        const remove = expandTools(a.tools, role);
        const current = await db.agentToolGrant.findMany({ where: { agentId: id } });
        const grants: Record<string, string[]> = {};
        for (const g of current) {
          const left = g.actions.filter((x) => !(remove[g.toolId] ?? []).includes(x));
          if (left.length) grants[g.toolId] = left;
        }
        await replaceAgentGrants(db, {
          orgId,
          actorId: adminId,
          agentId: id,
          grants,
          validateCatalog: (g, allowDemoTools, rl) =>
            validateGrants(g, { allowDemoTools, role: rl }),
        });
        return 'droits retirés';
      });
      break;
    case 'set_budget':
      if (r.agentIds.length === 0) {
        await updateBudgetLimit(db, {
          orgId,
          actorId: adminId,
          scopeType: 'org',
          scopeId: orgId,
          monthlyLimitUsd: a.monthlyUsd,
        });
        report.push(`✔ Budget de l’entreprise : ${a.monthlyUsd} $/mois.`);
      } else {
        await each(async (id) => {
          await updateBudgetLimit(db, {
            orgId,
            actorId: adminId,
            scopeType: 'agent',
            scopeId: id,
            monthlyLimitUsd: a.monthlyUsd,
          });
          return `${a.monthlyUsd} $/mois`;
        });
      }
      break;
    case 'set_manager':
      await each(async (id) => {
        const cur = (await db.agent.findUniqueOrThrow({ where: { id }, select: { role: true } }))
          .role;
        await updateReporting(db, {
          orgId,
          actorId: adminId,
          agentId: id,
          managerId: r.extra['managerId'] ?? null,
          role: a.role ?? (cur as 'manager' | 'specialist'),
          reason,
        });
        return 'rattachement mis à jour';
      });
      break;
    case 'setup_claude_team': {
      const out = await setupClaudeTeam(db, {
        orgId,
        adminId,
        reason,
        ...(a.agents ? { members: a.agents } : {}),
      });
      report.push(
        ...out.report,
        '',
        'Écris maintenant ta demande à Maestro (« @Maestro … ») : il la répartit dans l’équipe. /equipe pour suivre l’état.',
      );
      break;
    }
    case 'assign_workspace':
      await each(async (id) => {
        const slot = await bindWorkspace(db, { orgId, agentId: id });
        return `environnement ${slot} attribué`;
      });
      break;
    case 'release_workspace':
      await each(async (id) => {
        const busy = await db.workspaceJob.count({
          where: { agentId: id, status: { in: ['queued', 'running'] } },
        });
        if (busy > 0) {
          throw new DomainError(
            'CONFLICT',
            'une mission est en cours dans son environnement (arrête-la d’abord)',
          );
        }
        await unbindWorkspace(db, id);
        return 'environnement libéré';
      });
      break;
    case 'set_model':
      await each(async (id) => {
        const v = await db.agentVersion.findFirstOrThrow({
          where: { agentId: id },
          orderBy: { version: 'desc' },
        });
        const out = await updateAgentVersion(db, {
          orgId,
          actorId: adminId,
          agentId: id,
          goal: v.goal,
          instructions: v.instructions,
          modelTier: a.model,
          note: reason,
        });
        return `modèle ${MODEL_LABEL[a.model]} (version ${out.version})`;
      });
      break;
    case 'cancel_missions': {
      const tasks = await db.task.findMany({
        where: {
          orgId,
          status: {
            in:
              a.scope === 'toutes'
                ? ['created', 'queued', 'running', 'waiting_approval', 'blocked']
                : ['blocked'],
          },
        },
        select: { id: true },
        take: 200,
      });
      let n = 0;
      for (const t of tasks) {
        try {
          await cancelTask(db, { orgId, taskId: t.id, reason, actor });
          n++;
        } catch {
          /* déjà terminée entre-temps */
        }
      }
      report.push(`✔ ${n} mission(s) annulée(s).`);
      break;
    }
    case 'retry_blocked': {
      const tasks = await db.task.findMany({
        where: { orgId, status: 'blocked' },
        select: { id: true },
        take: 100,
      });
      let n = 0;
      for (const t of tasks) {
        try {
          await retryTask(db, { orgId, taskId: t.id, actor });
          n++;
        } catch {
          /* non relançable */
        }
      }
      report.push(`✔ ${n} mission(s) relancée(s).`);
      break;
    }
    case 'pause_system':
    case 'resume_system':
      await setSystemPaused(db, { orgId, paused: a.type === 'pause_system', reason, actor });
      report.push(a.type === 'pause_system' ? '✔ Système en pause.' : '✔ Système relancé.');
      break;
  }
  return ['✅ ACTION EXÉCUTÉE', '━━━━━━━━━━━━━━', r.title, ...report].join('\n');
}
