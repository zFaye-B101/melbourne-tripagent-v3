import { browserCityRoutes, openPlannerSession } from '../browser-session.ts';
import { openBrowserState, temporaryBrowserStorage } from '../browser-state.ts';
import type { SavedTrip } from '../browser-state.ts';
import { mealWeekendSample } from '../fixtures/fed-square-meals.ts';
import { cbdInitialPlanner, cbdPlanningCatalogue, cbdProfile, cbdVerifiedAt } from '../fixtures/cbd-planning.ts';
import { createInitialConversation } from '../initial-conversation.ts';
import { createInitialPlanner } from '../initial-planner.ts';
import type { TripContext } from '../meal-preferences.ts';
import { marketOrigin, routePlaceNames } from '../melbourne-places.ts';
import { isNewTripRequest } from '../plan-brief.ts';
import { isLongTermMealBudget } from '../preference-conversation.ts';
import { transitClock } from '../transit-text.ts';
import { mountActivityDiscovery } from './activity-discovery-view.ts';
import { loadBrowserRouting } from './route-source.ts';

const contexts = {
  'solo-weekend': { city: 'melbourne', trip: 'local_weekend', company: 'solo' },
  'guest-weekend': { city: 'melbourne', trip: 'local_weekend', company: 'with_guests' },
  'solo-visit': { city: 'melbourne', trip: 'short_stay', company: 'solo' },
} as const satisfies Record<string, TripContext>;
const name = (context: TripContext) => `${context.company === 'solo' ? '独自' : context.company === 'with_guests' ? '有同行人' : ''}${context.trip === 'local_weekend' ? '周末出游' : '短住旅行'}`;

const savedTrips = document.querySelector<HTMLSelectElement>('#saved-trips')!;
const newContext = document.querySelector<HTMLSelectElement>('#trip-context')!;
const newTrip = document.querySelector<HTMLButtonElement>('#new-trip')!;
const planFromRequest = document.querySelector<HTMLButtonElement>('#plan-from-request')!;
const undoTripChange = document.querySelector<HTMLButtonElement>('#undo-trip-change')!;
const toggle = document.querySelector<HTMLButtonElement>('#memory-toggle')!;
const form = document.querySelector<HTMLFormElement>('#message-form')!;
const input = document.querySelector<HTMLInputElement>('#message')!;
const sendButton = document.querySelector<HTMLButtonElement>('#send')!;
const answer = document.querySelector<HTMLPreElement>('#answer')!;
const itinerary = document.querySelector<HTMLParagraphElement>('#itinerary')!;
const savedDeparture = document.querySelector<HTMLParagraphElement>('#saved-departure')!;
const routeStatus = document.querySelector<HTMLParagraphElement>('#routing-status')!;
const actions = document.querySelector<HTMLDivElement>('#review-actions')!;
const presets = [...document.querySelectorAll<HTMLButtonElement>('button[data-message]')];
const undoRequest = /^撤销(?:上次|上一次|最近一次)(?:已保存的?)?(?:行程)?修改[。！!]?$/;

