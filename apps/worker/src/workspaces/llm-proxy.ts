import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  loadRunContext,
  nextLlmStep,
  recordLlmCall,
  releaseBudget,
  reserveBudget,
  runningJobOfSlot,
  type Db,
  type WorkspaceLimits,
} from '@company-os/db';
import {
  costMicros,
  maxCallCostMicros,
  serverToolCostMicros,
  type Pricing,
} from '@company-os/policies';

/**
 * Relais des appels au modèle des agents Claude Code. La vraie clé API ne quitte jamais le
 * worker : le conteneur de l'agent s'authentifie avec le jeton de son environnement, et chaque
 * appel est contrôlé (travail en cours, pause, budgets, plafond de la mission) puis mesuré
 * (tokens déclarés par l'API) et imputé comme tout autre appel de la plateforme.
 * Seuls les chemins utiles à Claude Code sont relayés.
 */
export interface LlmProxyDeps {
  db: Db;
  pricing: Pricing;
  /** Clé Anthropic du serveur (null : appels refusés proprement). */
  apiKey: string | null;
  upstreamUrl?: string;
  fetchImpl?: typeof fetch;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Grille appliquée à un modèle : identifiant exact, sinon sans suffixe (date, variante), sinon le
 * modèle tarifé de la même famille, sinon le plus cher de la grille. Un appel n'est donc jamais
 * « gratuit » pour les plafonds : un identifiant inconnu est compté au prix fort, jamais à zéro.
 */
export function pricingKey(pricing: Pricing, model: string): string {
  if (pricing.models[model]) return model;
  const bare = model
    .replace(/\[[^\]]*\]$/, '')
    .replace(/@.*$/, '')
    .replace(/-\d{8}$/, '');
  if (pricing.models[bare]) return bare;
  const keys = Object.keys(pricing.models);
  const dearest = (list: string[]): string =>
    list.reduce((a, b) =>
      pricing.models[a]!.outputPerMTok >= pricing.models[b]!.outputPerMTok ? a : b,
    );
  const family = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'].find((f) => bare.includes(f));
  const same = family ? keys.filter((k) => k.includes(family)) : [];
  return dearest(same.length ? same : keys);
}

const MAX_BODY = 40 * 1024 * 1024;
const HOP = new Set([
  'host',
  'connection',
  'content-length',
  'authorization',
  'x-api-key',
  'accept-encoding',
  'transfer-encoding',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
]);

const apiError = (res: ServerResponse, status: number, type: string, message: string): void => {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
    size += b.length;
    if (size > MAX_BODY) throw new Error('corps trop volumineux');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

interface Meter {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchRequests: number;
  stopReason: string;
  seen: boolean;
}
const applyUsage = (m: Meter, u: Record<string, unknown> | undefined): void => {
  if (!u) return;
  const n = (k: string): number | null => (typeof u[k] === 'number' ? (u[k] as number) : null);
  m.inputTokens = n('input_tokens') ?? m.inputTokens;
  m.outputTokens = n('output_tokens') ?? m.outputTokens;
  m.cacheReadTokens = n('cache_read_input_tokens') ?? m.cacheReadTokens;
  m.cacheWriteTokens = n('cache_creation_input_tokens') ?? m.cacheWriteTokens;
  const st = u['server_tool_use'] as { web_search_requests?: number } | undefined;
  if (st && typeof st.web_search_requests === 'number')
    m.webSearchRequests = st.web_search_requests;
  m.seen = true;
};

/** Lit l'usage dans un flux SSE de l'API Messages, au fil de l'eau (sans le modifier). */
function sseMeter(m: Meter): (chunk: Buffer) => void {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trimEnd();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      try {
        const ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
        if (ev['type'] === 'message_start') {
          const msg = ev['message'] as Record<string, unknown> | undefined;
          if (typeof msg?.['model'] === 'string') m.model = msg['model'];
          applyUsage(m, msg?.['usage'] as Record<string, unknown> | undefined);
        } else if (ev['type'] === 'message_delta') {
          applyUsage(m, ev['usage'] as Record<string, unknown> | undefined);
          const d = ev['delta'] as { stop_reason?: string } | undefined;
          if (d?.stop_reason) m.stopReason = d.stop_reason;
        }
      } catch {
        /* ligne partielle ou non JSON : ignorée */
      }
    }
  };
}

