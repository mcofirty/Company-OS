/**
 * Exécuteur d'agent : le moteur qui réalise la mission dans le dossier de travail. En production,
 * le SDK Claude Agent (Claude Code) ; dans les tests, un exécuteur scripté. Le runner ne dépend
 * que de cette interface.
 */
export interface ExecTool {
  name: string;
  description: string;
  schema: {
    properties: Record<string, { type?: string; description?: string }>;
    required: string[];
  };
  handler(input: Record<string, unknown>): Promise<{ content: string; isError: boolean }>;
}

export type ExecEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'tool'; name: string; input: Record<string, unknown> }
  | { type: 'turn'; turns: number }
  | { type: 'text'; text: string }
  | { type: 'api_error'; error: string };

export type PermissionDecision = { allow: true } | { allow: false; message: string };

export interface ExecRequest {
  prompt: string;
  systemAppend: string;
  cwd: string;
  extraDirs: string[];
  model: string | null;
  effort: string | null;
  maxTurns: number;
  resumeSessionId: string | null;
  signal: AbortSignal;
  tools: ExecTool[];
  canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    toolUseId: string,
  ): Promise<PermissionDecision>;
  onEvent(e: ExecEvent): void;
  env: Record<string, string | undefined>;
}

export interface ExecResult {
  ok: boolean;
  /** success | error_max_turns | error_during_execution | error_max_budget_usd | aborted | crashed */
  subtype: string;
  text: string;
  sessionId: string | null;
  turns: number;
  errors: string[];
}

export interface AgentExecutor {
  readonly version: string;
  run(req: ExecRequest): Promise<ExecResult>;
}