async function runBrowserDemo() {
  const routing = await loadBrowserRouting();
  const live = routing.mode === 'schedule';
  const schedule = live ? routing.provider : undefined;
  const transitLabels = { train: '火车', tram: '电车', bus: '公交' };
  routeStatus.textContent = live
    ? `路线：${routing.source === 'transitous' ? 'Transitous 云端' : routing.source === 'otp' ? '云端 OTP' : '本机服务'}提供${routing.modes.map((mode) => transitLabels[mode]).join('、')}时刻；活动、菜单和已核实的步行路径使用记录。`
    : '路线：使用先前核实的回放记录。';
  document.querySelector('#intent-status')!.textContent = routing.model
    ? '对话：规则优先；必要时由云模型理解去程改时或查询意图。'
    : '对话：使用本地规则。';
  document.querySelector<HTMLElement>('#model-example')!.hidden = !routing.model || !live;
  const attribution = document.querySelector<HTMLAnchorElement>('#route-attribution')!;
  if (routing.attribution) { attribution.href = routing.attribution; attribution.hidden = false; }
  const guest = new URLSearchParams(location.search).get('guest') === '1';
  const browser = openBrowserState(guest ? temporaryBrowserStorage() : localStorage);
  if (guest) {
    document.querySelector('#storage-status')!.textContent = '临时访客体验：与本机已保存的行程及偏好分开，刷新会清除此访客的体验进度。';
    const link = document.querySelector<HTMLAnchorElement>('#guest-link')!;
    link.href = '/';
    link.textContent = '返回本机浏览器体验';
  }
  let planner: ReturnType<typeof openPlannerSession>;
  let chosen: SavedTrip;
  let intake: ReturnType<typeof createInitialConversation> | null = null;
  let working = false;
  let memoryEnabled = true;
  const discovery = mountActivityDiscovery({
    planner: () => planner,
    perform,
    closeChatReview: () => actions.replaceChildren(),
    refreshTrip: refresh,
    reloadTrip() {
      const latest = browser.readTrips().trips.find(({ plan }) => plan.id === chosen.plan.id);
      if (latest) switchTo(latest);
    },
    saveNewTrip(plan) {
      switchTo(browser.newTrip(plan, contexts[newContext.value as keyof typeof contexts]));
    },
  });

  function demoPlan() {
    const sample = mealWeekendSample();
    if (live) {
      // In this new demo the user's original wording was "about 90 minutes".
      // Existing stored trips keep whichever constraints were already saved.
      sample.constraints.preferredOutboundMinutes = sample.constraints.maxOutboundMinutes;
      delete sample.constraints.maxOutboundMinutes;
      // The public demo permits public transport options. Saved trips retain
      // the transport modes the user already confirmed.
      if (routing.source === 'transitous') sample.constraints.allowedModes = ['walk', ...routing.modes];
    }
    return sample;
  }

  async function onBrowserStorage<T>(work: () => T | Promise<T>): Promise<T> {
    return navigator.locks ? await navigator.locks.request(`tripagent-v3-${browser.profileId}`, work) : await work();
  }

  function refresh() {
    const directory = browser.readTrips();
    const plan = planner.readPlan();
    savedTrips.replaceChildren(...directory.trips.map((trip, index) => new Option(`${index + 1}. ${name(trip.context)} · v${trip.plan.revision}`, trip.plan.id)));
    savedTrips.value = plan.id;
    const schedule = plan.itinerary?.map((day) => {
      const items = day.items.filter(({ kind }) => kind !== 'other').map(({ label, startsAt }) =>
        `${transitClock(startsAt, plan.constraints.timeZone)} ${label}`);
      return `${day.date} · ${items.join(' → ')}`;
    }).join('；');
    const saved = directory.trips.find((trip) => trip.plan.id === plan.id);
    const context = saved?.context ?? chosen.context;
    itinerary.textContent = `${name(context)}｜${guest ? '本次访客行程' : '已保存行程'} v${plan.revision}｜${schedule ?? ''}`;
    undoTripChange.hidden = !!intake || !saved?.previousPlan || saved.plan.revision !== plan.revision;
    const { timeZone, destinationId } = plan.constraints;
    const { readyAt, route, evidence } = plan.outbound;
    const source = evidence.kind === 'schedule' ? '计划时刻' : evidence.kind === 'realtime' ? '含实时信息' :
      evidence.kind === 'walking_snapshot' ? '步行记录' : '演示记录';
    savedDeparture.textContent = `已保存去程：${transitClock(readyAt, timeZone)} 准备出发，预计 ${transitClock(route.arrival, timeZone)} 到 ${routePlaceNames(destinationId)[0] ?? '首站'}（${source}）。`;
    memoryEnabled = browser.memory.read().enabled;
    toggle.textContent = memoryEnabled ? '关闭长期记忆' : '开启长期记忆';
  }

  function switchTo(trip: SavedTrip) {
    discovery.discardPreview();
    chosen = trip;
    planner = openPlannerSession(browser, trip, schedule, routing.model);
    intake = null;
    discovery.setPlanning(false);
    discovery.setTrip(trip.plan);
    actions.replaceChildren();
    answer.textContent = '可以查路线或替换午餐。长期偏好会先预览，再等你确认。';
    refresh();
  }

  function undoSavedChange() {
    const plan = planner.readPlan();
    const result = browser.undoLastChange(plan.id, plan.revision);
    if (result.status === 'restored') {
      switchTo(result.trip);
      answer.textContent = `已撤销上次修改。恢复的行程已保存为 v${result.trip.plan.revision}。`;
    } else if (result.status === 'stale_revision') {
      const latest = browser.readTrips().trips.find(({ plan: saved }) => saved.id === plan.id);
      if (latest) switchTo(latest);
      answer.textContent = '这份行程已在其他页面更新。请先查看最新内容，再决定是否撤销。';
    } else {
      answer.textContent = result.status === 'nothing_to_undo' ? '当前行程没有可撤销的修改。' : '撤销未能保存，请重试。';
    }
  }

  function buttons(items: readonly { label: string; command: string }[]) {
    const options = items.map(({ label, command }) => {
      const control = document.createElement('button');
      control.textContent = label;
      control.addEventListener('click', () => { void submit(command); });
      return control;
    });
    actions.replaceChildren(...options);
  }

  function startIntake() {
    // Start a fresh dialogue so the previous trip's unconfirmed edits cannot be accidentally applied later.
    discovery.discardPreview();
    discovery.setPlanning(true);
    const latest = browser.readTrips().trips.find(({ plan }) => plan.id === chosen.plan.id);
    if (latest) chosen = latest;
    planner = openPlannerSession(browser, chosen, schedule, routing.model);
    const profile = live ? { ...cbdProfile, origins: [...cbdProfile.origins, marketOrigin] } : cbdProfile;
    const build = live ? createInitialPlanner(cbdPlanningCatalogue(), browserCityRoutes(schedule), () => Date.parse(cbdVerifiedAt)) : cbdInitialPlanner();
    intake = createInitialConversation(profile, build, browser.newTrip, () => {
      try { return browser.memory.read(); } catch { return undefined; }
    });
    undoTripChange.hidden = true;
    answer.textContent = '想怎么安排这趟墨尔本旅行？可以用自己的话说，例如「周末玩两天，带长辈」。';
    buttons([{ label: '返回已保存行程', command: '退出新规划' }]);
  }

  async function perform(work: () => void | Promise<void>) {
    if (working) return;
    working = true;
    const controls = [savedTrips, sendButton, input, newTrip, planFromRequest, undoTripChange, toggle, discovery.controls, ...presets];
    for (const control of controls) control.disabled = true;
    try { await onBrowserStorage(work); }
    catch { answer.textContent = '本次操作无法完成。浏览器资料可能不可读，请刷新后重试。'; }
    finally {
      for (const control of controls) control.disabled = false;
      working = false;
    }
  }

  async function submit(raw: string) {
    const text = raw.trim();
    if (!text) return;
    await perform(async () => {
      discovery.discardPreview();
      if (!intake && undoRequest.test(text)) {
        undoSavedChange();
        return;
      }
      if (!intake && isNewTripRequest(text)) startIntake();
      const preferenceCommand = isLongTermMealBudget(text) || /^(?:查看|开启|关闭|确认|取消|删除第|修改第).{0,12}记忆/.test(text);
      const reply = intake && !preferenceCommand ? await intake.handleUserText(text) : await planner.handleUserText(text);
      if (reply.kind === 'initial_saved' && reply.saved) switchTo(reply.saved);
      if (reply.kind === 'intake_cancelled') {
        intake = null;
        discovery.setPlanning(false);
      }
      answer.textContent = reply.message;
      if ('memoryProposal' in reply && reply.memoryProposal) {
        const verb = reply.memoryProposal.action === 'save_budget' ? '保存' : '删除';
        buttons([{ label: `确认${verb}记忆`, command: `确认${verb}记忆` }, { label: '取消记忆修改', command: '取消记忆修改' }]);
      } else if (reply.kind === 'preview') {
        buttons([{ label: '确认保存行程', command: '确认保存' }, { label: '取消行程修改', command: '取消修改' }]);
      } else if (reply.kind === 'brief_preview') {
        buttons([{ label: '确认生成行程', command: '确认生成行程' }, { label: '返回已保存行程', command: '退出新规划' }]);
      } else if (reply.kind === 'initial_preview') {
        buttons([{ label: '确认保存新行程', command: '确认保存新行程' }, { label: '返回已保存行程', command: '退出新规划' }]);
      } else if (intake) {
        buttons([{ label: '返回已保存行程', command: '退出新规划' }]);
      } else if (reply.kind !== 'recheck_required' || !reply.message.includes('预览仍在')) actions.replaceChildren();
      refresh();
      discovery.refresh();
    });
  }

  const directory = browser.readTrips();
  browser.memory.read();
  switchTo(directory.trips.find(({ plan }) => plan.id === directory.activeId) ?? browser.newTrip(demoPlan(), contexts['solo-weekend']));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value;
    input.value = '';
    void submit(text);
  });
  for (const button of presets) button.addEventListener('click', () => { void submit(button.dataset.message ?? ''); });
  toggle.addEventListener('click', () => { void submit(memoryEnabled ? '关闭长期记忆' : '开启长期记忆'); });
  undoTripChange.addEventListener('click', () => { void submit('撤销上次修改'); });
  planFromRequest.addEventListener('click', () => { void perform(startIntake); });
  newTrip.addEventListener('click', () => { void perform(() => switchTo(browser.newTrip(demoPlan(), contexts[newContext.value as keyof typeof contexts]))); });
  savedTrips.addEventListener('change', () => {
    void perform(() => {
      const trip = browser.selectTrip(savedTrips.value);
      if (trip) switchTo(trip);
    });
  });
  for (const control of [savedTrips, newTrip, planFromRequest, undoTripChange, toggle, input, sendButton, discovery.controls, ...presets]) control.disabled = false;
}

void runBrowserDemo().catch(() => {
  answer.textContent = '本地演示未能加载。请确认演示服务可访问，且浏览器允许本地存储，再刷新重试。';
});
