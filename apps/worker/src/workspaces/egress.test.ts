import { request as httpRequest, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPricing } from '@company-os/policies';
import { createEgressProxy } from './egress';
import { parseWorkspaceTokens } from './gateway';
import { pricingKey } from './llm-proxy';

/** Sorties réseau des agents Claude Code : liste blanche, ports web, jamais d'adresse privée. */
const TOKEN = 'jeton-ws-1-0123456789abcdef';
const auth = (slot: string, token: string): string =>
  `Basic ${Buffer.from(`${slot}:${token}`).toString('base64')}`;
const ips: Record<string, string[]> = {
  'registry.npmjs.org': ['104.16.0.35'],
  'github.com': ['140.82.121.4'],
  // Hôte autorisé mais résolu vers une adresse interne (rebond DNS) : refusé.
  'interne.exemple.com': ['10.0.0.5'],
  'metadata.exemple.com': ['169.254.169.254'],
};
const logs: Record<string, unknown>[] = [];
const proxy = createEgressProxy({
  tokens: new Map([['ws-1', TOKEN]]),
  extraHosts: ['interne.exemple.com', 'metadata.exemple.com', '.exemple.org'],
  log: (_m, e) => logs.push(e ?? {}),
  resolve: async (h) => ips[h] ?? [],
});
let server: Server;
let port = 0;
beforeAll(async () => {
  server = await proxy.listen(0, '127.0.0.1');
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

/** Première ligne de la réponse du proxy à une demande CONNECT. */
const tunnel = (target: string, authorization?: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`,
      );
    });
    s.once('data', (d) => {
      resolve(d.toString('utf8').split('\r\n')[0]!);
      s.destroy();
    });
    s.once('error', reject);
  });

describe('proxy de sortie des environnements', () => {
  it('liste blanche : hôtes par défaut, ajouts, sous-domaines ; tout le reste est fermé', () => {
    expect(proxy.hostAllowed('registry.npmjs.org')).toBe(true);
    expect(proxy.hostAllowed('github.com')).toBe(true);
    expect(proxy.hostAllowed('api.exemple.org')).toBe(true);
    expect(proxy.hostAllowed('exemple.org')).toBe(true);
    expect(proxy.hostAllowed('evil.com')).toBe(false);
    expect(proxy.hostAllowed('github.com.evil.com')).toBe(false);
    expect(proxy.hostAllowed('notgithub.com')).toBe(false);
  });

  it('port web uniquement, jamais d’adresse privée même pour un hôte autorisé', async () => {
    expect(await proxy.check('registry.npmjs.org', 443)).toEqual({ ok: true, ip: '104.16.0.35' });
    expect(await proxy.check('GitHub.com.', 443)).toMatchObject({ ok: true });
    expect(await proxy.check('github.com', 22)).toEqual({ ok: false, why: 'port non autorisé' });
    expect(await proxy.check('interne.exemple.com', 443)).toEqual({
      ok: false,
      why: 'adresse privée',
    });
    expect(await proxy.check('metadata.exemple.com', 80)).toMatchObject({ ok: false });
    expect(await proxy.check('evil.com', 443)).toEqual({ ok: false, why: 'hôte non autorisé' });
    // Adresse IP littérale : jamais dans la liste blanche.
    expect(await proxy.check('127.0.0.1', 443)).toMatchObject({ ok: false });
    expect(await proxy.check('10.0.0.5', 443)).toMatchObject({ ok: false });
  });

  it('tunnel HTTPS : jeton de l’environnement exigé, hôte hors liste refusé et journalisé', async () => {
    expect(await tunnel('registry.npmjs.org:443')).toContain('407');
    expect(await tunnel('registry.npmjs.org:443', auth('ws-1', 'mauvais'))).toContain('407');
    expect(await tunnel('registry.npmjs.org:443', auth('ws-9', TOKEN))).toContain('407');
    expect(await tunnel('evil.com:443', auth('ws-1', TOKEN))).toContain('403');
    expect(await tunnel('interne.exemple.com:443', auth('ws-1', TOKEN))).toContain('403');
    expect(await tunnel('github.com:22', auth('ws-1', TOKEN))).toContain('403');
    expect(logs).toContainEqual({ slot: 'ws-1', host: 'evil.com', why: 'hôte non autorisé' });
  });

  it('requête HTTP simple : mêmes règles', async () => {
    const status = (authorization?: string): Promise<{ code: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            method: 'GET',
            path: 'http://evil.com/',
            headers: {
              host: 'evil.com',
              ...(authorization ? { 'proxy-authorization': authorization } : {}),
            },
          },
          (res) => {
            let body = '';
            res.on('data', (d: Buffer) => (body += d.toString('utf8')));
            res.on('end', () => resolve({ code: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });
    expect((await status()).code).toBe(407);
    expect(await status(auth('ws-1', TOKEN))).toEqual({
      code: 403,
      body: 'Sortie refusée : hôte non autorisé',
    });
  });
});

describe('jetons et tarification des agents Claude Code', () => {
  it('jetons d’environnement : les emplacements sans jeton sont ignorés', () => {
    const t = parseWorkspaceTokens(
      'ws-1:aaaaaaaaaaaaaaaaaaaaaaaa,ws-2:,ws-3:bbbbbbbbbbbbbbbbbbbbbbbb,,x',
    );
    expect([...t.keys()]).toEqual(['ws-1', 'ws-3']);
    expect(parseWorkspaceTokens('').size).toBe(0);
  });

  it('un modèle inconnu n’est jamais gratuit : famille, sinon tarif le plus élevé', () => {
    const pricing = loadPricing();
    expect(pricingKey(pricing, 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(pricingKey(pricing, 'claude-sonnet-5-5-20261001')).toBe('claude-sonnet-5-5');
    expect(pricingKey(pricing, 'claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
    expect(pricingKey(pricing, 'claude-haiku-9-9')).toBe('claude-haiku-5-5');
    const dearest = Object.entries(pricing.models).sort(
      (a, b) => b[1].outputPerMTok - a[1].outputPerMTok,
    )[0]![0];
    expect(pricingKey(pricing, 'modele-inconnu')).toBe(dearest);
  });
});
