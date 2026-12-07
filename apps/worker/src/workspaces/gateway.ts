import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { buildToolDefs, SUBMIT_RESULT } from '@company-os/agents';
import {
  claimWorkspaceJob,
  completeWorkspaceJob,
  connectorToolsForGrants,
  DomainError,
  heartbeatWorkspaceJob,
  loadRunContext,
  requestWorkspaceApproval,
  saveDocument,
  saveTaskFile,
  type Db,
} from '@company-os/db';
import { classifyWorkspaceTool, redactSecrets, type Pricing } from '@company-os/policies';
import type { Activities } from '../activities';
import { createLlmProxy } from './llm-proxy';

/**
 * Passerelle des environnements de travail (réseau interne uniquement). Chaque conteneur d'agent
 * s'y authentifie avec le jeton de SON environnement et ne peut agir que sur SES travaux :
 * prendre un travail, signaler son avancement, demander une validation, appeler un outil du QG
 * (mêmes droits et validations que les autres agents), remettre fichiers et résultat, et appeler
 * le modèle (relais mesuré). Le conteneur n'a ni accès à la base, ni clé API.
 */
export interface WorkspaceGatewayDeps {
  db: Db;
  activities: Pick<Activities, 'toolStep' | 'checkApproval' | 'expireApproval' | 'checkTasks'>;
  pricing: Pricing;
  apiKey: string | null;
  /** slot -> jeton. */
  tokens: Map<string, string>;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  upstreamUrl?: string;
  fetchImpl?: typeof fetch;
  /** Journalise chaque requête (diagnostic). */
  debug?: boolean;
}

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const json = (res: ServerResponse, status: number, body: unknown): void => {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
    size += b.length;
    if (size > limit) throw new DomainError('VALIDATION_ERROR', 'Corps trop volumineux');
    chunks.push(b);
  }
  if (size === 0) return {};
  const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new DomainError('VALIDATION_ERROR', 'Objet JSON attendu');
  }
  return v as Record<string, unknown>;
}

const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-sh|sql|toml))/;
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

