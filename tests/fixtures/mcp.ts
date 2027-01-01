import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../../scripts/mcp/server';

interface Response {
  id: number;
  result?: { content?: { type: string; text?: string }[]; isError?: boolean; tools?: unknown[] };
  error?: { message: string };
}

/** A minimal client: enough JSON-RPC to open a session and call a tool. */
export function connect(vaultPath: string | null) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer({ defaultVault: vaultPath });
  const pending = new Map<number, (r: Response) => void>();
  let nextId = 1;

  clientSide.onmessage = (message: unknown) => {
    const response = message as Response;
    const resolve = pending.get(response.id);
    if (resolve) {
      pending.delete(response.id);
      resolve(response);
    }
  };

  const ready = (async () => {
    await server.connect(serverSide);
    await clientSide.start();
  })();

  const request = async (method: string, params: unknown): Promise<Response> => {
    await ready;
    const id = nextId++;
    const answer = new Promise<Response>((resolve) => pending.set(id, resolve));
    await clientSide.send({ jsonrpc: '2.0', id, method, params } as never);
    return answer;
  };

  const open = async () => {
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' }
    });
    await ready;
    await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as never);
  };

  return {
    open,
    request,
    async call(name: string, args: Record<string, unknown>) {
      const response = await this.request('tools/call', { name, arguments: args });
      return {
        text: (response.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
        isError: response.result?.isError === true,
        error: response.error?.message
      };
    },
    async close() {
      await server.close();
    }
  };
}
