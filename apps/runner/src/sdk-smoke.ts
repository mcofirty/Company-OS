import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMockAnthropic } from './mock-anthropic';
import { createSdkExecutor } from './sdk-executor';

/**
 * Vérification du vrai SDK Claude Agent sans clé ni dépense : une fausse API Messages locale
 * dicte les réponses du « modèle » (commande shell, outil du QG, texte final). On contrôle que
 * Claude Code passe bien par l'adresse de la passerelle, demande la permission pour la commande,
 * appelle l'outil du QG en mémoire et rend son résultat.   pnpm --filter @company-os/runner smoke
 */
const mock = await startMockAnthropic();
const base = mock.url;
const seen = mock.calls;
const cwd = await mkdtemp(path.join(tmpdir(), 'sdk-smoke-'));
const home = await mkdtemp(path.join(tmpdir(), 'sdk-smoke-home-'));

const permissionAsked: string[] = [];
let submitted: Record<string, unknown> | null = null;
const events: string[] = [];
const executor = createSdkExecutor((l) => {
  if (process.env['SMOKE_DEBUG']) console.error('[claude]', l);
});
const result = await executor.run({
  prompt: 'Écris un fichier de preuve puis termine.',
  systemAppend: 'CONSIGNE-PLATEFORME-TEST',
  cwd,
  extraDirs: [],
  model: 'claude-opus-5-5',
  effort: null,
  maxTurns: 8,
  resumeSessionId: null,
  signal: new AbortController().signal,
  tools: [
    {
      name: 'submit_result',
      description: 'Termine la mission.',
      schema: {
        properties: { status: { type: 'string' }, summary: { type: 'string' } },
        required: ['status', 'summary'],
      },
      handler: async (input) => {
        submitted = input;
        return { content: 'Résultat enregistré.', isError: false };
      },
    },
  ],
  canUseTool: async (toolName, input) => {
    permissionAsked.push(`${toolName}:${String(input['command'] ?? '')}`);
    return { allow: true };
  },
  onEvent: (e) => events.push(e.type === 'tool' ? `tool:${e.name}` : e.type),
  env: {
    PATH: process.env['PATH'],
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_API_KEY: 'jeton-environnement-test',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  },
});
mock.close();

const proof = await readFile(path.join(cwd, 'preuve.txt'), 'utf8').catch(() => null);
const main = seen.filter((s) => s.tools.includes('mcp__hq__submit_result'));
const checks: [string, boolean][] = [
  ['résultat « success »', result.ok && result.subtype === 'success'],
  ['session créée', !!result.sessionId],
  [
    'appels envoyés à la passerelle avec le jeton du conteneur',
    main.length >= 3 && main.every((s) => s.key === 'jeton-environnement-test'),
  ],
  ['modèle demandé transmis', main.every((s) => s.model === 'claude-opus-5-5')],
  [
    'consignes de la plateforme dans le prompt système',
    main.every((s) => s.system.includes('CONSIGNE-PLATEFORME-TEST')),
  ],
  [
    'permission demandée pour la commande shell',
    permissionAsked.some((p) => p.startsWith('Bash:echo bonjour')),
  ],
  ['commande réellement exécutée dans le dossier de travail', proof?.trim() === 'bonjour'],
  [
    'outil du QG appelé (serveur MCP en mémoire)',
    (submitted as Record<string, unknown> | null)?.['status'] === 'completed',
  ],
  ['événements d’étape reçus', events.includes('tool:Bash') && events.includes('session')],
  ['outils interactifs retirés', !main[0]?.tools.includes('AskUserQuestion')],
];
for (const [label, ok] of checks) console.log(`${ok ? '✔' : '✖'} ${label}`);
console.log(
  JSON.stringify({
    sdk: executor.version,
    subtype: result.subtype,
    turns: result.turns,
    text: result.text,
    errors: result.errors,
    calls: seen.length,
    mainCalls: mock.mainCalls(),
    tools: main[0]?.tools.slice(0, 40),
    permissionAsked,
  }),
);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
