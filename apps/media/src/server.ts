import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Module média (ADR-089) : un petit service isolé, sans accès à Internet, à la base ni aux
 * secrets, qui lit les fichiers audio et vidéo reçus par messagerie.
 *   POST /frames      vidéo → quelques images JPEG réparties sur la durée
 *   POST /image       image (HEIC, TIFF, très grande…) → JPEG lisible par le modèle
 *   POST /transcribe  audio ou vidéo → texte (reconnaissance vocale locale)
 * Les fichiers viennent de l'extérieur : ils ne sont jamais exécutés, leur type est vérifié par
 * signature, ffmpeg n'accepte que des formats connus et des fichiers locaux, tout est borné
 * (taille, durée, temps de calcul) et traité un fichier à la fois dans un dossier temporaire.
 * Ce fichier se lance directement avec Node (sans dépendance ni compilation).
 */
export interface MediaServerConfig {
  /** Jeton partagé avec le worker (seul client). */
  token: string;
  /** Fichier du modèle de transcription ; absent ou introuvable : pas de transcription. */
  model?: (() => string | null) | string | null;
  ffmpeg?: string;
  ffprobe?: string;
  whisper?: string;
  /** Convertisseur HEIC / AVIF de secours (libheif), si ffmpeg ne sait pas lire l'image. */
  heif?: string;
  tmp?: string;
  maxBytes?: number;
  /** Durée d'enregistrement transcrite au plus (secondes) : le reste est ignoré et signalé. */
  maxAudioSec?: number;
  sttTimeoutSec?: number;
  threads?: number;
  log?: (msg: string) => void;
}

const MAX_BYTES = 25 * 1024 * 1024;
const MAX_FRAMES = 8;
/** Côté le plus long d'une image extraite d'une vidéo, puis d'une photo convertie. */
const FRAME_SIDE = 768;
const IMAGE_SIDE = 1568;
/** Démultiplexeurs autorisés : conteneurs audio / vidéo / image courants, rien qui référence d'autres fichiers. */
const FORMATS =
  'mov,matroska,webm,ogg,mp3,wav,flac,aac,avi,asf,flv,mpegts,mpeg,amr,aiff,caf,gif,image2,jpeg_pipe,png_pipe,bmp_pipe,tiff_pipe,webp_pipe';
const INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', FORMATS];

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ascii = (b: Buffer, from: number, to: number): string => b.toString('latin1', from, to);
const HEIF_BRANDS = [
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
  'avif',
  'avis',
];

/** Nature du fichier d'après sa signature (jamais d'après le type annoncé) ; null : refusé. */
export function sniff(b: Buffer): 'image' | 'heif' | 'av' | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image';
  if (ascii(b, 1, 4) === 'PNG' && b[0] === 0x89) return 'image';
  if (ascii(b, 0, 4) === 'GIF8') return 'av';
  if (ascii(b, 0, 2) === 'BM' && b.readUInt32LE(2) === b.length) return 'image';
  if (ascii(b, 0, 4) === 'II*\0' || ascii(b, 0, 4) === 'MM\0*') return 'image';
  if (ascii(b, 0, 4) === 'RIFF') {
    const kind = ascii(b, 8, 12);
    return kind === 'WEBP' ? 'image' : kind === 'WAVE' || kind === 'AVI ' ? 'av' : null;
  }
  const box = ascii(b, 4, 8);
  if (box === 'ftyp') return HEIF_BRANDS.includes(ascii(b, 8, 12)) ? 'heif' : 'av';
  if (['moov', 'mdat', 'free', 'wide', 'skip'].includes(box)) return 'av';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'av';
  if (['OggS', 'fLaC', 'FORM', 'caff'].includes(ascii(b, 0, 4))) return 'av';
  if (ascii(b, 0, 3) === 'ID3' || ascii(b, 0, 3) === 'FLV' || ascii(b, 0, 5) === '#!AMR')
    return 'av';
  if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return 'av';
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0xba) return 'av';
  if (b[0] === 0x47 && b.length > 188 && b[188] === 0x47) return 'av';
  // Trame audio MPEG ou AAC sans en-tête ID3.
  if (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && b[1] !== 0xff) return 'av';
  return null;
}

