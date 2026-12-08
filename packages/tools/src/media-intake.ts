import { readFileContent, type FileMeta } from './files/read';
import type { ChatAttachment, InboundMedia, MediaService, Transcriber } from './messaging';

/**
 * Lecture des pièces jointes reçues par messagerie (ADR-088) : chaque pièce est téléchargée,
 * identifiée par son contenu réel, puis transformée en ce que le modèle sait lire : image, PDF,
 * texte extrait (documents), transcription (audio) ou images + transcription (vidéo). Tout est
 * plafonné (taille par pièce, poids total, nombre d'images, volume de texte) et rien n'est
 * exécuté : le contenu reste une donnée.
 */
/** Limite de téléchargement d'un fichier par un bot (Telegram : 20 Mo). */
export const MAX_ITEM_BYTES = 20 * 1024 * 1024;
/** Image transmise telle quelle au modèle (au-delà : conversion ou refus). */
const MAX_IMAGE_BYTES = 3_700_000;
/** Poids total des images et PDF d'un même message (requête au modèle plafonnée). */
const MAX_BINARY_BYTES = 18 * 1024 * 1024;
const MAX_IMAGES = 20;
const MAX_TEXT_CHARS = 120_000;
const MAX_DOC_CHARS = 80_000;
/** Part d'un texte conservée dans l'historique (questions suivantes) ; le reste n'est lu qu'une fois. */
const HISTORY_PART = 8000;
const HISTORY_TOTAL = 12_000;

export type MediaKind = 'image' | 'pdf' | 'text' | 'audio' | 'video' | 'sticker';

export interface MediaText {
  /** Titre lisible : « document Word « contrat.docx » ». */
  title: string;
  text: string;
  truncated: boolean;
  approximate: boolean;
}

export interface MediaIntake {
  attachments: ChatAttachment[];
  /** Libellés courts pour l'historique : « photo », « PDF « devis.pdf » », « vidéo (0:42) ». */
  labels: string[];
  texts: MediaText[];
  /** Pièces non lues, avec la raison telle qu'elle est dite au dirigeant. */
  problems: string[];
  kinds: Set<MediaKind>;
  /** Emoji du sticker, s'il n'y a que cela à dire. */
  emoji: string | null;
}

export interface MediaIntakeDeps {
  fetch(ref: string): Promise<{ bytes: Buffer; mime: string }>;
  transcribe?: Transcriber | null;
  media?: MediaService | null;
  log(msg: string, extra?: Record<string, unknown>): void;
  /** Étape longue (écoute, visionnage) : prévenir le dirigeant, une fois par message. */
  notify?(kind: 'audio' | 'video'): Promise<void>;
}

const clock = (sec?: number | null): string => {
  if (!sec || sec <= 0) return '';
  const s = Math.round(sec);
  return ` (${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')})`;
};
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const tooBig = (err: unknown): boolean =>
  /too big|trop (lourd|gros)|file is too/i.test(String(err));

export const AUDIO_OFF =
  'La lecture audio n’est pas encore active sur ton serveur : elle s’y installe toute seule (compte quelques minutes après une mise à jour).';

