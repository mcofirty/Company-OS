import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Fausse API Messages d'Anthropic (tests et vérifications, aucun appel externe) : la conversation
 * principale de l'agent suit un scénario fixe — une commande shell, puis l'outil du QG
 * `submit_result`, puis un texte final — avec un usage déclaré, comme la vraie API.
 */
type Block = Record<string, unknown>;

export interface MockAnthropicCall {
  path: string;
  key: string | null;
  model: string;
  tools: string[];
  system: string;
}

const sse = (model: string, blocks: Block[], stop: string): string => {
  const out: string[] = [];
  const ev = (type: string, data: Record<string, unknown>): void => {
    out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };
  ev('message_start', {
    message: {
      id: `msg_${Math.random().toString(36).slice(2)}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 100,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
  blocks.forEach((b, index) => {
    if (b['type'] === 'text') {
      ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index, delta: { type: 'text_delta', text: b['text'] } });
    } else {
      ev('content_block_start', {
        index,
        content_block: { type: 'tool_use', id: b['id'], name: b['name'], input: {} },
      });
      ev('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b['input']) },
      });
    }
    ev('content_block_stop', { index });
  });
  ev('message_delta', {
    delta: { stop_reason: stop, stop_sequence: null },
    usage: { output_tokens: 30 },
  });
  ev('message_stop', {});
  return out.join('');
};

export async function startMockAnthropic(opts: { command?: string } = {}): Promise<{
  url: string;
  calls: MockAnthropicCall[];
  mainCalls: () => number;
  close: () => void;
}> {
  const command = opts.command ?? 'echo bonjour > preuve.txt';
  const calls: MockAnthropicCall[] = [];
  let mainCalls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        /* corps vide */
      }
      const tools = Array.isArray(body['tools'])
        ? (body['tools'] as { name?: string }[]).map((t) => t.name ?? '')
        : [];
      const model = String(body['model'] ?? '');
      calls.push({
        path: req.url ?? '',
        key: (req.headers['x-api-key'] as string | undefined) ?? null,
        model,
        tools,
        system: JSON.stringify(body['system'] ?? '').slice(0, 200_000),
      });
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      // Conversation principale = celle qui porte nos outils ; le reste : appels annexes.
      const main = tools.includes('mcp__hq__submit_result');
      let blocks: Block[] = [{ type: 'text', text: 'ok' }];
      let stop = 'end_turn';
      if (main) {
        mainCalls += 1;
        if (mainCalls === 1) {
          blocks = [
            {
              type: 'tool_use',
              id: 'toolu_bash1',
              name: 'Bash',
              input: { command, description: 'Écrit un fichier de preuve' },
            },
          ];
          stop = 'tool_use';
        } else if (mainCalls === 2) {
          blocks = [
            {
              type: 'tool_use',
              id: 'toolu_sub1',
              name: 'mcp__hq__submit_result',
              input: { status: 'completed', summary: 'Fichier de preuve écrit.' },
            },
          ];
          stop = 'tool_use';
        } else {
          blocks = [{ type: 'text', text: 'Mission terminée.' }];
        }
      }
      if (body['stream'] === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(sse(model, blocks, stop));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_x',
            type: 'message',
            role: 'assistant',
            model,
            content: blocks,
            stop_reason: stop,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    mainCalls: () => mainCalls,
    close: () => server.close(),
  };
}