/** Instants (secondes) où prendre une image : répartis sur la durée, jamais aux extrémités. */
export function frameTimes(duration: number, max = MAX_FRAMES): number[] {
  if (!(duration > 0)) return [0];
  const wanted = duration <= 3 ? 2 : duration <= 15 ? 4 : duration <= 60 ? 6 : 8;
  const n = Math.max(1, Math.min(wanted, max, MAX_FRAMES));
  return Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) / n) * duration * 100) / 100);
}

/** Sorties typiques du modèle sur du silence ou de la musique : ce n'est pas de la parole. */
const NOISE = [
  /^\[[^\]]*\]$/,
  /^\([^)]*\)$/,
  /^\*[^*]*\*$/,
  /sous-titres? (r[ée]alis[ée]s?|faits?) par/i,
  /sous-titrage/i,
  /amara\.org/i,
  /^merci d'avoir regard[ée]/i,
  /^thanks? (you )?for watching/i,
];
export function cleanTranscript(raw: string): string {
  const text = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/\[(BLANK_AUDIO|MUSIC|Musique|SOUND)\]/gi, ' ').trim())
    .filter((l) => l && !NOISE.some((re) => re.test(l)))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Le modèle peut boucler sur un même bout de phrase : une répétition en série est réduite.
  const parts = text.split(/(?<=[.!?,;:])\s+/);
  const out: string[] = [];
  for (let i = 0; i < parts.length;) {
    let end = i + 1;
    while (end < parts.length && parts[end]!.toLowerCase() === parts[i]!.toLowerCase()) end++;
    // Trois fois de suite ou plus : une seule est gardée (« oui, oui » reste tel quel).
    out.push(...(end - i >= 3 ? [parts[end - 1]!] : parts.slice(i, end)));
    i = end;
  }
  return out.join(' ').trim();
}

/**
 * Enregistrement court : le modèle n'analyse que la durée utile au lieu de sa fenêtre entière de
 * 30 s (mesuré : 12 s → 6 s pour un vocal de 8 s, texte identique). Marge large ; null au-delà.
 */
export function audioContext(seconds: number): number | null {
  const s = Math.round(seconds * 10) / 10;
  return s > 0 && s < 20 ? Math.min(1500, Math.ceil(s * 50) + 256) : null;
}