export async function intakeMedia(
  items: InboundMedia[],
  deps: MediaIntakeDeps,
): Promise<MediaIntake> {
  const out: MediaIntake = {
    attachments: [],
    labels: [],
    texts: [],
    problems: [],
    kinds: new Set(),
    emoji: null,
  };
  let binary = 0;
  let images = 0;
  let chars = 0;
  const notified = new Set<string>();
  const notify = async (kind: 'audio' | 'video'): Promise<void> => {
    if (notified.size > 0) return;
    notified.add(kind);
    await deps.notify?.(kind).catch(() => undefined);
  };

  const addImage = (bytes: Buffer, mime: string, name?: string): boolean => {
    if (images >= MAX_IMAGES || binary + bytes.length > MAX_BINARY_BYTES) return false;
    images++;
    binary += bytes.length;
    out.attachments.push({ mime, data: bytes.toString('base64'), ...(name ? { name } : {}) });
    return true;
  };
  /** Miniature fournie par le canal : dernier recours quand la pièce elle-même n'est pas lisible. */
  const thumbnail = async (item: InboundMedia): Promise<{ bytes: Buffer; mime: string } | null> => {
    if (!item.thumbRef) return null;
    try {
      const t = await deps.fetch(item.thumbRef);
      const r = await readFileContent(t.bytes, { mime: t.mime, hint: 'image' });
      return r.family === 'image' && r.native && t.bytes.length <= MAX_IMAGE_BYTES
        ? { bytes: t.bytes, mime: r.mime }
        : null;
    } catch {
      return null;
    }
  };
  const transcribe = async (
    bytes: Buffer,
    mime: string,
    name: string | undefined,
  ): Promise<string> => {
    if (!deps.transcribe) return '';
    try {
      return (
        await deps.transcribe({ bytes, mime, kind: 'file', ...(name ? { name } : {}) })
      ).trim();
    } catch (err) {
      deps.log('messagerie : transcription impossible', { err: String(err).slice(0, 120) });
      return '';
    }
  };

  for (const item of items) {
    const name = item.fileName?.trim() || undefined;
    const quoted = name ? ` « ${name} »` : '';
    const what =
      item.hint === 'video' || item.hint === 'video_note' || item.hint === 'animation'
        ? 'La vidéo'
        : item.hint === 'audio' || item.hint === 'voice'
          ? 'L’enregistrement'
          : item.hint === 'photo' || item.hint === 'sticker'
            ? 'L’image'
            : 'Le fichier';
    const heavy = async (): Promise<void> => {
      const thumb = await thumbnail(item);
      if (thumb && addImage(thumb.bytes, thumb.mime, name)) {
        out.kinds.add('image');
        out.labels.push(
          `${what.replace(/^L[ae’] ?/, '')}${quoted} (aperçu seulement : plus de 20 Mo)`,
        );
        out.texts.push({
          title: `${what}${quoted}`,
          text: 'Ce fichier dépasse 20 Mo : seule son image d’aperçu, jointe, a pu être lue.',
          truncated: false,
          approximate: false,
        });
      } else {
        out.problems.push(
          `${what}${quoted} dépasse 20 Mo, la limite de la messagerie pour un bot : envoie une version plus légère ou un extrait.`,
        );
      }
    };
    if (item.size && item.size > MAX_ITEM_BYTES) {
      await heavy();
      continue;
    }
    let file: { bytes: Buffer; mime: string };
    try {
      file = await deps.fetch(item.mediaRef);
    } catch (err) {
      if (tooBig(err)) await heavy();
      else {
        deps.log('messagerie : pièce jointe illisible', { err: String(err).slice(0, 120) });
        out.problems.push(`Impossible de récupérer ${what.toLowerCase()}${quoted}, réessaie.`);
      }
      continue;
    }
    if (file.bytes.length > MAX_ITEM_BYTES) {
      await heavy();
      continue;
    }
    const hint: FileMeta['hint'] =
      item.hint === 'voice' || item.hint === 'audio'
        ? 'audio'
        : item.hint === 'video' || item.hint === 'video_note' || item.hint === 'animation'
          ? 'video'
          : item.hint === 'photo' || item.hint === 'sticker'
            ? 'image'
            : undefined;
    const declared = item.mime && item.mime !== 'application/octet-stream' ? item.mime : file.mime;
    const r = await readFileContent(
      file.bytes,
      { mime: declared, ...(name ? { name } : {}), ...(hint ? { hint } : {}) },
      Math.max(2000, Math.min(MAX_DOC_CHARS, MAX_TEXT_CHARS - chars)),
    );

    if (item.hint === 'sticker') {
      out.kinds.add('sticker');
      out.emoji = item.emoji ?? out.emoji;
      out.labels.push(`sticker${item.emoji ? ` ${item.emoji}` : ''}`);
      if (r.family === 'image' && r.native) addImage(file.bytes, r.mime);
      continue;
    }

    switch (r.family) {
      case 'image': {
        let bytes: Buffer | null = file.bytes;
        let mime = r.mime;
        if (!r.native || bytes.length > MAX_IMAGE_BYTES) {
          bytes = null;
          if (deps.media?.image) {
            try {
              bytes = await deps.media.image({ bytes: file.bytes, mime: r.mime });
            } catch (err) {
              deps.log('messagerie : conversion d’image impossible', {
                err: String(err).slice(0, 120),
              });
            }
          }
          mime = 'image/jpeg';
          if (!bytes) {
            const thumb = await thumbnail(item);
            bytes = thumb?.bytes ?? null;
            mime = thumb?.mime ?? mime;
          }
        }
        if (!bytes) {
          out.problems.push(
            r.native
              ? `L’image${quoted} est trop lourde : envoie-la comme photo plutôt que comme fichier.`
              : `Je ne sais pas encore lire ce format d’image${quoted} : envoie-la comme photo plutôt que comme fichier.`,
          );
        } else if (!addImage(bytes, mime, name)) {
          out.problems.push(
            `Trop d’images dans le même envoi : ${what.toLowerCase()}${quoted} n’a pas été lue.`,
          );
        } else {
          out.kinds.add('image');
          out.labels.push(item.hint === 'photo' || !name ? 'photo' : `image${quoted}`);
        }
        break;
      }
      case 'pdf':
        if (binary + file.bytes.length > MAX_BINARY_BYTES) {
          out.problems.push(
            `Trop de fichiers lourds dans le même envoi : le PDF${quoted} n’a pas été lu, renvoie-le seul.`,
          );
        } else {
          binary += file.bytes.length;
          out.attachments.push({
            mime: 'application/pdf',
            data: file.bytes.toString('base64'),
            ...(name ? { name } : {}),
          });
          out.kinds.add('pdf');
          out.labels.push(`PDF${quoted}`);
        }
        break;
      case 'text':
        chars += r.text.length;
        out.kinds.add('text');
        out.labels.push(`${r.label}${quoted}`);
        out.texts.push({
          title: `${cap(r.label)}${quoted}`,
          text: r.text,
          truncated: r.truncated,
          approximate: r.approximate,
        });
        break;
      case 'audio': {
        const label = `enregistrement audio${quoted}${clock(item.duration)}`;
        if (!deps.transcribe) {
          out.problems.push(`${cap(label)} : ${AUDIO_OFF}`);
          break;
        }
        await notify('audio');
        const text = await transcribe(file.bytes, r.mime, name);
        if (!text) {
          out.problems.push(`Je n’ai pas réussi à transcrire l’${label}.`);
          break;
        }
        chars += text.length;
        out.kinds.add('audio');
        out.labels.push(`audio${quoted}${clock(item.duration)}`);
        out.texts.push({
          title: cap(label),
          text: `Transcription :\n${text}`,
          truncated: false,
          approximate: false,
        });
        break;
      }
      case 'video': {
        const animation = item.hint === 'animation';
        const label =
          (animation ? 'animation (GIF)' : item.hint === 'video_note' ? 'message vidéo' : 'vidéo') +
          quoted +
          clock(item.duration);
        if (deps.media?.frames || (deps.transcribe && !animation)) await notify('video');
        let frames: { bytes: Buffer; mime: string }[] = [];
        let partial = false;
        if (deps.media?.frames) {
          try {
            const got = await deps.media.frames({ bytes: file.bytes, mime: r.mime });
            frames = got.frames.map((bytes) => ({ bytes, mime: 'image/jpeg' }));
          } catch (err) {
            deps.log('messagerie : images de la vidéo indisponibles', {
              err: String(err).slice(0, 120),
            });
          }
        }
        if (frames.length === 0) {
          const thumb = await thumbnail(item);
          if (thumb) {
            frames = [thumb];
            partial = true;
          }
        }
        const spoken = animation ? '' : await transcribe(file.bytes, r.mime, name);
        const shown = frames.filter((f) => addImage(f.bytes, f.mime)).length;
        if (shown === 0 && !spoken) {
          out.problems.push(
            `Je ne peux pas encore lire ${animation ? 'cette animation' : 'cette vidéo'}${quoted} sur ton serveur.`,
          );
          break;
        }
        chars += spoken.length;
        out.kinds.add('video');
        out.labels.push(label);
        out.texts.push({
          title: cap(label),
          text: [
            shown > 1
              ? `${shown} images extraites de la vidéo, dans l’ordre chronologique, sont jointes.`
              : shown === 1
                ? partial
                  ? 'Seule l’image d’aperçu de la vidéo, jointe, a pu être lue (pas le déroulé complet).'
                  : 'Une image extraite de la vidéo est jointe.'
                : 'Les images de la vidéo n’ont pas pu être lues.',
            spoken
              ? `Ce qui est dit dans la vidéo :\n${spoken}`
              : animation
                ? ''
                : 'La bande-son n’a pas été transcrite.',
          ]
            .filter(Boolean)
            .join('\n'),
          truncated: false,
          approximate: false,
        });
        break;
      }
      default:
        out.problems.push(`${cap(r.label)}${quoted} : ${r.reason}`);
    }
  }
  return out;
}

