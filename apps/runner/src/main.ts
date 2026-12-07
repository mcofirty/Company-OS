import { statfs } from 'node:fs/promises';
import { loadConfig, RUNNER_VERSION } from './config';
import { createGatewayClient } from './gateway';
import { runJob } from './job';
import { createSdkExecutor } from './sdk-executor';

/**
 * Runner d'un environnement de travail : demande son prochain travail à la passerelle, l'exécute
 * avec Claude Code, remet le résultat, recommence. Un seul travail à la fois. À l'arrêt du
 * conteneur (déploiement, redémarrage du serveur), rien n'est déclaré : le travail en cours sera
 * repris avec sa session au prochain démarrage.
 */
const cfg = loadConfig();
const log = (msg: string, extra: Record<string, unknown> = {}): void =>
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      service: 'runner',
      slot: cfg.slot,
      msg,
      ...extra,
    }),
  );
const gw = createGatewayClient(cfg);
const executor = createSdkExecutor((line) => log('claude', { line }));

const info = async (): Promise<Record<string, unknown>> => {
  try {
    const s = await statfs(cfg.workDir);
    return { diskFreeMb: Math.round((s.bavail * s.bsize) / 1e6), node: process.version };
  } catch {
    return { node: process.version };
  }
};

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stopping = true;
    log('arrêt demandé', { signal: sig });
    // Sortie immédiate : le travail en cours reste « en cours » en base et sera repris.
    setTimeout(() => process.exit(0), 300);
  });
}

log('runner démarré', { version: RUNNER_VERSION, sdk: executor.version, gateway: cfg.gatewayUrl });
let failures = 0;
while (!stopping) {
  try {
    const { job } = await gw.claim({
      runnerVersion: RUNNER_VERSION,
      sdkVersion: executor.version,
      info: await info(),
    });
    if (failures > 0) log('passerelle de nouveau joignable', { afterFailures: failures });
    failures = 0;
    if (job) {
      await runJob(job, { cfg, gw, executor, log });
      continue;
    }
  } catch (err) {
    failures++;
    if (failures === 1 || failures % 20 === 0) {
      log('passerelle injoignable', { err: String(err).slice(0, 160), failures });
    }
  }
  await new Promise((r) =>
    setTimeout(
      r,
      failures === 0 ? cfg.pollMs : Math.min(30_000, cfg.pollMs * 2 ** Math.min(failures, 4)),
    ),
  );
}