export function createMediaServer(cfg: MediaServerConfig): Server {
  const ffmpeg = cfg.ffmpeg ?? 'ffmpeg';
  const ffprobe = cfg.ffprobe ?? 'ffprobe';
  const whisper = cfg.whisper ?? 'whisper-cli';
  const maxBytes = cfg.maxBytes ?? MAX_BYTES;
  const maxAudioSec = cfg.maxAudioSec ?? 600;
  const threads = Math.max(1, Math.min(cfg.threads ?? availableParallelism(), 4));
  const log = cfg.log ?? (() => undefined);
  const expected = createHash('sha256').update(cfg.token).digest();
  const modelPath = (): string | null => {
    const m = typeof cfg.model === 'function' ? cfg.model() : (cfg.model ?? null);
    return m && existsSync(m) ? m : null;
  };

  const run = (
    bin: string,
    args: string[],
    timeoutSec: number,
  ): Promise<{ stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        { timeout: timeoutSec * 1000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`${bin} : ${String(stderr || err.message).slice(0, 300)}`));
          else resolve({ stdout, stderr });
        },
      );
    });

  /** Un seul traitement à la fois : la mémoire et le processeur du serveur restent maîtrisés. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(job, job);
    queue = next.catch(() => undefined);
    return next;
  };
  const inTemp = async <T>(job: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(cfg.tmp ?? tmpdir(), 'media-'));
    try {
      return await job(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const probe = async (
    file: string,
  ): Promise<{ duration: number; video: boolean; audio: boolean }> => {
    const { stdout } = await run(
      ffprobe,
      [
        '-v',
        'error',
        ...INPUT,
        '-show_entries',
        'format=duration:stream=codec_type',
        '-of',
        'json',
        file,
      ],
      30,
    );
    const j = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: { codec_type?: string }[];
    };
    const duration = Number(j.format?.duration ?? 0);
    const types = (j.streams ?? []).map((s) => s.codec_type);
    return {
      duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
      video: types.includes('video'),
      audio: types.includes('audio'),
    };
  };
  /** Réduction qui garde les proportions : le plus grand côté ne dépasse pas `side`. */
  const fit = (side: number): string =>
    `scale=w='if(gt(iw,ih),min(${side},iw),-2)':h='if(gt(iw,ih),-2,min(${side},ih))'`;

  const frames = (bytes: Buffer, max: number): Promise<{ duration: number; frames: string[] }> =>
    inTemp(async (dir) => {
      const input = join(dir, 'in');
      await writeFile(input, bytes);
      const info = await probe(input);
      if (!info.video) return { duration: info.duration, frames: [] };
      const out: string[] = [];
      for (const [i, at] of frameTimes(info.duration, max).entries()) {
        const target = join(dir, `f${i}.jpg`);
        try {
          await run(
            ffmpeg,
            [
              '-nostdin',
              '-v',
              'error',
              '-ss',
              String(at),
              ...INPUT,
              '-i',
              input,
              '-an',
              '-sn',
              '-frames:v',
              '1',
              '-vf',
              fit(FRAME_SIDE),
              '-q:v',
              '5',
              '-f',
              'image2',
              '-y',
              target,
            ],
            40,
          );
          out.push((await readFile(target)).toString('base64'));
        } catch (err) {
          log(`image ${i} non extraite : ${String(err).slice(0, 120)}`);
        }
      }
      return { duration: info.duration, frames: out };
    });

  const image = (bytes: Buffer, kind: 'image' | 'heif' | 'av'): Promise<Buffer> =>
    inTemp(async (dir) => {
      const input = join(dir, 'in');
      const target = join(dir, 'out.jpg');
      await writeFile(input, bytes);
      const convert = (from: string, quality: number): Promise<unknown> =>
        run(
          ffmpeg,
          [
            '-nostdin',
            '-v',
            'error',
            ...INPUT,
            '-i',
            from,
            '-frames:v',
            '1',
            '-vf',
            fit(IMAGE_SIDE),
            '-q:v',
            String(quality),
            '-f',
            'image2',
            '-y',
            target,
          ],
          60,
        );
      try {
        await convert(input, 3);
      } catch (err) {
        if (kind !== 'heif' || !cfg.heif) throw err;
        // HEIC / AVIF que ffmpeg ne lit pas : passage par libheif, puis réduction.
        const decoded = join(dir, 'decoded.png');
        await run(cfg.heif, [input, decoded], 60);
        await convert(decoded, 3);
      }
      let jpeg = await readFile(target);
      if (jpeg.length > 3_500_000) {
        await convert(target, 8);
        jpeg = await readFile(target);
      }
      return jpeg;
    });

  const transcribe = (
    bytes: Buffer,
    lang: string,
  ): Promise<{ text: string; seconds: number; truncated: boolean }> =>
    inTemp(async (dir) => {
      const model = modelPath();
      if (!model) throw new HttpError(503, 'transcription indisponible');
      const input = join(dir, 'in');
      const wav = join(dir, 'audio.wav');
      await writeFile(input, bytes);
      const info = await probe(input);
      if (!info.audio) return { text: '', seconds: 0, truncated: false };
      await run(
        ffmpeg,
        [
          '-nostdin',
          '-v',
          'error',
          ...INPUT,
          '-i',
          input,
          '-vn',
          '-sn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-t',
          String(maxAudioSec),
          '-c:a',
          'pcm_s16le',
          '-f',
          'wav',
          '-y',
          wav,
        ],
        120,
      );
      const base = join(dir, 'texte');
      // WAV 16 kHz mono 16 bits : 32 000 octets par seconde après l'en-tête.
      const seconds = Math.max(0, ((await stat(wav)).size - 44) / 32_000);
      const context = audioContext(seconds);
      await run(
        whisper,
        [
          '-m',
          model,
          '-f',
          wav,
          '-l',
          lang,
          '-t',
          String(threads),
          '-np',
          '-nt',
          ...(context ? ['-ac', String(context)] : []),
          '-otxt',
          '-of',
          base,
        ],
        cfg.sttTimeoutSec ?? 480,
      );
      const text = cleanTranscript(await readFile(`${base}.txt`, 'utf8'));
      return {
        text: text.slice(0, 60_000),
        seconds: Math.round(Math.min(info.duration, maxAudioSec)),
        truncated: info.duration > maxAudioSec + 1,
      };
    });

  const body = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      if (Number(req.headers['content-length'] ?? 0) > maxBytes) {
        reject(new HttpError(413, 'fichier trop lourd'));
        req.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          reject(new HttpError(413, 'fichier trop lourd'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  const json = (res: ServerResponse, status: number, data: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const allowed = (req: IncomingMessage): boolean => {
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    return timingSafeEqual(createHash('sha256').update(given).digest(), expected);
  };

  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://media');
      try {
        if (req.method === 'GET' && url.pathname === '/health') {
          json(res, 200, { ok: true, stt: modelPath() !== null });
          return;
        }
        if (!allowed(req)) throw new HttpError(401, 'non autorisé');
        if (req.method !== 'POST') throw new HttpError(404, 'inconnu');
        const bytes = await body(req);
        const kind = sniff(bytes);
        if (!kind) throw new HttpError(415, 'format non reconnu');
        const started = Date.now();
        if (url.pathname === '/frames') {
          if (kind !== 'av') throw new HttpError(415, 'ce fichier n’est pas une vidéo');
          const max = Number(url.searchParams.get('max') ?? MAX_FRAMES) || MAX_FRAMES;
          json(res, 200, await serial(() => frames(bytes, max)));
        } else if (url.pathname === '/image') {
          const jpeg = await serial(() => image(bytes, kind));
          res.writeHead(200, { 'content-type': 'image/jpeg' });
          res.end(jpeg);
        } else if (url.pathname === '/transcribe') {
          if (kind !== 'av') throw new HttpError(415, 'ce fichier n’est pas un enregistrement');
          const lang = /^[a-z]{2,3}$/.test(url.searchParams.get('lang') ?? '')
            ? url.searchParams.get('lang')!
            : 'auto';
          json(res, 200, await serial(() => transcribe(bytes, lang)));
        } else {
          throw new HttpError(404, 'inconnu');
        }
        log(`${url.pathname} ${bytes.length} octets en ${Date.now() - started} ms`);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (status === 500) log(`échec ${url.pathname} : ${String(err).slice(0, 300)}`);
        if (!res.headersSent) {
          json(res, status, {
            error: err instanceof HttpError ? err.message : 'traitement impossible',
          });
        } else {
          res.end();
        }
      }
    })();
  });
}