const DEFAULT_QUESTION = {
  audio:
    'Voici un enregistrement audio. Résume l’essentiel et relève les décisions et les actions à prévoir.',
  video: 'Voici une vidéo. Décris ce qu’elle montre et résume ce qui est dit.',
  one: 'Que contient ce fichier ? Résume l’essentiel.',
  many: 'Que contiennent ces fichiers ? Résume l’essentiel de chacun.',
} as const;

/**
 * Message transmis à l'agent : `historyText` est conservé dans la conversation (libellés,
 * question, début des textes pour les questions suivantes) ; `attachments` n'est lu qu'une fois
 * (images, PDF, texte complet des longs documents).
 */
export function composeMediaMessage(
  intake: MediaIntake,
  caption: string | undefined,
): { text: string; historyText: string; attachments: ChatAttachment[] } {
  const only = (k: MediaKind): boolean => intake.kinds.size === 1 && intake.kinds.has(k);
  const text =
    caption?.trim() ||
    (only('sticker')
      ? (intake.emoji ?? 'Sticker')
      : only('audio')
        ? DEFAULT_QUESTION.audio
        : only('video')
          ? DEFAULT_QUESTION.video
          : intake.labels.length > 1
            ? DEFAULT_QUESTION.many
            : DEFAULT_QUESTION.one);
  const attachments = [...intake.attachments];
  const parts: string[] = [`[📎 ${intake.labels.join(' · ')}] ${text}`];
  let kept = 0;
  for (const t of intake.texts) {
    const notes = [
      t.truncated ? '(Document long : seule la première partie a été lue.)' : '',
      t.approximate
        ? '(Ancien format : lecture approximative, des éléments peuvent manquer ou être en désordre.)'
        : '',
    ].filter(Boolean);
    const room = Math.max(0, Math.min(HISTORY_PART, HISTORY_TOTAL - kept));
    if (t.text.length <= room) {
      parts.push([`--- ${t.title} ---`, t.text, ...notes, '--- fin ---'].join('\n'));
      kept += t.text.length;
    } else {
      // Long : le texte complet n'est lu que maintenant ; l'historique en garde le début.
      attachments.push({
        mime: 'text/plain',
        text: true,
        data: [`Contenu complet — ${t.title} :`, '', t.text, ...notes].join('\n'),
      });
      parts.push(
        [
          `--- ${t.title} (début) ---`,
          t.text.slice(0, room),
          '[… suite non conservée dans la conversation : le texte complet n’est joint qu’au moment de l’envoi. Pour y revenir plus tard, le dirigeant répond au fichier avec sa question.]',
          '--- fin ---',
        ].join('\n'),
      );
      kept += room;
    }
  }
  if (intake.problems.length) {
    parts.push(`(Non lu : ${intake.problems.join(' ')})`);
  }
  return { text, historyText: parts.join('\n\n'), attachments };
}
