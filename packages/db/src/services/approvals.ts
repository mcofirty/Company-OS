import { randomUUID } from 'node:crypto';
import { instructionsFor, PROMPT_VERSION } from '@company-os/agents';
import { anchorsOfKind, HQ_MAP } from '@company-os/world';
import type { ApprovalView } from '@company-os/contracts';
import type { Db } from '../client';
import { isHrDepartment } from './hierarchy';
import { DomainError } from '../errors';
import { withOrgTx, type OrgTxContext } from '../events';
import { approvalView } from '../views';
import { createAgentInTx } from './agents';

const base = { classification: 'internal' } as const;
const DEFAULT_DEADLINE_MS = 30 * 60_000;
type Preview = Record<string, string | number | boolean | string[]>;

/** Autorisations par défaut proposées pour un nouvel agent (minimales, lecture/brouillon). */
const DEFAULT_GRANTS: Record<string, Record<string, string[]>> = {
  operations: { docs: ['draft_doc'], email: ['draft_email'] },
  sales: { crm: ['lookup_lead'], email: ['draft_email'] },
  marketing: { docs: ['draft_doc'], search: ['search'] },
  finance: { analytics: ['query_metrics'] },
  rh: { ats: ['list_candidates'] },
  direction: { analytics: ['query_metrics'] },
};
const NAME_POOL = ['Alix', 'Jules', 'Sacha', 'Maëlle', 'Noé', 'Zoé', 'Ilyes', 'Lou'];

/** Met une invocation d'outil externe en attente de validation humaine (docs/05 §5). */
export async function requestInvocationApproval(
  db: Db,
  input: {
    orgId: string;
    invocationId: string;
    riskReason: string;
    safePreview: Preview;
    causationId: string | null;
    now?: Date;
  },
): Promise<{ approval: ApprovalView; eventId: string | null }> {
  const now = input.now ?? new Date();
  const { result } = await withOrgTx(db, input.orgId, now, async (ctx) => {
    const { tx, orgId } = ctx;
    const existing = await tx.approvalRequest.findUnique({
      where: { invocationId: input.invocationId },
    });
    if (existing) return { approval: approvalView(existing), eventId: null };
    const inv = await tx.toolInvocation.findFirst({ where: { id: input.invocationId, orgId } });
    if (!inv) throw new DomainError('NOT_FOUND', 'Invocation introuvable');
    if (inv.status !== 'requested' && inv.status !== 'authorized') {
      throw new DomainError('CONFLICT', `Invocation ${inv.status} : validation impossible`);
    }
    await tx.toolInvocation.update({ where: { id: inv.id }, data: { status: 'waiting_approval' } });
    await tx.agent.update({ where: { id: inv.agentId }, data: { activity: 'waiting_approval' } });
    const row = await tx.approvalRequest.create({
      data: {
        id: randomUUID(),
        orgId,
        kind: 'tool_action',
        agentId: inv.agentId,
        taskId: inv.taskId,
        invocationId: inv.id,
        toolId: inv.toolId,
        action: inv.action,
        riskReason: input.riskReason,
        safePreview: input.safePreview,
        payload: {},
        idempotencyKey: `inv:${inv.id}`,
        requestedAt: now,
        deadlineAt: new Date(now.getTime() + DEFAULT_DEADLINE_MS),
      },
    });
    const eventId = emitRequested(ctx, row, inv.correlationId, input.causationId);
    return { approval: approvalView(row), eventId };
  });
  return result;
}

export interface HireProposal {
  departmentId: string;
  title: string;
  justification: string;
}

