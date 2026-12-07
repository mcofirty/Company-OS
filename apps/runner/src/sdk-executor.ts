import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSdkMcpServer,
  query,
  tool,
  type Options,
  type SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentExecutor, ExecRequest, ExecResult, ExecTool } from './executor';

/**
 * Exécuteur réel : Claude Code via le SDK Claude Agent, dans le dossier de travail de l'agent.
 * - prompt système Claude Code + consignes de la plateforme ;
 * - aucun réglage lu sur disque (`settingSources: []`) : l'agent ne peut pas s'accorder de
 *   permissions en écrivant un fichier de configuration dans son dossier ;
 * - chaque action non purement en lecture passe par `canUseTool` (politique + validation humaine) ;
 * - outils du QG exposés par un serveur MCP en mémoire (« hq »), seul serveur MCP autorisé.
 */
const HEADLESS_DISALLOWED = [
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
  'CronList',
  'RemoteTrigger',
  'ScheduleWakeup',
  'PushNotification',
  'SendUserFile',
  'SendUserMessage',
  'SendFeedback',
  'Artifact',
  'ClaudeDesign',
  'Workflow',
  'Projects',
  'OfferChromeSetup',
  'ShareOnboardingGuide',
  'ShowOnboardingRolePicker',
];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

const shapeOf = (schema: ExecTool['schema']): Record<string, z.ZodType> => {
  const out: Record<string, z.ZodType> = {};
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    let t: z.ZodType =
      spec?.type === 'string'
        ? z.string()
        : spec?.type === 'number' || spec?.type === 'integer'
          ? z.number()
          : spec?.type === 'boolean'
            ? z.boolean()
            : z.unknown();
    if (typeof spec?.description === 'string') t = t.describe(spec.description);
    out[key] = schema.required?.includes(key) ? t : t.optional();
  }
  return out;
};

function sdkVersion(): string {
  try {
    const entry = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    const pkg = JSON.parse(
      readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8'),
    ) as {
      version?: string;
    };
    return pkg.version ?? 'inconnue';
  } catch {
    return 'inconnue';
  }
}

export function createSdkExecutor(log: (msg: string) => void = () => undefined): AgentExecutor {
  return {
    version: sdkVersion(),
    async run(req: ExecRequest): Promise<ExecResult> {
      const abortController = new AbortController();
      const onAbort = (): void => abortController.abort();
      if (req.signal.aborted) onAbort();
      req.signal.addEventListener('abort', onAbort, { once: true });

      const hq = createSdkMcpServer({
        name: 'hq',
        version: '1.0.0',
        alwaysLoad: true,
        tools: req.tools
          .filter((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name))
          .map((t) =>
            tool(t.name, t.description.slice(0, 1024), shapeOf(t.schema), async (args) => {
              const r = await t.handler(args as Record<string, unknown>);
              return { content: [{ type: 'text', text: r.content }], isError: r.isError };
            }),
          ),
      });
      const effort = EFFORTS.find((e) => e === req.effort);
      const options: Options = {
        abortController,
        cwd: req.cwd,
        additionalDirectories: req.extraDirs,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: req.systemAppend },
        settingSources: [],
        permissionMode: 'default',
        canUseTool: async (toolName, input, o) => {
          const d = await req.canUseTool(toolName, input, o.toolUseID);
          return d.allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: d.message };
        },
        disallowedTools: HEADLESS_DISALLOWED,
        mcpServers: { hq },
        strictMcpConfig: true,
        maxTurns: req.maxTurns,
        ...(req.model ? { model: req.model } : {}),
        ...(effort ? { effort } : {}),
        ...(req.resumeSessionId ? { resume: req.resumeSessionId } : {}),
        env: req.env,
        stderr: (data) => log(data.slice(0, 400)),
      };

      const out: ExecResult = {
        ok: false,
        subtype: 'crashed',
        text: '',
        sessionId: req.resumeSessionId,
        turns: 0,
        errors: [],
      };
      try {
        for await (const m of query({ prompt: req.prompt, options }) as AsyncIterable<SDKMessage>) {
          if (m.type === 'system' && m.subtype === 'init') {
            out.sessionId = m.session_id;
            req.onEvent({ type: 'session', sessionId: m.session_id });
          } else if (m.type === 'assistant') {
            if (m.error) req.onEvent({ type: 'api_error', error: m.error });
            if (m.parent_tool_use_id === null) {
              out.turns += 1;
              req.onEvent({ type: 'turn', turns: out.turns });
            }
            for (const block of m.message.content) {
              if (block.type === 'tool_use') {
                req.onEvent({
                  type: 'tool',
                  name: block.name,
                  input: (block.input ?? {}) as Record<string, unknown>,
                });
              } else if (
                block.type === 'text' &&
                m.parent_tool_use_id === null &&
                block.text.trim()
              ) {
                out.text = block.text;
                req.onEvent({ type: 'text', text: block.text });
              }
            }
          } else if (m.type === 'result') {
            out.subtype = m.subtype;
            out.turns = Math.max(out.turns, m.num_turns);
            out.sessionId = m.session_id ?? out.sessionId;
            if (m.subtype === 'success') {
              out.ok = !m.is_error;
              if (m.result.trim()) out.text = m.result;
            } else {
              out.errors = m.errors ?? [];
            }
          }
        }
      } catch (err) {
        if (abortController.signal.aborted) out.subtype = 'aborted';
        else out.errors.push(err instanceof Error ? err.message.slice(0, 500) : String(err));
      } finally {
        req.signal.removeEventListener('abort', onAbort);
      }
      if (abortController.signal.aborted) {
        out.ok = false;
        out.subtype = 'aborted';
      }
      return out;
    },
  };
}