/** Modèle à utiliser : celui demandé, sinon le premier `ggml-*.bin` du dossier. */
export function findModel(dir: string, wanted?: string): string | null {
  if (wanted && existsSync(join(dir, `ggml-${wanted}.bin`))) return join(dir, `ggml-${wanted}.bin`);
  try {
    const first = readdirSync(dir)
      .filter((f) => /^ggml-[\w.-]+\.bin$/.test(f))
      .sort()[0];
    return first ? join(dir, first) : null;
  } catch {
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const token = env['MEDIA_TOKEN'] ?? '';
  if (token.length < 24) {
    console.error('MEDIA_TOKEN manquant : le module média ne démarre pas.');
    process.exit(1);
  }
  const dir = env['MEDIA_MODEL_DIR'] ?? '/models';
  const heif = ['/usr/bin/heif-dec', '/usr/bin/heif-convert'].find((p) => existsSync(p));
  const server = createMediaServer({
    token,
    // Relu à chaque demande : un modèle téléchargé après le démarrage est pris en compte.
    model: () => findModel(dir, env['MEDIA_STT_MODEL']),
    ...(heif ? { heif } : {}),
    ...(env['MEDIA_MAX_AUDIO_SEC'] ? { maxAudioSec: Number(env['MEDIA_MAX_AUDIO_SEC']) } : {}),
    ...(env['MEDIA_THREADS'] ? { threads: Number(env['MEDIA_THREADS']) } : {}),
    log: (m) => console.log(`${new Date().toISOString()} ${m}`),
  });
  server.requestTimeout = 15 * 60_000;
  server.listen(Number(env['PORT'] ?? 4200), '0.0.0.0', () => {
    console.log(
      `module média prêt (transcription : ${findModel(dir, env['MEDIA_STT_MODEL']) ? 'oui' : 'non'})`,
    );
  });
  for (const sig of ['SIGTERM', 'SIGINT'] as const)
    process.on(sig, () => server.close(() => process.exit(0)));
}