/** Les RH proposent un agent : rien n'est créé avant la décision d'un admin humain. */
export async function proposeAgentHire(
  db: Db,
  input: {
    orgId: string;
    requesterAgentId: string;
    taskId: string | null;
    proposal: HireProposal;
    idempotencyKey: string;
    correlationId: string;
    causationId: string | null;
    now?: Date;
  },
): Promise<{ approval: ApprovalView }> {
  const now = input.now ?? new Date();
  const { result } = await withOrgTx(db, input.orgId, now, async (ctx) => {
    const { tx, orgId } = ctx;
    const prior = await tx.approvalRequest.findUnique({
      where: { orgId_idempotencyKey: { orgId, idempotencyKey: input.idempotencyKey } },
    });
    if (prior) return { approval: approvalView(prior) };
    const dept = await tx.department.findFirst({
      where: { orgId, roomId: input.proposal.departmentId },
    });
    if (!dept)
      throw new DomainError(
        'VALIDATION_ERROR',
        `Département ${input.proposal.departmentId} inconnu`,
      );
    const count = await tx.agent.count({ where: { orgId } });
    const pending = await tx.approvalRequest.count({ where: { orgId, kind: 'agent_hire' } });
    const n = count + pending + 1;
    const name = NAME_POOL[(n - 1) % NAME_POOL.length] ?? 'Agent';
    const grants = DEFAULT_GRANTS[dept.roomId] ?? {};
    const payload = {
      agentId: `${dept.roomId}-${String(n).padStart(2, '0')}`,
      name,
      title: input.proposal.title.slice(0, 60),
      role: 'specialist',
      departmentId: dept.id,
      roomId: dept.roomId,
      managerId: dept.managerAgentId,
      avatarId: `avatar-0${(n % 8) + 1}`,
      grants,
      budgetMicros: 2_000_000,
    };
    const row = await tx.approvalRequest.create({
      data: {
        id: randomUUID(),
        orgId,
        kind: 'agent_hire',
        agentId: input.requesterAgentId,
        taskId: input.taskId,
        riskReason: `Création d'une identité d'agent active et attribution de droits : décision humaine obligatoire. Motif : ${input.proposal.justification.slice(0, 160)}`,
        safePreview: {
          name,
          title: payload.title,
          department: dept.name,
          manager: dept.managerAgentId ?? '—',
          tools: Object.entries(grants).map(([t, a]) => `${t}:${a.join('+')}`),
          monthlyBudgetUsd: 2,
        },
        payload,
        idempotencyKey: input.idempotencyKey,
        requestedAt: now,
        deadlineAt: new Date(now.getTime() + 24 * 3600_000),
      },
    });
    emitRequested(ctx, row, input.correlationId, input.causationId);
    return { approval: approvalView(row) };
  });
  return result;
}

const slugName = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'agent';

/**
 * Un manager (organisation live) propose un subordonné direct. Rien n'est créé avant la décision
 * d'un administrateur humain. Droits demandés ⊆ droits du manager, sans l'outil Équipe ni les
 * actions de plateforme (pas d'escalade, pas de recrutement en chaîne sans décision humaine).
 */
