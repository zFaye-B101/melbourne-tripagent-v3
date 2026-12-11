import assert from 'node:assert/strict';
import test from 'node:test';
import { onServiceDate } from './clock-text.ts';
import type { Evidence, Route, RouteProvider, TripPlan } from './contracts.ts';
import { createOutboundConversation } from './conversation.ts';
import { frankstonPlan, frankstonReplay, frankstonStarts } from './fixtures/frankston.ts';
import { createOutboundAdjustment } from './outbound-adjustment.ts';
import { createReplayProvider } from './replay-provider.ts';

function beachDay(provider: RouteProvider = frankstonReplay({ interruptOriginal: true })) {
  const engine = createOutboundAdjustment(frankstonPlan(), provider);
  const chat = createOutboundConversation(engine, {
    destinationNames: ['Frankston Waterfront', 'Frankston'], comparisonStarts: Object.values(frankstonStarts),
  });
  return { engine, say: chat.handleUserText };
}

test('comparison, ambiguous choice, time clarification and explicit save are separate turns', async () => {
  const { engine, say } = beachDay();
  const list = await say('保留 Frankston，查别的出发时段');
  assert.equal(list.kind, 'lookup');
  assert.deepEqual(list.choices?.map((choice) => choice.candidate.totalMinutes), [89, 89]);
  assert.equal(engine.review.pending(), null);
  assert.equal((await say('就选这个')).kind, 'choose');
  assert.equal(engine.review.pending(), null);

  const preview = await say('那就上午九点吧');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.proposal?.after.route.id, 'f-0907');
  assert.equal(preview.proposal?.fareChange.status, 'unknown');
  assert.match(preview.message, /10:30.*09:00.*10:29/);
  assert.match(preview.message, /午餐/);
  assert.deepEqual(engine.readPlan(), frankstonPlan());

  for (const text of ['可以', '确认保存？', '如果我说「确认保存」会怎样？', '我还没确认保存', '先别保存']) {
    assert.equal((await say(text)).kind, 'awaiting_confirmation');
    assert.equal(engine.readPlan().revision, 1);
  }
  const saved = await say('确认保存！');
  assert.equal(saved.kind, 'saved');
  assert.equal(saved.revision, 2);
  assert.equal(engine.readPlan().outbound.route.id, 'f-0907');
  assert.deepEqual(engine.readPlan().retainedItems, frankstonPlan().retainedItems);
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.equal(engine.readPlan().revision, 2);
});

test('one visible candidate can be selected without restating its time or implicitly saving', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('看看０９：００是不是可行，先别改行程')).choices?.length, 1);
  const preview = await say('就用这条');
  assert.equal(preview.kind, 'preview');
  assert.equal(engine.readPlan().revision, 1);
  assert.equal((await say('取消这次修改')).kind, 'cancelled');
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.deepEqual(engine.readPlan(), frankstonPlan());
});

test('a direct change combined with save wording still requires a displayed preview and a new turn', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('请保存这份方案')).kind, 'no_proposal');
  const preview = await say('帮我调到中午十二点，午餐别动，然后保存');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.proposal?.after.route.id, 'f-1204');
  assert.deepEqual(engine.readPlan(), frankstonPlan());
  assert.equal((await say('确认保存这份方案')).kind, 'saved');
});

test('new read-only exploration disarms an older preview; choices refer to the new results', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('改到九点')).kind, 'preview');
  const newer = await say('再看看12点，只查一下');
  assert.equal(newer.kind, 'lookup');
  assert.equal(engine.review.pending(), null);
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  const preview = await say('用第一个');
  assert.equal(preview.kind, 'preview');
  assert.equal(preview.proposal?.after.route.id, 'f-1204');
  assert.equal(engine.readPlan().revision, 1);
});

test('a bare time is a lookup unless a preceding clarification asked for a change', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('9点出发吧')).kind, 'lookup');
  assert.equal(engine.review.pending(), null);
  assert.equal((await say('我想改下出发时间')).kind, 'clarify');
  assert.equal((await say('中午12点出发吧')).kind, 'preview');
  assert.equal(engine.readPlan().revision, 1);
});

test('an unrelated change or arrival deadline is not silently interpreted as a departure request', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('改到上午9点')).kind, 'preview');
  for (const text of [
    '上午9点出发，午餐也改到12点', '明天上午9点能不能去', '帮我查9点前能到吗',
    '保留另一个地方，查别的出发时间', '帮我查9点，同时换个地点',
  ]) assert.equal((await say(text)).kind, 'unsupported', text);
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.deepEqual(engine.readPlan(), frankstonPlan());
});

test('a range or approximate time is clarified; a relative read finds the earlier candidate', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('查下九点到十二点')).kind, 'clarify');
  assert.equal((await say('帮我查九点左右')).kind, 'clarify');
  assert.equal((await say('不要选第一个')).kind, 'clarify');
  const earlier = await say('我先看看早一点出发的方案');
  assert.deepEqual(earlier.choices?.map((choice) => choice.candidate.route.id), ['f-0907']);
  assert.equal(engine.review.pending(), null);
});

