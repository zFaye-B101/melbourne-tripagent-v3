import type { ActivityAdditionProposal } from '../activity-addition.ts';
import { previewAcmiDay } from '../activity-addition.ts';
import { acmiTimeZone, activityVisitMinutes, fetchDiscoveredActivities } from '../activity-discovery.ts';
import type { DiscoveryResult } from '../activity-discovery.ts';
import type { openPlannerSession } from '../browser-session.ts';
import type { ItineraryConnection, TripPlan } from '../contracts.ts';
import { verifiedFare } from '../fares.ts';
import { initialOfferKey } from '../initial-planner.ts';
import { routeLocalDate } from '../outbound-adjustment.ts';
import { money } from '../slot-conversation.ts';
import { transitClock, transitLegText, tripDurationText } from '../transit-text.ts';

type Hooks = {
  planner(): ReturnType<typeof openPlannerSession>;
  perform(work: () => void | Promise<void>): Promise<void>;
  closeChatReview(): void;
  refreshTrip(): void;
  reloadTrip(): void;
  saveNewTrip(plan: TripPlan): void;
};

type PendingActivity = { kind: 'addition'; id: string }
  | { kind: 'new_trip'; date: string; activityId: string; offer: string };

const issues = {
  date_outside_trip: '当前行程没有这一天。请选择包含该日期的行程。',
  invalid_day: '这一天的时间安排暂无法核对。',
  already_added: '这项活动已在当天行程里。',
  source_unavailable: '暂时无法核实活动资料，请稍后重试。',
  activity_unavailable: '这项活动今天的资料已变化。请重新查询。',
  connections_unverified: '暂时无法核实接驳，无法给出可保存的安排。',
  no_slot: `没有能安排 ${activityVisitMinutes} 分钟参观并接上原行程的空档。`,
  stale_revision: '行程已更新，请按现在的安排重新预览。',
  superseded: '预览已被后续操作替代，请重新选择。',
};

function describeConnection(connection: ItineraryConnection) {
  const ends = `${connection.from.label} → ${connection.to.label}`;
  if (connection.kind === 'same_venue') return `${ends} · 同一场馆`;
  const { candidate } = connection;
  const clock = transitClock(candidate.route.arrival, acmiTimeZone);
  const fare = verifiedFare(candidate.route.fare);
  const cost = fare ? money(fare) : candidate.route.modes.every((mode) => mode === 'walk') ? '步行免费' : '交通票价待核实';
  const details = transitLegText(candidate.route, acmiTimeZone);
  return [`${ends} · ${tripDurationText(candidate.totalMinutes)} · ${clock} 到 · ${cost}`, details].filter(Boolean).join('\n');
}

function describeProposal(proposal: ActivityAdditionProposal) {
  const { item, listing, next, replacedConnection, connections } = proposal;
  const timing = `${transitClock(item.startsAt, acmiTimeZone)}–${transitClock(item.endsAt, acmiTimeZone)}`;
  return [
    `拟加入 ${listing.title} · ${proposal.date} ${timing} · ${listing.venueName}`,
    `新增门票 ${money(listing.fare)} · 预计参观 ${activityVisitMinutes} 分钟`,
    ...(next ? [`接续 ${next.label}，原定 ${transitClock(next.startsAt, acmiTimeZone)} 开始`] : ['安排在原行程最后一项之后']),
    ...(replacedConnection ? [`原接驳 ${describeConnection(replacedConnection)}`] : []),
    ...connections.map(describeConnection),
  ].join('\n');
}

function describeNewDay(plan: TripPlan) {
  const day = plan.itinerary![0];
  const activity = day.items[0];
  const time = (instant: string) => transitClock(instant, acmiTimeZone);
  return [
    `拟新建 ${day.date} 的 ACMI 行程`,
    `${time(plan.outbound.readyAt)} 联邦广场集合 · 预计步行至 ACMI，${time(plan.outbound.route.arrival)} 到`,
    `${time(activity.startsAt)}–${time(activity.endsAt)} · ${activity.label} · 门票 ${money(activity.fare)}`,
  ].join('\n');
}

