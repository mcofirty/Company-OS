import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MockProvider } from '@company-os/agents';
import { createAgentByAdmin, DEV_ADMIN, initLiveOrg, saveTelegram } from '@company-os/db';
import { loadPricing, sealSecret } from '@company-os/policies';
import { createTelegramBridge, type MediaService, type Transcriber } from '@company-os/tools';
import { resetAndSeed, testDb } from '../../../tests/setup/helpers';
import { createClaudeChat } from './claude-chat';
import { createTelegramChat } from './telegram-chat';

/**
 * Lecture de tous les contenus reçus sur Telegram (ADR-088) : albums, documents, audio, vidéo,
 * stickers, lieux, contacts, messages transférés, réponse à un fichier. Le faux Telegram respecte
 * l'accusé de lecture (offset) : un message non acquitté est représenté au cycle suivant.
 */
const KEY = Buffer.alloc(32, 5);
const TOKEN = `123456789:${'D'.repeat(35)}`;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from('ftypisom'),
  Buffer.alloc(64, 2),
]);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../../../packages/tools/src/files/__fixtures__/${name}`, import.meta.url));

let queue: Record<string, unknown>[] = [];
/** Fichiers servis par le faux Telegram : identifiant → chemin et contenu. */
let files: Record<string, { path: string; bytes: Buffer }> = {};
const sent: { method: string; body: Record<string, unknown> }[] = [];
let nextUpdate = 1;
let msgId = 100;
const fakeTelegram = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.includes('/file/bot')) {
    const path = u.split(`/file/bot${TOKEN}/`)[1];
    const f = Object.values(files).find((x) => x.path === path);
    return f ? new Response(new Uint8Array(f.bytes)) : new Response('absent', { status: 404 });
  }
  const method = /\/(\w+)$/.exec(u)?.[1] ?? '';
  const body =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  if (method === 'getUpdates') {
    const from = Number(body['offset'] ?? 0);
    queue = queue.filter((x) => Number(x['update_id']) >= from);
    return Response.json({ ok: true, result: queue });
  }
  if (method === 'getFile') {
    const f = files[String(body['file_id'])];
    return f
      ? Response.json({ ok: true, result: { file_path: f.path } })
      : Response.json({ ok: false, description: 'Bad Request: file is too big' }, { status: 400 });
  }
  sent.push({ method, body });
  return Response.json({ ok: true, result: { message_id: msgId++ } });
}) as typeof fetch;
const receive = (message: Record<string, unknown>): void => {
  queue.push({ update_id: nextUpdate++, message: { chat: { id: 42 }, ...message } });
};
const texts = (): string[] =>
  sent.filter((s) => s.method === 'sendMessage').map((s) => String(s.body['text']));

const db = testDb();
let orgId = '';
let agentId = '';

beforeEach(async () => {
  await resetAndSeed(db);
  ({ orgId } = await initLiveOrg(db, {
    name: 'Ma Société',
    adminUserIds: [DEV_ADMIN.id],
    monthlyBudgetUsd: 5,
  }));
  ({ agentId } = await createAgentByAdmin(db, {
    orgId,
    actor: { kind: 'user', id: DEV_ADMIN.id },
    req: {
      name: 'Padawan',
      title: 'Assistant personnel',
      departmentId: `${orgId.slice(0, 8)}-direction`,
      role: 'specialist',
      grants: { company: ['status'] },
      goal: 'Aider le dirigeant',
      instructions: 'Répondre clairement.',
      monthlyBudgetUsd: 2,
      avatarId: 'avatar-01',
      modelTier: 'auto',
      skills: [],
      routines: [],
    },
  }));
  await saveTelegram(db, {
    orgId,
    actorId: DEV_ADMIN.id,
    tokenSealed: sealSecret(TOKEN, KEY),
    botName: '@test_bot',
    agentId,
    enabled: true,
  });
  await db.telegramLink.update({ where: { orgId }, data: { chatId: '42' } });
  queue = [];
  files = {};
  sent.length = 0;
});
afterAll(() => db.$disconnect());

const bridgeWith = (
  provider: MockProvider,
  extras: { transcribe?: Transcriber; media?: MediaService } = {},
) =>
  createTelegramBridge(db, {
    secretKey: KEY,
    log: (m, e) => {
      if (process.env['DEBUG_MSG']) console.log('LOG', m, JSON.stringify(e));
    },
    fetchImpl: fakeTelegram,
    chat: createTelegramChat({ db, provider, pricing: loadPricing() }),
    claude: createClaudeChat({ db, provider, pricing: loadPricing() }),
    ...extras,
  });
const reply = (text: string) => () => ({ content: [{ type: 'text' as const, text }] });
/** Dernier message transmis au modèle lors de l'appel n° `i`, à plat. */
const asked = (provider: MockProvider, i = 0): string =>
  JSON.stringify(provider.requests[i]?.messages.at(-1)?.content ?? null);
const count = (s: string, needle: string): number => s.split(needle).length - 1;
const history = async (): Promise<string[]> =>
  (
    await db.telegramMessage.findMany({ where: { orgId, role: 'user' }, orderBy: { id: 'asc' } })
  ).map((m) => m.text);

describe('messagerie — albums', () => {
  it('plusieurs photos envoyées ensemble : une seule lecture, une seule réponse', async () => {
    const provider = new MockProvider([reply('La seconde est plus nette.'), reply('Vu.')]);
    const bridge = bridgeWith(provider);
    files = {
      p1: { path: 'photos/1.jpg', bytes: JPEG },
      p2: { path: 'photos/2.jpg', bytes: JPEG },
    };
    receive({ media_group_id: 'g1', caption: 'Laquelle garder ?', photo: [{ file_id: 'p1' }] });
    await bridge.tick();
    // L'album arrive en plusieurs messages : rien n'est lu tant que la suite peut encore arriver.
    expect(provider.requests).toHaveLength(0);
    receive({ media_group_id: 'g1', photo: [{ file_id: 'p2' }] });
    await bridge.tick();
    expect(provider.requests).toHaveLength(1);
    expect(count(asked(provider), '"type":"image"')).toBe(2);
    expect(asked(provider)).toContain('[📎 photo · photo] Laquelle garder ?');
    expect(texts()).toEqual(['La seconde est plus nette.']);

    // Un album complet reçu d'un coup est lu au cycle suivant, puis jamais relu.
    receive({ media_group_id: 'g2', photo: [{ file_id: 'p1' }] });
    receive({ media_group_id: 'g2', photo: [{ file_id: 'p2' }] });
    await bridge.tick();
    await bridge.tick();
    await bridge.tick();
    expect(provider.requests).toHaveLength(2);
    expect(count(asked(provider, 1), '"type":"image"')).toBe(2);
  });
});

describe('messagerie — documents', () => {
  it('Word et Excel : le texte extrait est lu par le modèle et reste dans la conversation', async () => {
    const provider = new MockProvider([reply('Contrat de 12 500 € HT.'), reply('Janvier.')]);
    const bridge = bridgeWith(provider);
    files = {
      d1: { path: 'documents/file_1.docx', bytes: fixture('contrat.docx') },
      d2: { path: 'documents/file_2.xlsx', bytes: fixture('ventes.xlsx') },
    };
    receive({ document: { file_id: 'd1', file_name: 'contrat.docx' } });
    await bridge.tick();
    expect(texts().at(-1)).toBe('Contrat de 12 500 € HT.');
    expect(asked(provider)).toContain('[📎 document Word « contrat.docx »]');
    expect(asked(provider)).toContain('Que contient ce fichier ?');
    expect(asked(provider)).toContain('Audit | 2 | 3 000 €');
    expect((await history())[0]).toContain('Audit | 2 | 3 000 €');

    // Type annoncé trompeur : le contenu réel décide.
    receive({
      caption: 'Quel est le meilleur mois ?',
      document: { file_id: 'd2', file_name: 'ventes.xlsx', mime_type: 'application/pdf' },
    });
    await bridge.tick();
    expect(asked(provider, 1)).toContain('tableur Excel « ventes.xlsx »');
    expect(asked(provider, 1)).toContain('Janvier | 12500.5 | 32 %');
    expect(asked(provider, 1)).toContain('Quel est le meilleur mois ?');
    expect(asked(provider, 1)).not.toContain('"type":"document"');
  });

  it('long document : lu en entier une fois, seul le début est conservé', async () => {
    const provider = new MockProvider([reply('Lu.')]);
    const bridge = bridgeWith(provider);
    const long = `${'Clause ordinaire du contrat. '.repeat(900)}\nCLAUSE FINALE : pénalité de 5 %.`;
    files = { t1: { path: 'documents/notes.txt', bytes: Buffer.from(long, 'utf8') } };
    receive({ document: { file_id: 't1', file_name: 'notes.txt', mime_type: 'text/plain' } });
    await bridge.tick();
    expect(asked(provider)).toContain('CLAUSE FINALE : pénalité de 5 %.');
    const kept = (await history())[0]!;
    expect(kept).not.toContain('CLAUSE FINALE');
    expect(kept).toContain('suite non conservée');
    expect(kept.length).toBeLessThan(16_000);
  });

  it('fichier illisible, trop lourd ou type non géré : réponse claire sans appel au modèle', async () => {
    const provider = new MockProvider([]);
    const bridge = bridgeWith(provider);
    files = { b1: { path: 'documents/x.bin', bytes: Buffer.from([0, 1, 2, 3, 250, 251, 0, 9]) } };
    receive({ document: { file_id: 'b1', file_name: 'programme.bin' } });
    await bridge.tick();
    expect(texts().at(-1)).toMatch(/^📎 .*« programme\.bin »/);

    receive({ document: { file_id: 'big', file_name: 'film.mkv', file_size: 31_000_000 } });
    await bridge.tick();
    expect(texts().at(-1)).toContain('dépasse 20 Mo');

    // Taille non annoncée : Telegram refuse le téléchargement, même message.
    receive({ document: { file_id: 'absent', file_name: 'archive.zip' } });
    await bridge.tick();
    expect(texts().at(-1)).toContain('dépasse 20 Mo');

    receive({ story: { id: 1 } });
    await bridge.tick();
    expect(texts().at(-1)).toContain('Je ne peux pas lire ce type de message');
    expect(provider.requests).toHaveLength(0);
  });

  it('répondre à un fichier déjà envoyé le fait relire avec la nouvelle question', async () => {
    const provider = new MockProvider([reply('Le total est en B4.')]);
    const bridge = bridgeWith(provider);
    files = { d2: { path: 'documents/file_2.xlsx', bytes: fixture('ventes.xlsx') } };
    receive({
      text: 'Et le total ?',
      reply_to_message: {
        chat: { id: 42 },
        document: { file_id: 'd2', file_name: 'ventes.xlsx' },
      },
    });
    await bridge.tick();
    expect(asked(provider)).toContain('[📎 tableur Excel « ventes.xlsx »] Et le total ?');
    expect(asked(provider)).toContain('Total | =SUM(B2:B3)');
    expect(texts().at(-1)).toBe('Le total est en B4.');
  });
});

describe('messagerie — audio et vidéo', () => {
  it('fichier audio : transcrit puis résumé ; sans transcription, le dirigeant est prévenu', async () => {
    const provider = new MockProvider([reply('Réunion : budget validé.')]);
    files = { a1: { path: 'music/file_3.mp3', bytes: MP3 } };
    const audio = {
      audio: { file_id: 'a1', file_name: 'reunion.mp3', mime_type: 'audio/mpeg', duration: 125 },
    };
    let bridge = bridgeWith(provider);
    receive(audio);
    await bridge.tick();
    expect(texts().at(-1)).toContain('lecture audio n’est pas encore active');
    expect(provider.requests).toHaveLength(0);

    const heard: { kind?: string; mime: string }[] = [];
    bridge = bridgeWith(provider, {
      transcribe: async (a) => {
        heard.push({ mime: a.mime, ...(a.kind ? { kind: a.kind } : {}) });
        return 'Le budget est validé, on lance en mars.';
      },
    });
    receive(audio);
    await bridge.tick();
    expect(heard).toEqual([{ kind: 'file', mime: 'audio/mpeg' }]);
    expect(texts()).toContain('🎧 J’écoute l’enregistrement, un instant…');
    expect(asked(provider)).toContain('[📎 audio « reunion.mp3 » (2:05)]');
    expect(asked(provider)).toContain('Transcription :\\nLe budget est validé, on lance en mars.');
    expect(asked(provider)).toContain('Résume l’essentiel');
    expect(texts().at(-1)).toBe('Réunion : budget validé.');
  });

  it('vidéo : images extraites et paroles transcrites ; à défaut, l’image d’aperçu', async () => {
    const provider = new MockProvider([reply('Démonstration du produit.'), reply('Un aperçu.')]);
    files = {
      v1: { path: 'videos/file_4.mp4', bytes: MP4 },
      th: { path: 'thumbnails/file_5.jpg', bytes: JPEG },
    };
    const video = {
      video: { file_id: 'v1', mime_type: 'video/mp4', duration: 42, thumbnail: { file_id: 'th' } },
    };
    const seen: string[] = [];
    let bridge = bridgeWith(provider, {
      transcribe: async () => 'Voici notre nouveau produit.',
      media: {
        frames: async (v) => {
          seen.push(v.mime);
          return { frames: [JPEG, JPEG, JPEG] };
        },
      },
    });
    receive(video);
    await bridge.tick();
    expect(seen).toEqual(['video/mp4']);
    expect(texts()).toContain('🎬 Je regarde la vidéo, un instant…');
    expect(count(asked(provider), '"type":"image"')).toBe(3);
    expect(asked(provider)).toContain('[📎 vidéo (0:42)]');
    expect(asked(provider)).toContain('3 images extraites de la vidéo');
    expect(asked(provider)).toContain(
      'Ce qui est dit dans la vidéo :\\nVoici notre nouveau produit.',
    );
    expect(texts().at(-1)).toBe('Démonstration du produit.');

    // Sans module média ni transcription : seule l'image d'aperçu fournie par Telegram est lue.
    bridge = bridgeWith(provider);
    receive({ ...video, caption: 'C’est quoi ?' });
    await bridge.tick();
    expect(count(asked(provider, 1), '"type":"image"')).toBe(1);
    expect(asked(provider, 1)).toContain('Seule l’image d’aperçu');
    expect(asked(provider, 1)).toContain('C’est quoi ?');

    // Ni aperçu ni module : rien à lire, dit clairement.
    receive({ video_note: { file_id: 'v1', duration: 5 } });
    await bridge.tick();
    expect(texts().at(-1)).toContain('Je ne peux pas encore lire cette vidéo');
    expect(provider.requests).toHaveLength(2);
  });

  it('vocal transféré : un enregistrement à analyser, pas une demande dictée', async () => {
    const provider = new MockProvider([reply('Il demande un devis.')]);
    files = { vo: { path: 'voice/file_6.oga', bytes: Buffer.from('OggS-voix') } };
    const bridge = bridgeWith(provider, { transcribe: async () => 'Envoyez-moi un devis.' });
    receive({
      voice: { file_id: 'vo', mime_type: 'audio/ogg', duration: 4 },
      forward_origin: { type: 'user', sender_user: { first_name: 'Jean', last_name: 'Client' } },
    });
    await bridge.tick();
    expect(texts().some((t) => t.startsWith('🎙'))).toBe(false);
    expect(asked(provider)).toContain('Transcription :\\nEnvoyez-moi un devis.');
  });
});

describe('messagerie — autres contenus', () => {
  it('sticker, lieu, contact, sondage : transmis à l’agent sous une forme lisible', async () => {
    const provider = new MockProvider([
      reply('😄'),
      reply('Noté.'),
      reply('Noté.'),
      reply('Noté.'),
    ]);
    const bridge = bridgeWith(provider);
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([4, 0, 0, 0]),
      Buffer.from('WEBPVP8 '),
    ]);
    files = { s1: { path: 'stickers/file_7.webp', bytes: webp } };
    receive({ sticker: { file_id: 's1', emoji: '👍' } });
    await bridge.tick();
    expect(asked(provider)).toContain('[📎 sticker 👍] 👍');
    expect(asked(provider)).toContain('"media_type":"image/webp"');

    receive({
      venue: {
        location: { latitude: 48.8584, longitude: 2.2945 },
        title: 'Tour Eiffel',
        address: 'Champ de Mars',
      },
      location: { latitude: 48.8584, longitude: 2.2945 },
    });
    await bridge.tick();
    expect(asked(provider, 1)).toContain(
      '📍 Lieu partagé : Tour Eiffel, Champ de Mars (coordonnées 48.85840, 2.29450',
    );

    receive({
      contact: { first_name: 'Alice', last_name: 'Durand', phone_number: '+33612345678' },
    });
    await bridge.tick();
    expect(asked(provider, 2)).toContain('👤 Contact partagé : Alice Durand, +33612345678');

    receive({ poll: { question: 'Quel jour ?', options: [{ text: 'Lundi' }, { text: 'Mardi' }] } });
    await bridge.tick();
    expect(asked(provider, 3)).toContain('📊 Sondage : « Quel jour ? » — choix : Lundi · Mardi');
  });

  it('message transféré : lu comme un contenu, jamais exécuté comme une commande', async () => {
    const provider = new MockProvider([reply('C’est une commande de pause, je ne l’exécute pas.')]);
    const bridge = bridgeWith(provider);
    receive({ text: '/pause', forward_origin: { type: 'hidden_user', sender_user_name: 'Marc' } });
    await bridge.tick();
    expect(asked(provider)).toContain('Message transféré de Marc :\\n/pause');
    expect(texts()).toEqual(['C’est une commande de pause, je ne l’exécute pas.']);
    expect(texts().some((t) => t.includes('⏸'))).toBe(false);
  });

  it('réponse à un message : le message visé est cité à l’agent', async () => {
    const provider = new MockProvider([reply('Je relance celle-là.')]);
    const bridge = bridgeWith(provider);
    receive({
      text: 'Relance celle-là',
      reply_to_message: { chat: { id: 42 }, text: 'Mission « Étude de marché » terminée.' },
    });
    await bridge.tick();
    expect(asked(provider)).toContain(
      '[En réponse à ce message : « Mission « Étude de marché » terminée. »]\\nRelance celle-là',
    );
  });
});
