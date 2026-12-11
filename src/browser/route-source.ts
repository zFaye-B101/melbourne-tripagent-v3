import type { RouteProvider, RouteReply, TravelMode } from '../contracts.ts';
import { readOutboundHint } from '../outbound-model.ts';
import type { OutboundModel } from '../outbound-model.ts';

type Settings = { model?: OutboundModel; attribution?: string };
export type BrowserRouting = Settings & ({ mode: 'replay' } | {
  mode: 'schedule'; provider: RouteProvider; modes: readonly Exclude<TravelMode, 'walk'>[]; source?: 'transitous' | 'otp';
});

const interpret: OutboundModel = async (text) => {
  try {
    const reply = await fetch('/api/intent/outbound', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(16_000),
    });
    if (!reply.ok) return null;
    return readOutboundHint((await reply.json()).hint);
  } catch { return null; }
};

export async function loadBrowserRouting(): Promise<BrowserRouting> {
  const response = await fetch('/api/routing');
  if (!response.ok) throw new Error('Could not load routing mode');
  const info = await response.json();
  const model = info.intentMode === 'workers-ai' ? interpret : undefined;
  if (info.mode === 'replay') return { mode: 'replay', model };
  if (info.mode !== 'schedule') throw new Error('Missing routing mode');
  const modes = (['train', 'tram', 'bus'] as const).filter((mode) =>
    Array.isArray(info.modes) ? info.modes.includes(mode) : info.serviceDates?.[mode]?.length);
  if (!modes.length) throw new Error('Missing transit modes');
  const source = info.source === 'transitous' || info.source === 'otp' ? info.source : undefined;
  const attribution = info.attribution === 'https://transitous.org/sources/' ? info.attribution : undefined;
  return { mode: 'schedule', modes, model, source, attribution, provider: { async lookup(query): Promise<RouteReply> {
    try {
      const reply = await fetch('/api/routes/query', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query), signal: AbortSignal.timeout(18_000),
      });
      if (!reply.ok) return { status: 'unavailable', reason: 'provider_error' };
      const result: RouteReply = await reply.json();
      if (result.status === 'available' && ['schedule', 'realtime'].includes(result.evidence?.kind) && Array.isArray(result.routes)) return result;
      if (result.status === 'unavailable' && result.reason === 'not_covered') return result;
    } catch { /* A server failure is different from no qualifying service. */ }
    return { status: 'unavailable', reason: 'provider_error' };
  } } };
}
