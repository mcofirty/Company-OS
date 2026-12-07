import type { RunnerConfig } from './config';

/** Définition d'un outil du QG accordé à l'agent (schéma JSON fourni par la passerelle). */
export interface HqToolDef {
  name: string;
  description: string;
  input_schema: {
    properties: Record<string, { type?: string; description?: string }>;
    required: string[];
  };
}
export interface ClaimedJob {
  id: string;
  taskId: string;
  agentName: string;
  prompt: string;
  systemAppend: string;
  model: string | null;
  effort: string | null;
  limits: { maxTurns: number; maxDurationMs: number; maxCostMicros: number };
  resumeSessionId: string | null;
  attempt: number;
  tools: HqToolDef[];
}
export type ToolReply =
  | { content: string; isError: boolean }
  | { pending: { approvalId: string } }
  | { pending: { taskIds: string[] } };
export interface PermissionReply {
  decision: 'allow' | 'deny' | 'ask';
  message?: string;
  approvalId?: string;
}

export class GatewayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Client de la passerelle du worker (seul point de contact du conteneur avec la plateforme). */
export function createGatewayClient(cfg: RunnerConfig, fetchImpl: typeof fetch = fetch) {
  const call = async <T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> => {
    const res = await fetchImpl(`${cfg.gatewayUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${cfg.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* réponse non JSON */
    }
    if (!res.ok) {
      const msg = (json as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
      throw new GatewayError(res.status, msg);
    }
    return json as T;
  };
  return {
    claim: (info: Record<string, unknown>) =>
      call<{ job: ClaimedJob | null }>('POST', '/ws/claim', info),
    heartbeat: (
      id: string,
      body: {
        progress: { kind: string; label: string }[];
        sessionId: string | null;
        turns: number;
      },
    ) => call<{ cancel: boolean; reason: string | null }>('POST', `/ws/jobs/${id}/heartbeat`, body),
    permission: (id: string, body: { toolName: string; input: unknown; toolUseId: string }) =>
      call<PermissionReply>('POST', `/ws/jobs/${id}/permission`, body),
    approval: (id: string, approvalId: string) =>
      call<{ status: string }>('GET', `/ws/jobs/${id}/approval/${approvalId}`),
    tool: (
      id: string,
      body: { toolUseId: string; name: string; input: unknown; approvalId?: string },
    ) => call<ToolReply>('POST', `/ws/jobs/${id}/tool`, body, 120_000),
    tasks: (id: string, taskIds: string[]) =>
      call<{ done: boolean; content: string }>('POST', `/ws/jobs/${id}/tasks`, { taskIds }),
    file: (id: string, body: { name: string; mime: string; base64: string }) =>
      call<{ saved: string }>('POST', `/ws/jobs/${id}/file`, body, 120_000),
    result: (
      id: string,
      body: {
        status: string;
        summary: string;
        sessionId: string | null;
        turns: number;
        errorCode: string | null;
      },
    ) => call<{ recorded: boolean }>('POST', `/ws/jobs/${id}/result`, body),
  };
}
export type GatewayClient = ReturnType<typeof createGatewayClient>;