export function createWorkspaceGateway(deps: WorkspaceGatewayDeps) {
  const { db, log } = deps;
  const proxy = createLlmProxy(deps);
  const hashes = [...deps.tokens.entries()].map(([slot, token]) => ({ slot, hash: sha(token) }));

  const slotOf = (req: IncomingMessage): string | null => {
    const auth = req.headers['authorization'];
    const key = req.headers['x-api-key'];
    const raw =
      typeof auth === 'string' && /^bearer /i.test(auth)
        ? auth.slice(7).trim()
        : typeof key === 'string'
          ? key.trim()
          : '';
    if (!raw) return null;
    const h = sha(raw);
    let found: string | null = null;
    // Comparaison en temps constant sur tous les jetons (pas de sortie anticipée).
    for (const t of hashes) if (timingSafeEqual(h, t.hash)) found = t.slot;
    return found;
  };

  const jobOf = async (slot: string, id: string) => {
    const job = await db.workspaceJob.findFirst({ where: { id, slot } });
    if (!job) throw new DomainError('NOT_FOUND', 'Travail introuvable pour cet environnement');
    return job;
  };

  const claim = async (slot: string, body: Record<string, unknown>) => {
    const job = await claimWorkspaceJob(db, {
      slot,
      runnerVersion: str(body['runnerVersion'], 40),
      sdkVersion: str(body['sdkVersion'], 40),
      ...(body['info'] && typeof body['info'] === 'object'
        ? { info: body['info'] as Record<string, unknown> }
        : {}),
    });
    if (!job) return { job: null };
    const ctx = await loadRunContext(db, job.runId);
    // Outils du QG accordés à l'agent (la passerelle d'outils revérifie chaque appel).
    const tools = buildToolDefs(
      ctx.grants,
      ctx.org.mode === 'live' ? await connectorToolsForGrants(db, ctx.org.id, ctx.grants) : [],
    ).filter((t) => t.name !== SUBMIT_RESULT);
    return {
      job: {
        id: job.id,
        taskId: job.taskId,
        agentName: ctx.agent.name,
        prompt: job.prompt,
        systemAppend: job.systemAppend,
        model: job.model,
        effort: job.effort,
        limits: job.limits,
        resumeSessionId: job.resumeSessionId,
        attempt: job.attempt,
        tools,
      },
    };
  };

  const permission = async (slot: string, id: string, body: Record<string, unknown>) => {
    const job = await jobOf(slot, id);
    const toolName = str(body['toolName'], 120);
    const input =
      body['input'] && typeof body['input'] === 'object'
        ? (body['input'] as Record<string, unknown>)
        : {};
    const d = classifyWorkspaceTool(toolName, input);
    if (d.decision === 'allow') return { decision: 'allow' };
    if (d.decision === 'deny') return { decision: 'deny', message: d.reason };
    const command =
      toolName === 'Bash' ? str(input['command'], 4000) : JSON.stringify(input).slice(0, 4000);
    const r = await requestWorkspaceApproval(db, {
      orgId: job.orgId,
      agentId: job.agentId,
      taskId: job.taskId,
      action: toolName.toLowerCase(),
      riskReason: d.reason,
      safePreview: {
        commande: redactSecrets(command).slice(0, 1500),
        environnement: slot,
      },
      idempotencyKey: `ws:${job.id}:${str(body['toolUseId'], 80) || 'x'}`,
    });
    return { decision: 'ask', approvalId: r.approvalId, message: d.reason };
  };

  const approvalStatus = async (slot: string, id: string, approvalId: string) => {
    const job = await jobOf(slot, id);
    const a = await db.approvalRequest.findFirst({
      where: { id: approvalId, orgId: job.orgId, agentId: job.agentId },
    });
    if (!a) throw new DomainError('NOT_FOUND', 'Validation introuvable');
    let status = await deps.activities.checkApproval({ approvalId });
    if (status === 'pending') status = await deps.activities.expireApproval({ approvalId });
    return { status };
  };

  const tool = async (slot: string, id: string, body: Record<string, unknown>) => {
    const job = await jobOf(slot, id);
    if (job.status !== 'running') throw new DomainError('CONFLICT', 'Travail terminé');
    const r = await deps.activities.toolStep({
      runId: job.runId,
      step: job.turns,
      toolUseId: str(body['toolUseId'], 120) || `ws-${Date.now()}`,
      name: str(body['name'], 200),
      input: body['input'] ?? {},
      causationId: null,
      ...(typeof body['approvalId'] === 'string' ? { approvalId: body['approvalId'] } : {}),
    });
    if (r.approvalId) return { pending: { approvalId: r.approvalId } };
    if (r.waitForTasks) return { pending: { taskIds: r.waitForTasks } };
    return { content: r.content, isError: r.isError };
  };

  const file = async (slot: string, id: string, body: Record<string, unknown>) => {
    const job = await jobOf(slot, id);
    const name = str(body['name'], 160) || 'fichier';
    const mime = str(body['mime'], 100) || 'application/octet-stream';
    const bytes = Buffer.from(str(body['base64'], 8 * 1024 * 1024), 'base64');
    if (bytes.length === 0) throw new DomainError('VALIDATION_ERROR', 'Fichier vide');
    const text = TEXT_MIME.test(mime) ? bytes.toString('utf8') : null;
    // Texte : livrable de l'entreprise (lisible par l'équipe, page Livrables). Sinon : fichier joint.
    if (text !== null && !text.includes('\u0000') && text.length <= 200_000) {
      await saveDocument(db, {
        orgId: job.orgId,
        agentId: job.agentId,
        taskId: job.taskId,
        title: name,
        content: redactSecrets(text),
      });
      return { saved: 'document' };
    }
    await saveTaskFile(db, { orgId: job.orgId, taskId: job.taskId, name, mime, bytes });
    return { saved: 'file' };
  };

  const result = async (slot: string, id: string, body: Record<string, unknown>) => {
    const job = await jobOf(slot, id);
    const s = str(body['status'], 20);
    const status =
      s === 'completed' ? 'succeeded' : s === 'blocked' || s === 'cancelled' ? s : 'failed';
    const done = await completeWorkspaceJob(db, {
      jobId: job.id,
      slot,
      status,
      resultText: redactSecrets(str(body['summary'], 12000)) || '(aucun compte rendu)',
      // Une cause posée par la plateforme (budget, pause) prime sur celle déclarée par le runner.
      errorCode:
        status === 'succeeded' ? null : (job.errorCode ?? (str(body['errorCode'], 40) || null)),
      sessionId: str(body['sessionId'], 80) || null,
      ...(typeof body['turns'] === 'number' ? { turns: body['turns'] } : {}),
    });
    return { recorded: done };
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://gateway');
    if (url.pathname === '/health') return json(res, 200, { status: 'ok' });
    const slot = slotOf(req);
    if (!slot) return json(res, 401, { error: 'Jeton d’environnement invalide' });
    if (url.pathname.startsWith('/v1/')) return proxy(req, res, slot);
    const m = /^\/ws\/jobs\/([0-9a-f-]{36})\/(\w+)(?:\/([0-9a-f-]{36}))?$/.exec(url.pathname);
    if (req.method === 'POST' && url.pathname === '/ws/claim') {
      return json(res, 200, await claim(slot, await readJson(req, 64 * 1024)));
    }
    if (!m) return json(res, 404, { error: 'Route inconnue' });
    const [, id, what, sub] = m as unknown as [string, string, string, string | undefined];
    if (req.method === 'GET' && what === 'approval' && sub) {
      return json(res, 200, await approvalStatus(slot, id, sub));
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'Méthode non permise' });
    const body = await readJson(req, what === 'file' ? 8 * 1024 * 1024 : 1024 * 1024);
    switch (what) {
      case 'heartbeat': {
        const progress = Array.isArray(body['progress'])
          ? (body['progress'] as unknown[])
              .filter((p): p is { kind: unknown; label: unknown } => !!p && typeof p === 'object')
              .map((p) => ({
                kind: str(p.kind, 16) || 'tool',
                label: redactSecrets(str(p.label, 200)),
              }))
              .filter((p) => p.label)
          : [];
        return json(
          res,
          200,
          await heartbeatWorkspaceJob(db, {
            jobId: id,
            slot,
            progress,
            sessionId: str(body['sessionId'], 80) || null,
            ...(typeof body['turns'] === 'number' ? { turns: body['turns'] } : {}),
          }),
        );
      }
      case 'permission':
        return json(res, 200, await permission(slot, id, body));
      case 'tool':
        return json(res, 200, await tool(slot, id, body));
      case 'tasks': {
        const job = await jobOf(slot, id);
        const ids = Array.isArray(body['taskIds'])
          ? (body['taskIds'] as unknown[]).filter((x): x is string => typeof x === 'string')
          : [];
        return json(res, 200, await deps.activities.checkTasks({ runId: job.runId, taskIds: ids }));
      }
      case 'file':
        return json(res, 200, await file(slot, id, body));
      case 'result':
        return json(res, 200, await result(slot, id, body));
      default:
        return json(res, 404, { error: 'Route inconnue' });
    }
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    if (deps.debug) {
      res.on('finish', () =>
        log('passerelle', { m: req.method, url: req.url, status: res.statusCode }),
      );
    }
    route(req, res).catch((err: unknown) => {
      if (err instanceof DomainError) {
        const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
        return json(res, status, { error: err.message, code: err.code });
      }
      log('passerelle : erreur', { err: String(err).slice(0, 200) });
      if (err instanceof SyntaxError) return json(res, 400, { error: 'JSON invalide' });
      json(res, 500, { error: 'Erreur interne' });
    });
  };

  return {
    handler,
    listen: (port: number, host = '0.0.0.0'): Promise<Server> =>
      new Promise((resolve, reject) => {
        const server = createServer(handler);
        server.once('error', reject);
        server.listen(port, host, () => resolve(server));
      }),
  };
}

/** « ws-1:jeton,ws-2:jeton » → table des jetons (jetons de moins de 24 caractères refusés). */
/**
 * « ws-1:jeton,ws-2:jeton… » → emplacements utilisables. `count` (nombre d'environnements
 * réellement démarrés sur ce serveur) limite la liste aux premiers : un emplacement sans conteneur
 * ne doit pas pouvoir être attribué à un agent.
 */
export function parseWorkspaceTokens(
  raw: string | undefined,
  count?: number | null,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? '').split(',')) {
    if (count !== undefined && count !== null && out.size >= count) break;
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const slot = part.slice(0, i).trim();
    const token = part.slice(i + 1).trim();
    if (/^[a-z0-9-]{2,24}$/.test(slot) && token.length >= 24) out.set(slot, token);
  }
  return out;
}
