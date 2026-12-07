import { MODEL_TIERS, routeModel, TIER_LABEL, tierOfModel } from '@company-os/contracts';
import { missionRoutingInputs, recentRunCosts, type Db } from '@company-os/db';
import { costMicros, type Pricing } from '@company-os/policies';

/** Conversion affichée (approximative) : les coûts du système sont en dollars. */
export const USD_PER_EUR = 1.08;
/** Marge ajoutée à l'estimation pour fixer le plafond de la mission : 1 €. */
export const CAP_MARGIN_MICROS = Math.round(1 * USD_PER_EUR * 1_000_000);

export interface MissionEstimate {
  model: string;
  tierLabel: string;
  tokens: number;
  costMicros: number;
  /** Plafond fixé pour la mission : estimation + 1 €. */
  capMicros: number;
  basis: string;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

/**
 * Estimation du coût d'une mission avant son lancement : même niveau de modèle que le routage
 * au démarrage ; médiane des 10 dernières exécutions réussies de l'agent avec ce modèle (3 au
 * moins), sinon estimation prudente (étapes probables × jetons par étape).
 */
export async function estimateMission(
  db: Db,
  pricing: Pricing,
  m: { orgId: string; agentId: string; title: string; instructions: string },
): Promise<MissionEstimate> {
  const r = await missionRoutingInputs(db, m.orgId, m.agentId);
  const model =
    r.auto || !r.fixedModel
      ? routeModel({
          title: m.title,
          instructions: m.instructions,
          role: r.role,
          toolCount: r.toolCount,
          budgetLeft: r.budgetLeft,
        }).model
      : r.fixedModel;
  const tier = tierOfModel(model);
  const history = await recentRunCosts(db, m.orgId, m.agentId, model);
  let tokens: number;
  let cost: number;
  let basis: string;
  if (history.length >= 3) {
    tokens = median(history.map((h) => h.tokens));
    cost = median(history.map((h) => h.costMicros));
    basis = `d’après ses ${history.length} dernières missions`;
  } else if (r.workspace) {
    // Agent Claude Code : quelques dizaines d'étapes, contexte relu en cache à chaque étape.
    const usage = {
      inputTokens: 20_000,
      outputTokens: 12_000,
      cacheReadTokens: 25 * 28_000,
      cacheWriteTokens: 60_000,
    };
    tokens =
      usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    cost = costMicros(pricing, model, usage) ?? 600_000;
    basis = 'estimation pour un agent Claude Code (pas encore assez d’historique)';
  } else {
    // Étapes probables : plus pour un manager (délégation) et avec la recherche web.
    const steps =
      ({ economy: 4, balanced: 6, quality: 8 } as const)[tier] +
      (r.role === 'manager' ? 2 : 0) +
      (r.webSearch ? 2 : 0);
    // L'historique de la conversation grandit à chaque étape (consignes + résultats d'outils).
    const input = Math.round(steps * (6000 + 800 * steps));
    const output = steps * 900;
    tokens = input + output;
    cost =
      (costMicros(pricing, model, {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }) ?? 0) + (r.webSearch ? 30_000 : 0); // ~3 recherches web à 0,01 $
    basis = 'estimation (pas encore assez d’historique)';
  }
  return {
    model,
    tierLabel: TIER_LABEL[tier] ?? MODEL_TIERS[tier].label,
    tokens,
    costMicros: cost,
    // Agent Claude Code : durée de travail très variable, le plafond laisse le double de marge.
    capMicros: r.workspace
      ? Math.max(cost * 2, cost + CAP_MARGIN_MICROS)
      : cost + CAP_MARGIN_MICROS,
    basis,
  };
}

/** « 0,32 € » (conversion approximative depuis les micro-dollars). */
export const eur = (micros: number): string =>
  `${(micros / 1_000_000 / USD_PER_EUR).toLocaleString('fr-FR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} €`;