/** Comparaison tolérante des noms de pôle (casse, accents, espaces). */
function norm(v: string): string {
  return v
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

export async function proposeSubordinate(
  db: Db,
  input: {
    orgId: string;
    managerAgentId: string;
    taskId: string | null;
    name: string;
    title: string;
    goal: string;
    instructions: string;
    tools: string;
    justification: string;
    /** Pôle d'affectation (nom, identifiant ou zone) ; vide = celui du manager. */
    department?: string;
    /** « specialist » (défaut) ou « manager ». */
    role?: string;
    /** Manager du nouvel agent (nom ou identifiant) ; vide = le proposant. */
    reportsTo?: string;
    idempotencyKey: string;
    correlationId: string;
    causationId: string | null;
    now?: Date;
  },
): Promise<{ approval: ApprovalView }> {
  const now = input.now ?? new Date();
  const { result } = await withOrgTx(db, input.orgId, now, async (ctx) => {
    const { tx, orgId } = ctx;
    const prior = await tx.approvalRequest.findUnique({
      where: { orgId_idempotencyKey: { orgId, idempotencyKey: input.idempotencyKey } },
    });
    if (prior) return { approval: approvalView(prior) };
    if (ctx.mode !== 'live') {
      throw new DomainError('POLICY_DENIED', 'Recrutement par un manager : organisations live');
    }
    const manager = await tx.agent.findFirst({
      where: { id: input.managerAgentId, orgId, deletedAt: null },
      include: { grants: true, department: true },
    });
    if (!manager || manager.role !== 'manager') {
      throw new DomainError('POLICY_DENIED', 'Seul un agent manager peut proposer un subordonné');
    }
    // Agent rattaché directement au dirigeant humain (ex. assistant personnel) : peut proposer un
    // agent dans n'importe quel pôle, y compris un manager. Les autres : un spécialiste de leur pôle.
    // Responsable RH (manager du pôle RH) : recrute pour toute l'entreprise, comme un agent de tête.
    const hr = isHrDepartment(manager.department);
    const topLevel = manager.managerId === null || hr;
    const role: 'specialist' | 'manager' =
      (input.role ?? '').trim().toLowerCase() === 'manager' ? 'manager' : 'specialist';
    if (role === 'manager' && !topLevel) {
      throw new DomainError(
        'POLICY_DENIED',
        'Proposer un manager : réservé aux agents rattachés directement au dirigeant et au responsable RH',
      );
    }
    let target = manager.department;
    const wanted = norm(input.department ?? '');
    if (wanted && wanted !== norm(manager.department.name)) {
      const all = await tx.department.findMany({ where: { orgId } });
      const found = all.find(
        (d) => norm(d.name) === wanted || norm(d.id) === wanted || norm(d.roomId) === wanted,
      );
      if (!found) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Pôle inconnu « ${input.department} ». Pôles : ${all.map((d) => d.name).join(', ')}`,
        );
      }
      if (found.id !== manager.departmentId && !topLevel) {
        throw new DomainError(
          'POLICY_DENIED',
          'Recruter dans un autre pôle : réservé aux agents rattachés directement au dirigeant et au responsable RH',
        );
      }
      target = found;
    }
    // Rattachement : le proposant par défaut ; un autre manager (agents de tête / RH) si demandé,
    // sinon le responsable du pôle cible quand on recrute pour un autre pôle.
    let reportsTo: { id: string; name: string } = { id: manager.id, name: manager.name };
    const wantedBoss = norm(input.reportsTo ?? '');
    if (wantedBoss && wantedBoss !== norm(manager.name) && wantedBoss !== norm(manager.id)) {
      if (!topLevel) {
        throw new DomainError(
          'POLICY_DENIED',
          'Rattacher à un autre manager : réservé aux agents rattachés au dirigeant et au responsable RH',
        );
      }
      const candidates = await tx.agent.findMany({
        where: { orgId, deletedAt: null, status: 'active' },
        select: { id: true, name: true, role: true },
      });
      const boss = candidates.find((a) => norm(a.name) === wantedBoss || norm(a.id) === wantedBoss);
      if (!boss) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Manager inconnu « ${input.reportsTo} » : indiquez le nom exact d'un agent`,
        );
      }
      reportsTo = { id: boss.id, name: boss.name };
    } else if (target.id !== manager.departmentId) {
      const head = await tx.agent.findFirst({
        where: {
          orgId,
          deletedAt: null,
          status: 'active',
          role: 'manager',
          departmentId: target.id,
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true },
      });
      if (head) reportsTo = head;
    }
    const name = input.name.trim().slice(0, 40);
    const title = input.title.trim().slice(0, 60);
    if (name.length < 2 || title.length < 2) {
      throw new DomainError('VALIDATION_ERROR', 'Nom et intitulé du poste requis');
    }
    const pending = await tx.approvalRequest.count({
      where: { orgId, kind: 'agent_hire', status: 'pending', agentId: manager.id },
    });
    if (pending >= 3) {
      throw new DomainError('CONFLICT', 'Déjà 3 propositions en attente de décision humaine');
    }
    const own = new Map(manager.grants.map((g) => [g.toolId, new Set(g.actions)]));
    const grants: Record<string, string[]> = {};
    for (const raw of input.tools
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)) {
      const [toolId, action] = raw.split('.');
      if (!toolId || !action) continue;
      if (toolId === 'team' || toolId === 'platform') {
        throw new DomainError('POLICY_DENIED', `${raw} : outil non transmissible`);
      }
      if (!own.get(toolId)?.has(action)) {
        throw new DomainError('POLICY_DENIED', `${raw} : le manager ne possède pas ce droit`);
      }
      grants[toolId] = [...new Set([...(grants[toolId] ?? []), action])];
    }
    const count = await tx.agent.count({ where: { orgId } });
    const payload: HirePayload = {
      agentId: `${slugName(name)}-${randomUUID().slice(0, 6)}`,
      name,
      title,
      role,
      departmentId: target.id,
      roomId: target.roomId,
      managerId: reportsTo.id,
      avatarId: `avatar-0${(count % 8) + 1}`,
      grants,
      budgetMicros: 1_000_000,
      goal: input.goal.trim().slice(0, 300) || title,
      instructions: input.instructions.trim().slice(0, 3000),
    };
    const row = await tx.approvalRequest.create({
      data: {
        id: randomUUID(),
        orgId,
        kind: 'agent_hire',
        agentId: manager.id,
        taskId: input.taskId,
        riskReason: `${manager.name} propose de recruter ${name} (${role === 'manager' ? 'manager' : 'spécialiste'}, ${target.name}) : création d'identité et de droits, décision humaine obligatoire. Motif : ${input.justification.slice(0, 160)}`,
        safePreview: {
          name,
          title,
          department: target.name,
          role: role === 'manager' ? 'Manager' : 'Spécialiste',
          manager: reportsTo.name,
          proposedBy: manager.name,
          goal: payload.goal ?? '',
          tools: Object.entries(grants).map(([t, a]) => `${t}:${a.join('+')}`),
          monthlyBudgetUsd: 1,
        },
        payload: payload as unknown as object,
        idempotencyKey: input.idempotencyKey,
        requestedAt: now,
        deadlineAt: new Date(now.getTime() + 72 * 3600_000),
      },
    });
    emitRequested(ctx, row, input.correlationId, input.causationId);
    return { approval: approvalView(row) };
  });
  return result;
}