test('missing coverage is reported and cannot reuse a previously shown candidate', async () => {
  const { engine, say } = beachDay();
  assert.equal((await say('先查下九点')).choices?.length, 1);
  const unknown = await say('查10点45分');
  assert.equal(unknown.windows?.[0].status, 'unverified');
  assert.match(unknown.message, /待核实/);
  assert.equal((await say('就选这个')).kind, 'lookup');
  assert.equal(engine.review.pending(), null);
  assert.equal(engine.readPlan().revision, 1);
});

test('another trip, different wording, tram travel and a 42-minute bound use the same dialogue', async () => {
  const date = '2027-06-18';
  const at = (time: string) => `${date}T${time}:00+10:00`;
  const route = (id: string, departure: string, arrival: string, minorUnits: number): Route => ({
    id, departure: at(departure), arrival: at(arrival), modes: ['tram', 'walk'],
    fare: { minorUnits, currency: 'AUD', basis: 'one adult, outbound only' },
  });
  const scope = { originId: 'test-west-square', destinationId: 'test-marsh-boardwalk', serviceDate: date, timeZone: 'Australia/Melbourne' };
  const evidence: Evidence = { serviceDate: date, source: '独立合成数据', kind: 'synthetic', checkedAt: '2026-12-10' };
  const original: TripPlan = {
    id: 'dialogue-holdout', revision: 4,
    constraints: { ...scope, allowedModes: ['tram', 'walk'], maxOutboundMinutes: 42, arriveBy: { time: at('08:30'), protects: 'guided-entry' } },
    outbound: { readyAt: at('07:45'), evidence, route: route('original', '07:50', '08:24', 380) },
    retainedItems: [{ id: 'guided-entry', label: '预约导览（合成）', startsAt: at('08:35') }],
  };
  const replay = createReplayProvider([
    { query: { ...scope, readyAt: at('07:20') }, reply: { status: 'available', evidence, routes: [
      route('fits', '07:38', '08:02', 420), route('too-long', '07:38', '08:03', 420),
    ] } },
    { query: { ...scope, readyAt: at('08:00') }, reply: { status: 'available', evidence, routes: [route('misses-entry', '08:05', '08:34', 420)] } },
  ]);
  const engine = createOutboundAdjustment(original, replay);
  const { handleUserText: say } = createOutboundConversation(engine, { destinationNames: ['湿地步道（合成）'] });
  const list = await say('对比一下早上七点二十分和八点，其他安排照旧');
  assert.equal(list.choices?.[0].candidate.totalMinutes, 42);
  assert.deepEqual(list.windows?.map((window) => window.rejected[0]?.reasons), [['time_limit_exceeded'], ['arrival_deadline_missed']]);
  const proposed = await say('按第一项走');
  assert.equal(proposed.kind, 'preview');
  assert.equal(proposed.proposal?.fareChange.status, 'comparable');
  assert.equal(engine.readPlan().revision, 4);
  assert.equal((await say('保存这个方案')).kind, 'saved');
  assert.equal(engine.readPlan().outbound.route.id, 'fits');
  assert.deepEqual(engine.readPlan().retainedItems, original.retainedItems);
});

test('a confirmation sent while the preview is still loading is not queued', async () => {
  const paused = Promise.withResolvers<void>();
  const base = frankstonReplay();
  const { engine, say } = beachDay({ async lookup(query) {
    await paused.promise;
    return base.lookup(query);
  } });
  const loading = say('改到九点');
  assert.equal((await say('确认保存')).kind, 'busy');
  paused.resolve();
  assert.equal((await loading).kind, 'preview');
  assert.equal(engine.readPlan().revision, 1);
  assert.equal((await say('确认保存')).kind, 'saved');
});

test('a changed offer invalidates what the user saw before confirming', async () => {
  const base = frankstonReplay();
  let modified = false;
  const { engine, say } = beachDay({ async lookup(query) {
    const result = await base.lookup(query);
    return result.status === 'available' && modified ? { ...result, routes: result.routes.map((route) => (
      route.id === 'f-0907' ? { ...route, arrival: '2026-12-19T10:30:00+11:00' } : route
    )) } : result;
  } });
  assert.equal((await say('改到九点')).kind, 'preview');
  modified = true;
  assert.equal((await say('确认保存')).kind, 'recheck_required');
  assert.equal((await say('确认保存')).kind, 'no_proposal');
  assert.equal(engine.readPlan().revision, 1);
});

test('trip-local conversion never guesses a clock time that is skipped or repeated', () => {
  assert.equal(onServiceDate('2027-06-18', 'Australia/Melbourne', 440), '2027-06-17T21:20:00.000Z');
  assert.equal(onServiceDate('2027-10-03', 'Australia/Melbourne', 135), null);
  assert.equal(onServiceDate('2027-04-04', 'Australia/Melbourne', 150), null);
});