export function mountActivityDiscovery(hooks: Hooks) {
  const section = document.querySelector<HTMLElement>('#activity-discovery')!;
  const controls = document.querySelector<HTMLFieldSetElement>('#activity-controls')!;
  const form = document.querySelector<HTMLFormElement>('#activity-search')!;
  const date = document.querySelector<HTMLInputElement>('#activity-date')!;
  const status = document.querySelector<HTMLParagraphElement>('#activity-status')!;
  const results = document.querySelector<HTMLUListElement>('#activity-results')!;
  const preview = document.querySelector<HTMLPreElement>('#activity-preview')!;
  const review = document.querySelector<HTMLDivElement>('#activity-review')!;
  const confirm = document.querySelector<HTMLButtonElement>('#confirm-activity')!;
  const cancel = document.querySelector<HTMLButtonElement>('#cancel-activity')!;
  let activeQuery: { date: string; result: DiscoveryResult } | null = null;
  let pending: PendingActivity | null = null;

  function closeReview() {
    pending = null;
    review.hidden = true;
  }

  function discardPreview() {
    if (!pending) return;
    if (pending.kind === 'addition') hooks.planner().activityAddition.cancel(pending.id);
    closeReview();
    preview.textContent = '';
  }

  function renderResults() {
    results.replaceChildren();
    if (!activeQuery) { status.textContent = ''; return; }
    const query = activeQuery;
    const result = query.result;
    if (result.status !== 'available' && result.status !== 'closed') {
      status.textContent = result.status === 'unavailable' ? '暂时无法核实 ACMI 的活动，请稍后重试。' : '请选择今天或之后的日期。';
      return;
    }
    const verified = routeLocalDate(Date.parse(result.checkedAt), acmiTimeZone);
    const freshness = `ACMI 官网 · ${verified} 核实${result.updateFailed ? ' · 最近一次更新失败' : ''}`;
    if (result.status === 'closed') { status.textContent = `ACMI 当天闭馆。${freshness}`; return; }
    const day = hooks.planner().readPlan().itinerary?.find((entry) => entry.date === query.date);
    status.textContent = result.listings.length
      ? `${freshness}${day ? '' : ' · 可从展出新建当天行程'}`
      : `这一天没有已核实的免费展览。${freshness}`;
    const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    for (const activity of result.listings) {
      const entry = document.createElement('li');
      const link = document.createElement('a');
      link.href = activity.sourceUrl;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = activity.title;
      const summary = document.createElement('span');
      summary.textContent = ` · ${clock(activity.opensAtMinute)}–${clock(activity.closesAtMinute)} · ${money(activity.fare)} · `;
      const button = document.createElement('button');
      button.type = 'button';
      const exists = day?.items.some((item) => item.activityId === activity.id || item.sourceUrl === activity.sourceUrl);
      button.disabled = !!exists;
      button.textContent = exists ? '已在行程中' : day ? '预览加入' : '预览新建当天行程';
      button.addEventListener('click', () => { void hooks.perform(async () => {
        discardPreview();
        if (!day) {
          const result = await previewAcmiDay(query.date, activity.id);
          if (result.status !== 'ready') { preview.textContent = issues[result.status]; return; }
          hooks.planner().discardItineraryPreview();
          pending = { kind: 'new_trip', date: query.date, activityId: activity.id, offer: initialOfferKey(result.plan) };
          hooks.closeChatReview();
          preview.textContent = describeNewDay(result.plan);
          confirm.textContent = '确认保存当天行程';
          cancel.textContent = '取消新建';
          review.hidden = false;
          return;
        }
        const response = await hooks.planner().activityAddition.preview(query.date, activity.id);
        if (response.status !== 'proposed') { preview.textContent = issues[response.status]; return; }
        pending = { kind: 'addition', id: response.proposal.id };
        hooks.closeChatReview();
        preview.textContent = describeProposal(response.proposal);
        confirm.textContent = '确认加入行程';
        cancel.textContent = '取消加入';
        review.hidden = false;
      }); });
      entry.append(link, summary, button);
      results.append(entry);
    }
  }

  date.addEventListener('change', () => {
    discardPreview();
    activeQuery = null;
    preview.textContent = '';
    renderResults();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void hooks.perform(async () => {
      discardPreview();
      preview.textContent = '';
      const selectedDate = date.value;
      activeQuery = { date: selectedDate, result: await fetchDiscoveredActivities(selectedDate) };
      renderResults();
    });
  });
  confirm.addEventListener('click', () => { void hooks.perform(async () => {
    if (!pending) return;
    if (pending.kind === 'new_trip') {
      const proposal = pending;
      const check = await previewAcmiDay(proposal.date, proposal.activityId);
      if (check.status === 'source_unavailable' || check.status === 'connections_unverified') {
        preview.textContent = issues[check.status];
        return;
      }
      if (check.status !== 'ready' || initialOfferKey(check.plan) !== proposal.offer) {
        closeReview();
        preview.textContent = '活动或步行安排已变化，请重新预览。';
        return;
      }
      hooks.saveNewTrip(check.plan);
      preview.textContent = '已保存当天行程。';
      return;
    }
    const result = await hooks.planner().activityAddition.confirm(pending.id);
    if (result.status === 'temporarily_unverified' || result.status === 'storage_error') {
      preview.textContent += '\n暂时无法保存，可以重试或取消。';
      return;
    }
    closeReview();
    if (result.status === 'saved') {
      hooks.refreshTrip();
      renderResults();
      preview.textContent = `已加入行程 · v${result.plan.revision}。`;
    } else {
      if (result.status === 'stale_revision') hooks.reloadTrip();
      preview.textContent = '活动、路线或行程已变化，请重新预览。';
    }
  }); });
  cancel.addEventListener('click', () => {
    const wasNew = pending?.kind === 'new_trip';
    discardPreview();
    preview.textContent = wasNew ? '已取消新建。' : '已取消加入。';
  });

  return {
    controls, discardPreview,
    setPlanning(value: boolean) { section.hidden = value; },
    setTrip(plan: TripPlan) {
      closeReview();
      activeQuery = null;
      preview.textContent = '';
      const today = routeLocalDate(Date.now(), acmiTimeZone);
      date.min = today;
      const day = plan.itinerary?.at(-1)?.date;
      date.value = day && day >= today ? day : today;
      renderResults();
    },
    refresh: renderResults,
  };
}
