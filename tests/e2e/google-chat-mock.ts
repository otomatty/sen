import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout } from "node:timers/promises";

const GCHAT_PORT = Number(process.env.E2E_GCHAT_PORT ?? 4341);
const origin = `http://localhost:${GCHAT_PORT}`;

type ChatRequest = { path: string; search: string; body: unknown; at: number };
type ChatResponse = { status?: number; delayMs?: number };

const requests: ChatRequest[] = [];
const responses = new Map<string, ChatResponse>();

export function resetGoogleChatMock() {
  requests.length = 0;
  responses.clear();
}

export function googleChatRequests(): ChatRequest[] {
  return [...requests];
}

export function setGoogleChatResponse(spaceId: string, response: ChatResponse) {
  responses.set(spaceId, response);
}

export function mockWebhookUrl(spaceId: string): string {
  return `${origin}/v1/spaces/${spaceId}/messages?key=e2e-key&token=e2e-token-${spaceId}`;
}

export function startGoogleChatMock(): Promise<Server> {
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => res.writeHead(400).end());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(GCHAT_PORT, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", origin);
  const match = /^\/v1\/spaces\/([^/]+)\/messages$/.exec(url.pathname);
  if (req.method !== "POST" || !match) {
    res.writeHead(404).end();
    return;
  }

  const at = Date.now();
  req.setEncoding("utf8");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body: unknown = JSON.parse(raw);
  requests.push({ path: url.pathname, search: url.searchParams.toString(), body, at });

  const spaceId = match[1];
  const { status = 200, delayMs } = responses.get(spaceId) ?? {};
  const payload = status === 200 ? { name: `spaces/${spaceId}/messages/${requests.length}` } : { error: { code: status } };
  if (delayMs) await setTimeout(delayMs);
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
}