export function createLlmProxy(deps: LlmProxyDeps) {
  const { db, pricing, log } = deps;
  const upstream = (deps.upstreamUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
  const doFetch = deps.fetchImpl ?? fetch;

  /** Arrêt propre du travail pour une raison de politique (lue par le runner au battement suivant). */
  const stopJob = async (jobId: string, code: string): Promise<void> => {
    await db.workspaceJob.updateMany({
      where: { id: jobId, status: 'running' },
      data: { errorCode: code, cancelRequested: true },
    });
  };

  return async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    slot: string,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://gateway');
    const isMessages = url.pathname === '/v1/messages';
    const isCount = url.pathname === '/v1/messages/count_tokens';
    if (req.method !== 'POST' || (!isMessages && !isCount)) {
      return apiError(res, 404, 'not_found_error', 'Chemin non relayé par la passerelle.');
    }
    const job = await runningJobOfSlot(db, slot);
    if (!job) {
      return apiError(
        res,
        403,
        'permission_error',
        'Aucun travail en cours pour cet environnement.',
      );
    }
    if (!deps.apiKey) {
      await stopJob(job.id, 'PROVIDER_UNAVAILABLE');
      return apiError(res, 401, 'authentication_error', 'Clé IA absente sur le serveur.');
    }
    let body: Buffer;
    let parsed: { model?: unknown; max_tokens?: unknown; stream?: unknown };
    try {
      body = await readBody(req);
      parsed = JSON.parse(body.toString('utf8')) as typeof parsed;
    } catch {
      return apiError(res, 400, 'invalid_request_error', 'Requête illisible.');
    }
    const model = typeof parsed.model === 'string' ? parsed.model : '';
    const maxTokens = typeof parsed.max_tokens === 'number' ? parsed.max_tokens : 4096;

    let reserve = 0;
    let step = 0;
    let correlationId = '';
    if (isMessages) {
      const ctx = await loadRunContext(db, job.runId);
      if (ctx.org.killSwitch) {
        await stopJob(job.id, 'KILL_SWITCH');
        return apiError(res, 403, 'permission_error', 'Système en pause.');
      }
      if (ctx.task.status !== 'running' || ctx.agent.deletedAt) {
        await stopJob(job.id, 'TASK_CANCELLED');
        return apiError(res, 403, 'permission_error', 'Mission arrêtée.');
      }
      const limits = job.limits as unknown as WorkspaceLimits;
      if (ctx.run.costMicros >= limits.maxCostMicros) {
        await stopJob(job.id, 'RUN_BUDGET_EXCEEDED');
        return apiError(
          res,
          400,
          'invalid_request_error',
          'Plafond de coût de la mission atteint.',
        );
      }
      // Réserve avant l'appel (≈ 3 octets par token en entrée + sortie maximale).
      const est =
        maxCallCostMicros(
          pricing,
          pricingKey(pricing, model),
          Math.ceil(body.length / 3),
          maxTokens,
        ) ?? 0;
      reserve = Math.min(est, Math.max(0, limits.maxCostMicros - ctx.run.costMicros));
      const r = await reserveBudget(db, {
        orgId: job.orgId,
        agentId: job.agentId,
        amountMicros: reserve,
      });
      if (!r.ok) {
        await stopJob(job.id, 'BUDGET_EXCEEDED');
        return apiError(res, 400, 'invalid_request_error', `Budget ${r.scope} épuisé.`);
      }
      step = await nextLlmStep(db, job.id);
      correlationId = ctx.task.correlationId;
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
    }
    headers['x-api-key'] = deps.apiKey;
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const meter: Meter = {
      model: model || null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      webSearchRequests: 0,
      stopReason: 'unknown',
      seen: false,
    };
    try {
      const up = await doFetch(`${upstream}${url.pathname}${url.search}`, {
        method: 'POST',
        headers,
        body: new Uint8Array(body),
        signal: abort.signal,
        redirect: 'error',
      });
      const type = up.headers.get('content-type') ?? 'application/json';
      const out: Record<string, string> = { 'content-type': type };
      for (const h of ['request-id', 'retry-after', 'anthropic-organization-id']) {
        const v = up.headers.get(h);
        if (v) out[h] = v;
      }
      up.headers.forEach((v, k) => {
        if (k.startsWith('anthropic-ratelimit-')) out[k] = v;
      });
      res.writeHead(up.status, out);
      const sse = type.includes('text/event-stream');
      const feed = sse ? sseMeter(meter) : null;
      const whole: Buffer[] = [];
      if (up.body) {
        const reader = up.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          if (feed) feed(chunk);
          else if (isMessages) whole.push(chunk);
          res.write(chunk);
        }
      }
      if (isMessages && up.ok && !sse) {
        try {
          const j = JSON.parse(Buffer.concat(whole).toString('utf8')) as Record<string, unknown>;
          if (typeof j['model'] === 'string') meter.model = j['model'];
          if (typeof j['stop_reason'] === 'string') meter.stopReason = j['stop_reason'];
          applyUsage(meter, j['usage'] as Record<string, unknown> | undefined);
        } catch {
          /* réponse non JSON : pas d'usage */
        }
      }
    } catch (err) {
      if (!res.headersSent) apiError(res, 502, 'api_error', 'Service IA injoignable.');
      log('llm proxy : appel interrompu', { slot, err: String(err).slice(0, 120) });
    }
    if (!isMessages) {
      if (!res.writableEnded) res.end();
      return;
    }
    // Imputation avant de clore la réponse : l'entrée est facturée dès que la réponse a commencé,
    // même interrompue.
    if (meter.seen && meter.model) {
      const usage = {
        inputTokens: meter.inputTokens,
        outputTokens: meter.outputTokens,
        cacheReadTokens: meter.cacheReadTokens,
        cacheWriteTokens: meter.cacheWriteTokens,
      };
      const tokens = costMicros(pricing, pricingKey(pricing, meter.model), usage);
      await recordLlmCall(db, {
        orgId: job.orgId,
        runId: job.runId,
        agentId: job.agentId,
        step,
        provider: 'anthropic',
        model: meter.model,
        ...usage,
        costMicros:
          tokens === null
            ? null
            : tokens +
              serverToolCostMicros(pricing, { webSearchRequests: meter.webSearchRequests }),
        reservedMicros: reserve,
        pricingVersion: pricing.version,
        stopReason: meter.stopReason,
        correlationId,
      });
    } else {
      await releaseBudget(db, { orgId: job.orgId, agentId: job.agentId, amountMicros: reserve });
    }
    // La réponse n'est close qu'une fois le coût imputé : l'appel suivant voit le total à jour.
    if (!res.writableEnded) res.end();
  };
}
