import { acmiVenueId, fedSquareId, stateLibraryId } from './fixtures/acmi-activities.ts';
import { stPaulsId } from './fixtures/cbd-planning.ts';
import walkCapture from './fixtures/cbd-walk-2026-12-10.json' with { type: 'json' };
import { riverlandId } from './fixtures/fed-square-meals.ts';
import { ngvVenueId } from './fixtures/ngv-activities.ts';

export const marketOrigin = {
  id: 'queen-victoria-market-information-office', label: 'Queen Victoria Market',
  aliases: ['维多利亚女王市场', '维妈市场', '维多利亚市场', 'QVM'],
};

export const routePins: Record<string, { latitude: number; longitude: number }> = {
  'flinders-street-station': { latitude: -37.8183, longitude: 144.9671 },
  'frankston-waterfront-reserve': { latitude: -38.1471423, longitude: 145.1163121 },
  [marketOrigin.id]: { latitude: -37.80731, longitude: 144.9578 },
};
for (const { originId, destinationId, requested } of walkCapture.legs) {
  for (const [id, [longitude, latitude]] of [[originId, requested[0]], [destinationId, requested[1]]] as const) {
    routePins[id] ??= { latitude, longitude };
  }
}

const names = new Map<string, readonly string[]>([
  ['flinders-street-station', ['Flinders Street 站', 'Flinders Street Station', '弗林德斯街站']],
  ['frankston-waterfront-reserve', ['Frankston Waterfront', 'Frankston', '弗兰克斯顿海滨']],
  [marketOrigin.id, [marketOrigin.label, ...marketOrigin.aliases]],
  [acmiVenueId, ['ACMI', '澳大利亚动态影像中心']],
  [ngvVenueId, ['NGV Australia', 'NGV', '伊恩·波特中心']],
  [fedSquareId, ['联邦广场', 'Fed Square', 'Federation Square']],
  [stPaulsId, ['圣保罗座堂', '圣保罗大教堂']],
  [stateLibraryId, ['维州州立图书馆', 'State Library Victoria', '州立图书馆']],
  [riverlandId, ['Riverland Bar', 'Riverland']],
]);

export function routePlaceNames(id: string): readonly string[] {
  return names.get(id) ?? [];
}