const clipPreview = (p: Preview): Preview =>
  Object.fromEntries(
    Object.entries(p ?? {})
      .slice(0, 30)
      .map(([k, v]) => [
        k.slice(0, 60),
        typeof v === 'string'
          ? v.length > 300
            ? `${v.slice(0, 297)}…`
            : v
          : Array.isArray(v)
            ? v.slice(0, 20).map((x) => String(x).slice(0, 80))
            : v,
      ]),
  );

/**
 * Demande de validation d'une commande d'un agent Claude Code (action qui sort de son
 * environnement : publier, déployer, envoyer…). Idempotente par (travail, appel d'outil).
 */
export async function requestWorkspaceApproval(
  db: Db,
  input: {
    orgId: string;
    agentId: string;
    taskId: string;
    action: string;
    riskReason: string;
    safePreview: Preview;
    idempotencyKey: string;
    now?: Date;
  },
): Promise<{ approvalId: string; status: string }> {
  const now = input.now ?? new Date();
  const { result } = await withOrgTx(db, input.orgId, now, async (ctx) => {
    const { tx, orgId } = ctx;
    const existing = await tx.approvalRequest.findUnique({
      where: { orgId_idempotencyKey: { orgId, idempotencyKey: input.idempotencyKey } },
    });
    if (existing) return { approvalId: existing.id, status: existing.status };
    const task = await tx.task.findFirst({ where: { id: input.taskId, orgId } });
    if (!task) throw new DomainError('NOT_FOUND', 'Mission introuvable');
    const row = await tx.approvalRequest.create({
      data: {
        id: randomUUID(),
        orgId,
        kind: 'tool_action',
        agentId: input.agentId,
        taskId: input.taskId,
        invocationId: null,
        toolId: 'workspace',
        action: input.action.slice(0, 64),
        riskReason: input.riskReason.slice(0, 280),
        safePreview: input.safePreview,
        payload: {},
        idempotencyKey: input.idempotencyKey,
        requestedAt: now,
        deadlineAt: new Date(now.getTime() + DEFAULT_DEADLINE_MS),
      },
    });
    await tx.agent.updateMany({
      where: { id: input.agentId, activity: 'working' },
      data: { activity: 'waiting_approval' },
    });
    emitRequested(ctx, row, task.correlationId, null);
    return { approvalId: row.id, status: row.status };
  });
  return result;
}

function emitRequested(
  ctx: OrgTxContext,
  row: {
    id: string;
    kind: string;
    agentId: string;
    taskId: string | null;
    invocationId: string | null;
    toolId: string | null;
    action: string | null;
    riskReason: string;
    safePreview: unknown;
    deadlineAt: Date;
  },
  correlationId: string,
  causationId: string | null,
): string {
  return ctx.emit({
    ...base,
    type: 'approval.requested',
    aggregateType: 'approval',
    aggregateId: row.id,
    aggregateVersion: 1,
    correlationId,
    causationId,
    actor: { kind: 'agent', id: row.agentId },
    provenance: ctx.mode,
    payload: {
      approvalId: row.id,
      kind: row.kind === 'agent_hire' ? 'agent_hire' : 'tool_action',
      agentId: row.agentId,
      taskId: row.taskId,
      invocationId: row.invocationId,
      toolId: row.toolId,
      action: row.action,
      riskReason: row.riskReason.slice(0, 280),
      // L'événement porte un aperçu court (contrat : 300 caractères par champ) ; la demande en
      // base garde l'aperçu complet (corps d'email, commande), lu par le QG et la messagerie.
      safePreview: clipPreview(row.safePreview as Preview),
      deadlineAt: row.deadlineAt.toISOString(),
    },
  });
}

