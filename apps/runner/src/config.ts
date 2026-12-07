/**
 * Configuration du runner (variables d'environnement du conteneur). Le conteneur ne reçoit ni
 * clé API ni accès à la base : seulement le jeton de SON environnement et l'adresse de la
 * passerelle interne.
 */
export interface RunnerConfig {
  gatewayUrl: string;
  slot: string;
  token: string;
  workDir: string;
  sharedDir: string;
  /** Proxy de sortie (réseau filtré) transmis aux commandes de l'agent. */
  egressProxy: string | null;
  pollMs: number;
  heartbeatMs: number;
  /** Intervalles d'interrogation pendant une attente (validation humaine, missions déléguées). */
  approvalPollMs: number;
  tasksPollMs: number;
}

export const RUNNER_VERSION = '1.0.0';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const need = (k: string): string => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`Variable ${k} requise`);
    return v;
  };
  return {
    gatewayUrl: need('GATEWAY_URL').replace(/\/+$/, ''),
    slot: need('WORKSPACE_SLOT'),
    token: need('WORKSPACE_TOKEN'),
    workDir: env['WORK_DIR']?.trim() || '/data/work',
    sharedDir: env['SHARED_DIR']?.trim() || '/shared',
    egressProxy: env['EGRESS_PROXY']?.trim() || null,
    pollMs: Number(env['RUNNER_POLL_MS']) || 3000,
    heartbeatMs: Number(env['RUNNER_HEARTBEAT_MS']) || 5000,
    approvalPollMs: 3000,
    tasksPollMs: 10_000,
  };
}
