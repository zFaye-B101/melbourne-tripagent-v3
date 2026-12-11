import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import worker, { AcmiCatalogue } from './worker.ts';

const port = Number(process.env.TRIPAGENT_PREVIEW_PORT ?? '47863');
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid preview port');
const endpoint = `http://127.0.0.1:${port}`;
const index = await readFile(new URL('dist/index.html', import.meta.url));
const app = await readFile(new URL('dist/app.js', import.meta.url));
const contact = process.env.TRIPAGENT_PREVIEW_TRANSITOUS_CONTACT;
const snapshots = new Map();
const catalogue = new AcmiCatalogue({ storage: {
  async get(key) { return snapshots.get(key); },
  async put(key, value) { snapshots.set(key, value); },
} }, {});
const environment = {
  ROUTE_PROVIDER: contact ? 'transitous' : 'replay',
  TRANSITOUS_CONTACT: contact,
  INTENT_MODE: 'rules',
  ACTIVITY_CATALOGUE: { getByName: () => catalogue },
  ASSETS: { async fetch(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === '/' || path === '/index.html') return new Response(index, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    if (path === '/app.js') return new Response(app, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
    return new Response('Not found', { status: 404 });
  } },
};
createServer(async (incoming, outgoing) => {
  try {
    const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
    const request = new Request(new URL(incoming.url, endpoint), {
      method: incoming.method, headers: incoming.headers,
      ...(hasBody ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
    });
    const response = await worker.fetch(request, environment);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end('Preview error');
  }
}).listen(port, '127.0.0.1', () => console.log(`V3 部署包本地预览：${endpoint}/?guest=1（${contact ? 'Transitous 原型查路' : '回放'}；未启用云模型）`));