export type Decision = 'approved' | 'rejected' | 'expired';

/**
 * Décision humaine (ou expiration système). Terminale et idempotente : une seconde décision
 * identique ne fait rien (double-clic), une décision contraire est refusée (CONFLICT).
 * - tool_action refusée : l'invocation passe `rejected` (jamais exécutée) ;
 * - agent_hire approuvée : création de l'agent, droits explicites, poste libre, activation.
 */
export async function decideApproval(
  db: Db,
  input: {
    orgId: string;
    approvalId: string;
    decision: Decision;
    reviewer: { kind: 'user' | 'system'; id: string };
    reason: string;
    now?: Date;
  },
): Promise<{ approval: ApprovalView; changed: boolean; workflowId: string | null }> {
  const now = input.now ?? new Date();
  const { result } = await withOrgTx(db, input.orgId, now, async (ctx) => {
    const { tx, orgId } = ctx;
    const a = await tx.approvalRequest.findFirst({ where: { id: input.approvalId, orgId } });
    if (!a) throw new DomainError('NOT_FOUND', 'Demande de validation introuvable');
    const workflowId = a.invocationId
      ? ((
          await tx.toolInvocation.findUnique({
            where: { id: a.invocationId },
            include: { agentRun: true },
          })
        )?.agentRun.workflowId ?? null)
      : null;
    if (a.status !== 'pending') {
      if (a.status === input.decision)
        return { approval: approvalView(a), changed: false, workflowId };
      throw new DomainError('CONFLICT', `Déjà décidée (${a.status})`);
    }
    if (input.decision !== 'expired' && input.reviewer.kind !== 'user') {
      throw new DomainError('FORBIDDEN', 'Seul un humain habilité peut décider');
    }
    if (input.decision !== 'expired' && now > a.deadlineAt) {
      throw new DomainError('CONFLICT', 'Demande expirée');
    }
    const updated = await tx.approvalRequest.update({
      where: { id: a.id },
      data: {
        status: input.decision,
        reviewedBy: input.reviewer.id,
        reviewedAt: now,
        decisionReason: input.reason.slice(0, 280),
        version: { increment: 1 },
      },
    });
    const correlationId =
      (a.taskId ? (await tx.task.findUnique({ where: { id: a.taskId } }))?.correlationId : null) ??
      randomUUID();
    const decided = ctx.emit({
      ...base,
      type: 'approval.decided',
      aggregateType: 'approval',
      aggregateId: a.id,
      aggregateVersion: 2,
      correlationId,
      causationId: null,
      actor: input.reviewer,
      provenance: ctx.mode,
      payload: {
        approvalId: a.id,
        decision: input.decision,
        reviewerId: input.reviewer.id,
        reason: input.reason.slice(0, 280),
      },
    });

    if (a.kind === 'tool_action' && !a.invocationId) {
      // Commande d'un agent Claude Code : il reprend son travail (ou adapte sa suite si refusée).
      await tx.agent.updateMany({
        where: { id: a.agentId, activity: 'waiting_approval' },
        data: { activity: 'working' },
      });
    }
    if (a.kind === 'tool_action' && a.invocationId) {
      await tx.agent.updateMany({
        where: { id: a.agentId, activity: 'waiting_approval' },
        data: { activity: 'working' },
      });
      if (input.decision !== 'approved') {
        const inv = await tx.toolInvocation.update({
          where: { id: a.invocationId },
          data: {
            status: 'rejected',
            endedAt: now,
            errorCode: input.decision === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_REJECTED',
          },
        });
        ctx.emit({
          ...base,
          type: 'tool.invocation.rejected',
          aggregateType: 'tool_invocation',
          aggregateId: inv.id,
          aggregateVersion: 3,
          correlationId: inv.correlationId,
          causationId: decided,
          actor: { kind: 'system', id: 'tool-gateway' },
          provenance: inv.provenance,
          payload: {
            invocationId: inv.id,
            toolId: inv.toolId,
            agentId: inv.agentId,
            taskId: inv.taskId,
            reasonCode: input.decision === 'expired' ? 'APPROVAL_EXPIRED' : 'APPROVAL_REJECTED',
          },
        });
      }
    }

    if (a.kind === 'agent_hire' && input.decision === 'approved') {
      await hireFromProposal(
        ctx,
        a.payload as unknown as HirePayload,
        input.reviewer,
        decided,
        correlationId,
      );
    }
    return { approval: approvalView(updated), changed: true, workflowId };
  });
  return result;
}

