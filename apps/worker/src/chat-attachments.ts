import type { LlmContentBlock, LlmMessage } from '@company-os/agents';
import type { ChatAttachment } from '@company-os/tools';

/** Pièce jointe → bloc lisible par le modèle : image, PDF, ou texte extrait d'un document. */
export const attachmentBlock = (a: ChatAttachment): LlmContentBlock =>
  a.text
    ? { type: 'text', text: a.data }
    : a.mime === 'application/pdf'
      ? {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: a.data },
          ...(a.name ? { title: a.name.slice(0, 200) } : {}),
        }
      : {
          type: 'image',
          source: {
            type: 'base64',
            media_type: a.mime as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
            data: a.data,
          },
        };

/**
 * Ajoute les pièces jointes au dernier message du dirigeant : elles sont lues par le modèle pour
 * cette réponse, sans être conservées dans la conversation. Les fichiers précèdent la question.
 */
export function attachToLastMessage(messages: LlmMessage[], attachments?: ChatAttachment[]): void {
  const last = messages[messages.length - 1];
  if (!last || !attachments?.length) return;
  const text = typeof last.content === 'string' ? last.content : '';
  last.content = [
    ...attachments.map(attachmentBlock),
    { type: 'text', text: text || 'Voici un fichier.' },
  ];
}
