import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, type Socket } from 'node:net';
import { isPrivateAddress } from '@company-os/tools';

/**
 * Sortie réseau des environnements de travail. Les conteneurs d'agents sont sur un réseau interne
 * SANS accès à Internet : leur seule issue est ce proxy, qui n'ouvre que les hôtes autorisés
 * (dépôts de code et de paquets par défaut), sur les ports 80/443, jamais vers une adresse privée
 * (services internes, métadonnées cloud). Le filtrage porte sur le nom d'hôte (HTTPS non déchiffré).
 */
export const DEFAULT_ALLOWED_HOSTS = [
  // Paquets
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
  // Code
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'gitlab.com',
  // Documentation technique courante
  'docs.python.org',
  'nodejs.org',
  'developer.mozilla.org',
  'docs.anthropic.com',
  'platform.claude.com',
  'code.claude.com',
];

export interface EgressOptions {
  /** Hôtes en plus de la liste par défaut (« exemple.com » ou « .exemple.com » pour les sous-domaines). */
  extraHosts?: string[];
  /** true : tout hôte public est permis (les adresses privées restent bloquées). */
  open?: boolean;
  /** slot -> jeton (authentification Proxy-Authorization: Basic slot:jeton). */
  tokens: Map<string, string>;
  log: (msg: string, extra?: Record<string, unknown>) => void;
  /** Résolution DNS (tests). */
  resolve?: (host: string) => Promise<string[]>;
}

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export function createEgressProxy(opts: EgressOptions) {
  const list = [...DEFAULT_ALLOWED_HOSTS, ...(opts.extraHosts ?? [])]
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const resolve =
    opts.resolve ??
    (async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address));
  const denied = new Map<string, number>();

  const hostAllowed = (host: string): boolean =>
    opts.open === true ||
    list.some((h) => (h.startsWith('.') ? host.endsWith(h) || host === h.slice(1) : host === h));

  const authed = (header: string | undefined): string | null => {
    if (!header || !/^basic /i.test(header)) return null;
    const [slot, ...rest] = Buffer.from(header.slice(6).trim(), 'base64')
      .toString('utf8')
      .split(':');
    const expected = slot ? opts.tokens.get(slot) : undefined;
    if (!expected) return null;
    return timingSafeEqual(sha(rest.join(':')), sha(expected)) ? slot! : null;
  };

  /** Hôte autorisé, port web, et adresse publique : renvoie l'IP à joindre (sinon la raison). */
  const check = async (
    host: string,
    port: number,
  ): Promise<{ ok: true; ip: string } | { ok: false; why: string }> => {
    const h = host.toLowerCase().replace(/\.$/, '');
    if (port !== 443 && port !== 80) return { ok: false, why: 'port non autorisé' };
    if (!hostAllowed(h)) return { ok: false, why: 'hôte non autorisé' };
    let ips: string[];
    try {
      ips = /^[\d.]+$|:/.test(h) ? [h] : await resolve(h);
    } catch {
      return { ok: false, why: 'hôte introuvable' };
    }
    if (ips.length === 0) return { ok: false, why: 'hôte introuvable' };
    if (ips.some((ip) => isPrivateAddress(ip))) return { ok: false, why: 'adresse privée' };
    return { ok: true, ip: ips[0]! };
  };

  const noteDenied = (slot: string, host: string, why: string): void => {
    // Une ligne par hôte et par heure : assez pour compléter la liste, sans bruit.
    const key = `${slot}:${host}`;
    const last = denied.get(key) ?? 0;
    if (Date.now() - last < 3600_000) return;
    denied.set(key, Date.now());
    opts.log('sortie réseau refusée', { slot, host, why });
  };

  const onConnect = (req: IncomingMessage, client: Socket, head: Buffer): void => {
    const refuse = (code: number, text: string): void => {
      client.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
    };
    const slot = authed(req.headers['proxy-authorization']);
    if (!slot) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="egress"\r\nConnection: close\r\n\r\n',
      );
      return;
    }
    const m = /^([^:]+|\[[^\]]+\]):(\d+)$/.exec(req.url ?? '');
    if (!m) return refuse(400, 'Bad Request');
    const host = m[1]!.replace(/^\[|\]$/g, '');
    const port = Number(m[2]);
    void check(host, port).then((r) => {
      if (!r.ok) {
        noteDenied(slot, host, r.why);
        return refuse(403, 'Forbidden');
      }
      const upstream = connect(port, r.ip, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.setTimeout(120_000, () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const deny = (code: number, text: string): void => {
      res.writeHead(code, { 'content-type': 'text/plain', connection: 'close' });
      res.end(text);
    };
    const slot = authed(req.headers['proxy-authorization']);
    if (!slot) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="egress"' });
      res.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      return deny(400, 'URL absolue attendue');
    }
    if (url.protocol !== 'http:') return deny(400, 'Protocole non pris en charge');
    const port = url.port ? Number(url.port) : 80;
    void check(url.hostname, port).then((r) => {
      if (!r.ok) {
        noteDenied(slot, url.hostname, r.why);
        return deny(403, `Sortie refusée : ${r.why}`);
      }
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: url.host,
      };
      delete headers['proxy-authorization'];
      delete headers['proxy-connection'];
      const up = httpRequest(
        { host: r.ip, port, method: req.method, path: `${url.pathname}${url.search}`, headers },
        (ur) => {
          res.writeHead(ur.statusCode ?? 502, ur.headers);
          ur.pipe(res);
        },
      );
      up.setTimeout(120_000, () => up.destroy());
      up.on('error', () => deny(502, 'Hôte injoignable'));
      req.pipe(up);
    });
  };

  return {
    hostAllowed,
    check,
    listen: (port: number, host = '0.0.0.0'): Promise<Server> =>
      new Promise((resolveListen, reject) => {
        const server = createServer(onRequest);
        server.on('connect', onConnect);
        server.once('error', reject);
        server.listen(port, host, () => resolveListen(server));
      }),
  };
}