interface HirePayload {
  agentId: string;
  name: string;
  title: string;
  role: 'specialist' | 'manager';
  departmentId: string;
  roomId: string;
  managerId: string | null;
  avatarId: string;
  grants: Record<string, string[]>;
  budgetMicros: number;
  /** Recrutement par un manager (live) : objectif et consignes rédigés par lui. */
  goal?: string;
  instructions?: string;
}

async function hireFromProposal(
  ctx: OrgTxContext,
  p: HirePayload,
  reviewer: { kind: 'user' | 'system'; id: string },
  causationId: string,
  correlationId: string,
): Promise<void> {
  const { tx, orgId } = ctx;
  // Poste libre du département (contrainte unique org+poste), sinon salle d'attente.
  const taken = new Set(
    (await tx.agent.findMany({ where: { orgId }, select: { deskAnchor: true } })).map(
      (a) => a.deskAnchor,
    ),
  );
  // Postes utilisables : la capacité du pôle (décision humaine), dans la limite des postes de la zone.
  const capacity =
    (await tx.department.findFirst({ where: { id: p.departmentId, orgId } }))?.capacity ?? 6;
  const desk =
    anchorsOfKind(HQ_MAP, 'desk', p.roomId)
      .slice(0, capacity)
      .find((d) => !taken.has(d.id)) ??
    anchorsOfKind(HQ_MAP, 'waiting').find((d) => !taken.has(d.id));
  if (!desk) throw new DomainError('CONFLICT', 'Aucun poste ni place d’attente disponible');
  const r = await createAgentInTx(ctx, {
    id: p.agentId,
    name: p.name,
    title: p.title,
    role: p.role,
    departmentId: p.departmentId,
    managerId: p.managerId,
    avatarId: p.avatarId,
    deskAnchor: desk.id,
    grants: p.grants,
    createdBy: reviewer, // l'approbateur humain, jamais l'agent RH
    provenance: ctx.mode,
    activate: true,
    causationId,
    correlationId,
    initialVersion: {
      promptVersion: PROMPT_VERSION,
      instructions: p.instructions
        ? `${instructionsFor(p.roomId, p.role)}\n\nConsignes de son manager (validées par un administrateur) :\n${p.instructions}`
        : instructionsFor(p.roomId, p.role),
      goal: p.goal ?? `${p.title} — ${p.roomId}`,
      modelPolicy: { model: 'claude-opus-5-5', effort: 'medium', maxTokens: 8000 },
      limits: { maxSteps: 8, maxDurationMs: 5 * 60_000, maxCostMicros: 500_000 },
    },
  });
  if (!r.created) throw new DomainError('CONFLICT', `L'agent ${p.agentId} existe déjà`);
  await tx.budget.create({
    data: {
      id: randomUUID(),
      orgId,
      scopeType: 'agent',
      scopeId: p.agentId,
      limitMicros: p.budgetMicros,
      hardStop: true,
      alertThreshold: 0.8,
    },
  });
}

export async function getApprovalStatus(db: Db, approvalId: string): Promise<string> {
  const a = await db.approvalRequest.findUnique({ where: { id: approvalId } });
  if (!a) throw new DomainError('NOT_FOUND', 'Demande introuvable');
  return a.status;
}

/** Expire une demande dont l'échéance est passée (appelé par le workflow). */
export async function expireApprovalIfDue(
  db: Db,
  approvalId: string,
  now = new Date(),
): Promise<string> {
  const a = await db.approvalRequest.findUnique({ where: { id: approvalId } });
  if (!a) throw new DomainError('NOT_FOUND', 'Demande introuvable');
  if (a.status !== 'pending' || now <= a.deadlineAt) return a.status;
  const r = await decideApproval(db, {
    orgId: a.orgId,
    approvalId,
    decision: 'expired',
    reviewer: { kind: 'system', id: 'approval-timeout' },
    reason: 'Échéance dépassée sans décision',
    now,
  });
  return r.approval.status;
}
