import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunnerConfig } from './config';
import type { AgentExecutor, ExecEvent, ExecTool, PermissionDecision } from './executor';
import { GatewayError, type ClaimedJob, type GatewayClient } from './gateway';

/**
 * Un travail, de la prise en charge au résultat : battements de cœur (avancement, arrêt demandé),
 * validations (politique côté serveur, décision humaine), outils du QG, délai maximal, livrables.
 * Le runner ne décide d'aucune permission : il transmet et applique les décisions de la plateforme.
 */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const MAX_FILE = 5 * 1024 * 1024;
const APPROVAL_WAIT_MS = 32 * 60_000;
const TASKS_WAIT_MS = 10 * 60_000;

const MIME: Record<string, string> = {
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  js: 'text/javascript',
  ts: 'text/plain',
  py: 'text/x-python',
  sh: 'application/x-sh',
  sql: 'application/sql',
  patch: 'text/x-diff',
  diff: 'text/x-diff',
  log: 'text/plain',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  zip: 'application/zip',
  gz: 'application/gzip',
};
const mimeOf = (file: string): string =>
  MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';

/** Libellé court d'une étape, affiché dans le suivi (les secrets sont masqués côté serveur). */
export function stepLabel(name: string, input: Record<string, unknown>): string {
  const s = (v: unknown, n = 90): string =>
    (typeof v === 'string' ? v : '').replace(/\s+/g, ' ').trim().slice(0, n);
  const file = (v: unknown): string => path.basename(s(v, 200)) || 'fichier';
  switch (name) {
    case 'Bash':
      return `💻 ${s(input['description']) || s(input['command'])}`;
    case 'Write':
      return `📝 Écrit ${file(input['file_path'])}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `✏️ Modifie ${file(input['file_path'] ?? input['notebook_path'])}`;
    case 'Read':
      return `📖 Lit ${file(input['file_path'])}`;
    case 'Grep':
    case 'Glob':
      return `🔎 Cherche ${s(input['pattern'], 60)}`;
    case 'WebSearch':
      return `🌐 Recherche : ${s(input['query'], 70)}`;
    case 'WebFetch':
      return `🌐 Lit ${s(input['url'], 70)}`;
    case 'Agent':
    case 'Task':
      return `🤝 Sous-agent : ${s(input['description'], 70)}`;
    default:
      if (name.startsWith('mcp__hq__')) return `🏢 QG : ${name.slice(9).replace(/__/g, ' · ')}`;
      return `⚙️ ${name}`;
  }
}

interface Submission {
  status: 'completed' | 'blocked' | 'failed';
  summary: string;
  deliverables: string[];
}

export interface JobDeps {
  cfg: RunnerConfig;
  gw: GatewayClient;
  executor: AgentExecutor;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
}

/**
 * Variables transmises à Claude Code : liste blanche seulement. Rien de l'environnement du
 * conteneur (jetons, réglages d'un autre Claude Code hôte, proxys) ne fuit vers l'agent.
 */
const INHERITED_ENV =
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|TZ|TMPDIR|TERM|HOSTNAME|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|CLAUDE_CONFIG_DIR|COREPACK_HOME|PNPM_HOME|LC_[A-Z]+|XDG_[A-Z_]+|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL))$/;

export function inheritedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && INHERITED_ENV.test(k)) out[k] = v;
  return out;
}

export async function runJob(job: ClaimedJob, deps: JobDeps): Promise<void> {
  const { cfg, gw, executor, log } = deps;
  const now = deps.now ?? (() => Date.now());
  const started = now();
  const abort = new AbortController();
  let stopReason: string | null = null;
  let sessionId: string | null = job.resumeSessionId;
  let turns = 0;
  let lastText = '';
  let apiError: string | null = null;
  let waited = 0;
  let submission: Submission | null = null;
  const pending: { kind: string; label: string }[] = [];

  const stop = (reason: string): void => {
    if (!stopReason) stopReason = reason;
    abort.abort();
  };

  // Dossiers de l'agent : travail, mémoire durable, espace partagé à son nom.
  const slug = job.agentName.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 40) || cfg.slot;
  await mkdir(cfg.workDir, { recursive: true });
  await mkdir(path.join(cfg.sharedDir, slug), { recursive: true }).catch(() => undefined);
  const memory = path.join(cfg.workDir, 'MEMORY.md');
  await stat(memory).catch(() =>
    writeFile(
      memory,
      `# Mémoire de ${job.agentName}\n\nNotes durables d'une mission à l'autre (décisions, conventions, état des projets).\n`,
    ),
  );

  const beat = async (): Promise<void> => {
    const progress = pending.splice(0, pending.length);
    try {
      const r = await gw.heartbeat(job.id, { progress, sessionId, turns });
      if (r.cancel) stop(r.reason ?? 'TASK_CANCELLED');
    } catch (err) {
      // Passerelle momentanément injoignable : l'avancement est renvoyé au prochain battement.
      pending.unshift(...progress);
      if (err instanceof GatewayError && err.status === 401) stop('RUNNER_UNAUTHORIZED');
    }
  };
  const timer = setInterval(() => {
    // Délai maximal du travail, hors attente d'une décision humaine.
    if (now() - started - waited > job.limits.maxDurationMs) stop('TIMEOUT');
    void beat();
  }, cfg.heartbeatMs);

  /** Attend la décision humaine d'une validation ; le temps d'attente ne compte pas dans le délai. */
  const waitApproval = async (approvalId: string): Promise<string> => {
    const t0 = now();
    pending.push({ kind: 'approval', label: '🔔 En attente de la validation du dirigeant' });
    try {
      while (now() - t0 < APPROVAL_WAIT_MS && !abort.signal.aborted) {
        try {
          const { status } = await gw.approval(job.id, approvalId);
          if (status !== 'pending') return status;
        } catch {
          /* réessai au tour suivant */
        }
        await sleep(cfg.approvalPollMs);
      }
      return 'expired';
    } finally {
      waited += now() - t0;
    }
  };

  const canUseTool = async (
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ): Promise<PermissionDecision> => {
    // Outils du QG : droits, validations et audit sont appliqués côté serveur à l'appel.
    if (toolName.startsWith('mcp__hq__')) return { allow: true };
    let d;
    try {
      d = await gw.permission(job.id, { toolName, input, toolUseId });
    } catch {
      return {
        allow: false,
        message: 'Plateforme injoignable : action non autorisée pour le moment.',
      };
    }
    if (d.decision === 'allow') return { allow: true };
    if (d.decision === 'deny') {
      return { allow: false, message: d.message ?? 'Action refusée par la plateforme.' };
    }
    const status = d.approvalId ? await waitApproval(d.approvalId) : 'expired';
    if (status === 'approved') {
      pending.push({ kind: 'approval', label: '✅ Validation accordée' });
      return { allow: true };
    }
    pending.push({ kind: 'approval', label: '✖ Validation refusée' });
    return {
      allow: false,
      message:
        status === 'rejected'
          ? 'Le dirigeant a refusé cette action. Ne la contourne pas : adapte ton plan ou termine sans elle.'
          : 'Validation expirée sans réponse du dirigeant. Ne réessaie pas : termine sans cette action et signale-la dans ton compte rendu.',
    };
  };

  /** Outil du QG : appel via la passerelle (droits, validations et audit côté serveur). */
  const hqTool = (def: ClaimedJob['tools'][number]): ExecTool => ({
    name: def.name,
    description: def.description,
    schema: def.input_schema,
    handler: async (input) => {
      const toolUseId = `ws-${job.id.slice(0, 8)}-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        let r = await gw.tool(job.id, { toolUseId, name: def.name, input });
        if ('pending' in r && 'approvalId' in r.pending) {
          const approvalId = r.pending.approvalId;
          const status = await waitApproval(approvalId);
          if (status !== 'approved') {
            return {
              content: `Action non exécutée : validation ${status === 'rejected' ? 'refusée' : 'expirée'}. Ne pas réessayer.`,
              isError: true,
            };
          }
          r = await gw.tool(job.id, { toolUseId, name: def.name, input, approvalId });
        }
        if ('pending' in r && 'taskIds' in r.pending) {
          const ids = r.pending.taskIds;
          const t0 = now();
          let last = '';
          while (now() - t0 < TASKS_WAIT_MS && !abort.signal.aborted) {
            const s = await gw.tasks(job.id, ids);
            last = s.content;
            if (s.done) {
              waited += now() - t0;
              return { content: s.content, isError: false };
            }
            await sleep(cfg.tasksPollMs);
          }
          waited += now() - t0;
          return {
            content: `Missions pas encore terminées. Rappelle cet outil pour continuer d'attendre.\n\nÉtat actuel :\n${last}`,
            isError: false,
          };
        }
        if ('content' in r) return r;
        return { content: 'Réponse inattendue de la plateforme.', isError: true };
      } catch (err) {
        return {
          content: `Outil indisponible : ${err instanceof Error ? err.message.slice(0, 200) : 'erreur'}`,
          isError: true,
        };
      }
    },
  });

  const submitTool: ExecTool = {
    name: 'submit_result',
    description:
      'Termine la mission : statut, compte rendu complet pour le dirigeant, fichiers à lui remettre. À appeler une fois, à la fin.',
    schema: {
      properties: {
        status: { type: 'string', description: 'completed, blocked ou failed' },
        summary: {
          type: 'string',
          description: 'Compte rendu complet en français (fait, vérifié, limites, suite proposée)',
        },
        deliverables: {
          type: 'string',
          description:
            'Chemins des fichiers à remettre, séparés par des virgules (5 au plus) ; vide si aucun',
        },
      },
      required: ['status', 'summary'],
    },
    handler: async (input) => {
      const status = String(input['status'] ?? '').toLowerCase();
      const summary = String(input['summary'] ?? '').trim();
      if (!['completed', 'blocked', 'failed'].includes(status)) {
        return { content: 'status invalide : completed, blocked ou failed.', isError: true };
      }
      if (summary.length < 10) return { content: 'summary trop court.', isError: true };
      submission = {
        status: status as Submission['status'],
        summary,
        deliverables: String(input['deliverables'] ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
          .slice(0, 5),
      };
      return {
        content: 'Résultat enregistré. Termine maintenant sans autre action.',
        isError: false,
      };
    },
  };

  const onEvent = (e: ExecEvent): void => {
    if (e.type === 'session') sessionId = e.sessionId;
    else if (e.type === 'turn') turns = e.turns;
    else if (e.type === 'text') lastText = e.text;
    else if (e.type === 'api_error') apiError = e.error;
    else if (e.type === 'tool' && e.name !== 'mcp__hq__submit_result') {
      pending.push({ kind: 'tool', label: stepLabel(e.name, e.input) });
    }
  };

  const proxyEnv = cfg.egressProxy
    ? {
        HTTPS_PROXY: cfg.egressProxy,
        HTTP_PROXY: cfg.egressProxy,
        https_proxy: cfg.egressProxy,
        http_proxy: cfg.egressProxy,
        NO_PROXY: `${new URL(cfg.gatewayUrl).hostname},localhost,127.0.0.1`,
        no_proxy: `${new URL(cfg.gatewayUrl).hostname},localhost,127.0.0.1`,
      }
    : {};
  await beat();
  log('travail démarré', { job: job.id, attempt: job.attempt, resume: !!job.resumeSessionId });
  const run = async (resume: string | null, prompt: string) =>
    executor.run({
      prompt,
      systemAppend: job.systemAppend,
      cwd: cfg.workDir,
      extraDirs: [cfg.sharedDir],
      model: job.model,
      effort: job.effort,
      maxTurns: job.limits.maxTurns,
      resumeSessionId: resume,
      signal: abort.signal,
      tools: [submitTool, ...job.tools.map(hqTool)],
      canUseTool,
      onEvent,
      env: {
        ...inheritedEnv(process.env),
        ...proxyEnv,
        // Le modèle est appelé par la passerelle (qui détient la clé et mesure l'usage).
        ANTHROPIC_BASE_URL: cfg.gatewayUrl,
        ANTHROPIC_API_KEY: cfg.token,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'company-os-runner/1.0',
      },
    });

  // Reprise après interruption : même session, consigne de continuer.
  const resumed = job.attempt > 1 && !!job.resumeSessionId;
  let exec = await run(
    job.resumeSessionId,
    resumed
      ? 'Ta session a été interrompue (redémarrage du serveur). Vérifie l’état réel de ton dossier de travail, puis reprends la mission là où tu t’étais arrêté et termine-la.'
      : job.prompt,
  );
  // Session à reprendre introuvable (volume vidé…) : nouvelle session avec la consigne d'origine.
  if (
    !exec.ok &&
    job.resumeSessionId &&
    exec.turns === 0 &&
    exec.subtype !== 'aborted' &&
    !abort.signal.aborted
  ) {
    log('reprise impossible, nouvelle session', { job: job.id });
    sessionId = null;
    exec = await run(null, job.prompt);
  }
  clearInterval(timer);
  sessionId = exec.sessionId ?? sessionId;
  turns = Math.max(turns, exec.turns);

  // Statut final : arrêt demandé par la plateforme > résultat déclaré par l'agent > issue du moteur.
  let status: string;
  let summary: string;
  let errorCode: string | null = null;
  const sub = submission as Submission | null;
  if (stopReason) {
    status = stopReason === 'TASK_CANCELLED' ? 'cancelled' : 'blocked';
    errorCode = stopReason;
    summary =
      sub?.summary ??
      {
        TIMEOUT: `Durée maximale de la mission atteinte (${Math.round(job.limits.maxDurationMs / 60_000)} min). Dernier état : ${lastText || 'aucun texte'}`,
        KILL_SWITCH: 'Mission arrêtée : système en pause.',
        BUDGET_EXCEEDED: `Mission arrêtée : budget épuisé. Dernier état : ${lastText || 'aucun texte'}`,
        RUN_BUDGET_EXCEEDED: `Mission arrêtée : limite de coût de la mission atteinte. Dernier état : ${lastText || 'aucun texte'}`,
        PROVIDER_UNAVAILABLE: 'Mission arrêtée : clé IA absente ou refusée sur le serveur.',
        TASK_CANCELLED: 'Mission arrêtée par le dirigeant.',
      }[stopReason as string] ??
      `Mission arrêtée (${stopReason}).`;
  } else if (sub) {
    status = sub.status;
    summary = sub.summary;
    if (sub.status !== 'completed')
      errorCode = sub.status === 'blocked' ? 'AGENT_BLOCKED' : 'AGENT_FAILED';
  } else if (exec.ok && exec.text.trim()) {
    status = 'completed';
    summary = exec.text;
  } else {
    status = 'failed';
    errorCode =
      exec.subtype === 'error_max_turns'
        ? 'MAX_TURNS'
        : apiError === 'authentication_failed' || apiError === 'billing_error'
          ? 'PROVIDER_UNAVAILABLE'
          : apiError && ['rate_limit', 'overloaded', 'server_error'].includes(apiError)
            ? 'PROVIDER_ERROR'
            : exec.text.trim()
              ? 'NO_RESULT'
              : 'SDK_ERROR';
    summary =
      [exec.errors.join(' ; ').slice(0, 800), lastText || exec.text]
        .filter(Boolean)
        .join('\n\n')
        .trim() || `L’agent s’est arrêté sans résultat (${exec.subtype}).`;
  }

  // Livrables : fichiers du dossier de travail ou du dossier partagé seulement.
  const notes: string[] = [];
  if (sub && status === 'completed') {
    for (const rel of sub.deliverables) {
      try {
        const abs = await realpath(path.resolve(cfg.workDir, rel));
        const roots = await Promise.all([cfg.workDir, cfg.sharedDir].map((r) => realpath(r)));
        if (!roots.some((r) => abs === r || abs.startsWith(`${r}${path.sep}`))) {
          notes.push(`${rel} : hors du dossier de travail, non remis`);
          continue;
        }
        const info = await stat(abs);
        if (!info.isFile()) {
          notes.push(`${rel} : ce n'est pas un fichier`);
          continue;
        }
        if (info.size > MAX_FILE) {
          notes.push(`${rel} : trop lourd (${Math.round(info.size / 1e6)} Mo, 5 Mo maximum)`);
          continue;
        }
        await gw.file(job.id, {
          name: path.basename(abs),
          mime: mimeOf(abs),
          base64: (await readFile(abs)).toString('base64'),
        });
      } catch (err) {
        notes.push(`${rel} : ${err instanceof GatewayError ? err.message : 'introuvable'}`);
      }
    }
  }
  if (notes.length) summary += `\n\nFichiers non remis : ${notes.join(' ; ')}`;

  await beat().catch(() => undefined);
  // Remise du résultat : réessais patients (la passerelle peut redémarrer pendant un déploiement).
  for (let i = 0; ; i++) {
    try {
      await gw.result(job.id, { status, summary, sessionId, turns, errorCode });
      break;
    } catch (err) {
      if (err instanceof GatewayError && err.status >= 400 && err.status < 500) break;
      if (i >= 40) throw err;
      await sleep(Math.min(15_000, 1000 * 2 ** Math.min(i, 4)));
    }
  }
  log('travail terminé', {
    job: job.id,
    status,
    errorCode,
    turns,
    seconds: Math.round((now() - started) / 1000),
  });
}
