import type { RouteProvider } from '../contracts.ts';
import { routePins } from '../melbourne-places.ts';
import { createOtpScheduleProvider } from '../otp-schedule.ts';
import { hintSchema, modelInstructions, readModelInput, readOutboundHint } from '../outbound-model.ts';
import { readRouteQuery, readScheduleCoverage, transitModes } from '../route-request.ts';
import { createTransitousProvider, transitousAttribution } from '../transitous-route.ts';
export { AcmiCatalogue } from './acmi-catalogue.ts';

type AiBinding = { run(model: string, payload: Record<string, unknown>): Promise<unknown> };
type Env = {
  AI?: AiBinding; ASSETS?: { fetch(request: Request): Promise<Response> };
  ACTIVITY_CATALOGUE?: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  INTENT_MODE?: 'rules' | 'workers-ai';
  ROUTE_PROVIDER?: 'replay' | 'transitous' | 'otp';
  TRANSITOUS_CONTACT?: string;
  OTP_ENDPOINT?: string; OTP_COVERAGE?: string;
};

const modelId = '@cf/google/gemma-4-26b-a4b-it';
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const method = (allowed: string) => new Response(null, { status: 405, headers: { Allow: allowed } });
const header = (request: Request) => request.headers.get('content-type')?.split(';')[0] === 'application/json';

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  const stream = request.body?.getReader();
  if (!stream) throw new TypeError('missing request body');
  const result = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      if (value.length + size > maxBytes) {
        void stream.cancel().catch(() => {});
        throw new RangeError('request body too large');
      }
      result.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder().decode(result.subarray(0, size)));
  } finally { stream.releaseLock(); }
}

function httpsUrl(value: string | undefined): URL {
  const url = new URL(value ?? '');
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('expected an HTTPS URL');
  return url;
}

function routeConfig(env: Env, fetcher: typeof fetch): {
  mode: 'schedule' | 'replay'; source?: 'transitous' | 'otp'; provider?: RouteProvider;
  modes?: readonly string[]; attribution?: string;
} {
  if (env.ROUTE_PROVIDER === 'transitous') {
    const contact = httpsUrl(env.TRANSITOUS_CONTACT).href;
    return {
      mode: 'schedule', source: 'transitous', modes: transitModes, attribution: transitousAttribution,
      provider: createTransitousProvider({ stops: routePins, contact, fetcher }),
    };
  }
  if (env.ROUTE_PROVIDER === 'otp') {
    const endpoint = httpsUrl(env.OTP_ENDPOINT);
    if (endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1' || endpoint.hostname === '[::1]') {
      throw new TypeError('expected a hosted OTP endpoint');
    }
    const coverage = readScheduleCoverage(JSON.parse(env.OTP_COVERAGE ?? 'null'));
    return {
      mode: 'schedule', source: 'otp', modes: transitModes.filter((mode) => coverage.serviceDates[mode]?.length),
      provider: createOtpScheduleProvider({ endpoint: endpoint.href, stops: routePins, coverage, fetcher }),
    };
  }
  return { mode: 'replay' };
}

function decodeModelOutput(raw: unknown) {
  const result = raw as { response?: unknown; choices?: { message?: { content?: unknown } }[] } | null;
  const output = result?.choices?.[0]?.message?.content ?? result?.response;
  return readOutboundHint(typeof output === 'string' ? JSON.parse(output) : output);
}

export function createTripWorker(fetcher: typeof fetch = fetch) {
  return { async scheduled(_controller: unknown, env: Env) {
    const catalogue = env.ACTIVITY_CATALOGUE?.getByName('acmi');
    const response = await catalogue?.fetch(new Request('https://activity-catalogue.internal/refresh', { method: 'POST' }));
    if (!response?.ok) throw new Error('The ACMI catalogue refresh failed');
  }, async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const ai = env.INTENT_MODE === 'workers-ai' ? env.AI : undefined;

    if (path === '/api/activity-discovery') {
      if (request.method !== 'GET') return method('GET');
      const date = new URL(request.url).searchParams.get('date') ?? '';
      const query = new URL('https://activity-catalogue.internal/query');
      query.searchParams.set('date', date);
      try {
        const catalogue = env.ACTIVITY_CATALOGUE?.getByName('acmi');
        if (catalogue) return await catalogue.fetch(new Request(query));
      } catch { /* The catalogue may be unavailable while storage is recovering. */ }
      return json({ status: 'unavailable' }, 503);
    }

    if (path === '/api/intent/outbound') {
      if (request.method !== 'POST') return method('POST');
      if (!ai) return json({ hint: null });
      if (!header(request)) return json({ error: 'expected_json' }, 415);
      let text: string | null;
      try { text = readModelInput(await readJson(request, 4096)); }
      catch (error) { return json({ error: 'invalid_intent_input' }, error instanceof RangeError ? 413 : 400); }
      if (!text) return json({ error: 'invalid_intent_input' }, 400);
      try {
        const result = await ai.run(modelId, {
          messages: [{ role: 'system', content: `${modelInstructions}\n结构：${JSON.stringify(hintSchema)}` }, { role: 'user', content: text }],
          response_format: { type: 'json_object' },
          chat_template_kwargs: { enable_thinking: false },
          stream: false, temperature: 0, max_completion_tokens: 140,
        });
        return json({ hint: decodeModelOutput(result) });
      } catch { return json({ hint: null }); }
    }

    if (path === '/api/routing' || path === '/api/routes/query') {
      if (path === '/api/routing' && request.method !== 'GET') return method('GET');
      if (path === '/api/routes/query' && request.method !== 'POST') return method('POST');
      let routing: ReturnType<typeof routeConfig>;
      try { routing = routeConfig(env, fetcher); }
      catch { return json({ status: 'unavailable', reason: 'provider_error' }, 503); }
      if (path === '/api/routing') {
        const { mode, source, modes, attribution } = routing;
        return json({ mode, source, modes, attribution, intentMode: ai ? 'workers-ai' : 'rules' });
      }
      if (!routing.provider) return json({ status: 'unavailable', reason: 'not_covered' });
      if (!header(request)) return json({ error: 'expected_json' }, 415);
      let query;
      try { query = readRouteQuery(await readJson(request, 4096)); }
      catch (error) { return json({ error: 'invalid_route_query' }, error instanceof RangeError ? 413 : 400); }
      return query ? json(await routing.provider.lookup(query)) : json({ error: 'invalid_route_query' }, 400);
    }
    if (path.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  } };
}

export default createTripWorker();
