import { describe, expect, it } from 'vitest';
import { formatMissionLaunch, formatMissionOutcome, missionRef } from './telegram-format';

const ID = 'a1b2c3d4-0000-4000-8000-000000000000';

describe('messages Telegram de mission', () => {
  it('lancement : titre, agent, consigne, estimation, limite, référence', () => {
    const t = formatMissionLaunch({
      taskId: ID,
      title: 'Tri des emails',
      agentName: 'Padawan',
      brief: 'Lister les non lus\net résumer les importants.',
      followUp: false,
      estimateMicros: 54_000,
      capMicros: 1_134_000,
    });
    expect(t.split('\n')[0]).toBe('🚀 MISSION LANCÉE');
    expect(t).toContain('📌 Tri des emails');
    expect(t).toContain('👤 Agent : Padawan');
    expect(t).toContain('🎯 Consigne : Lister les non lus et résumer les importants.');
    expect(t).toContain('💶 Estimation : ≈ 0,05 € · 🛑 Limite : 1,05 €');
    expect(t).toContain(`🔖 Réf. ${missionRef(ID)}`);
    expect(missionRef(ID)).toBe('#A1B2C3');
    // Consigne longue : coupée en fin de mot dans le message de lancement.
    const long = formatMissionLaunch({
      taskId: ID,
      title: 'X',
      agentName: 'A',
      brief: 'mot '.repeat(120),
      followUp: false,
      estimateMicros: null,
      capMicros: null,
    });
    expect(long).toMatch(/Consigne : (mot )+mot…/);
  });

  it('réussite : durée, coût, compte rendu complet', () => {
    const t = formatMissionOutcome({
      taskId: ID,
      title: 'Tri des emails',
      agentName: 'Padawan',
      status: 'succeeded',
      result: '3 emails importants : …',
      failureCode: null,
      durationMs: 134_000,
      costMicros: 43_200,
      capMicros: 1_134_000,
    });
    expect(t.split('\n')[0]).toBe('✅ MISSION RÉUSSIE');
    expect(t).toContain('👤 Padawan · ⏱ 2 min 14 s · 💶 0,04 € (limite 1,05 €)');
    expect(t).toContain('📋 Compte rendu\n3 emails importants : …');
    expect(t).toContain('Réponds ici pour demander une suite');
  });

  it('échec : cause lisible et marche à suivre ; annulation', () => {
    const t = formatMissionOutcome({
      taskId: ID,
      title: 'Veille',
      agentName: 'Padawan',
      status: 'failed',
      result: null,
      failureCode: 'BUDGET_EXCEEDED',
      durationMs: 5_000,
      costMicros: null,
      capMicros: null,
    });
    expect(t.split('\n')[0]).toBe('❌ MISSION ÉCHOUÉE');
    expect(t).toContain('❓ Cause : limite de coût ou budget atteint');
    expect(t).toContain('🛠 À faire : augmente la limite');
    const b = formatMissionOutcome({
      taskId: ID,
      title: 'Veille',
      agentName: 'Padawan',
      status: 'blocked',
      result: 'Outil web refusé',
      failureCode: 'ZZZ',
      durationMs: null,
      costMicros: null,
      capMicros: null,
    });
    expect(b.split('\n')[0]).toBe('⛔ MISSION BLOQUÉE');
    expect(b).toContain('📋 Dernier état\nOutil web refusé');
    expect(b).toContain('❓ Cause : code ZZZ');
    const c = formatMissionOutcome({
      taskId: ID,
      title: 'Veille',
      agentName: 'Padawan',
      status: 'cancelled',
      result: null,
      failureCode: 'TASK_CANCELLED',
      durationMs: null,
      costMicros: null,
      capMicros: null,
    });
    expect(c.split('\n')[0]).toBe('✖ MISSION ANNULÉE');
  });
});
