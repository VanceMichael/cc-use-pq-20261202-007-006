import { id, int, readRequest } from '../domain/input.js';
import { canRead, findCase, isForked, overlaps, principal, requireCondition } from '../domain/model.js';
import type { Case, Interval, State } from '../domain/model.js';
import { chargedIntervals, occupant, reserved } from '../routing/availability.js';
import { plan } from '../routing/planner.js';
import { fingerprint } from '../workflow/journal.js';

export function preview(state: State, actor: string, input: unknown) {
  requireCondition(principal(state.catalog, actor).role === 'crew',
    'actor-not-allowed', '请使用踏勘团队身份查询路线', 403);
  return plan(state, readRequest(input, state.catalog, actor), state.lastAt);
}

function page<T, M>(items: T[], cursor: number, size: number, key: (item: T) => number,
  transform: (item: T) => M) {
  const next = items.findIndex(item => key(item) > cursor);
  if (next < 0) return { items: [], next: null };
  const part = items.slice(next, next + size);
  return {
    items: part.map(transform),
    next: next + size < items.length ? key(part.at(-1)!) : null,
  };
}

export function details(state: State, actor: string, key: unknown) {
  const record = findCase(state, id(key, 'case'));
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此踏勘申请', 403);
  return { version: state.version, at: state.lastAt, record };
}

export function catalogView(state: State, actor: string) {
  principal(state.catalog, actor);
  return {
    version: state.version, at: state.lastAt, catalog: state.catalog.id,
    posts: state.catalog.posts,
    reaches: state.catalog.reaches.map(({ id, from, to, duration, capacity, assisted, purposes, openings }) =>
      ({ id, from, to, duration, capacity, assisted, purposes, openings })),
  };
}

export function personalInbox(state: State, actor: string, after: number, size: number, pending: boolean) {
  principal(state.catalog, actor);
  const notifications = state.outbox.filter(item =>
    item.recipient === actor && (!pending || item.acceptedAt === undefined));
  return { version: state.version, ...page(notifications, after, size, item => item.id, item => item) };
}

export function timeline(state: State, actor: string, caseRef: unknown, after: number, size: number) {
  const { record } = details(state, actor, caseRef);
  const rows = state.history.filter(entry => entry.case === record.request.id);
  return { version: state.version, ...page(rows, after, size, entry => entry.number, entry => entry) };
}

export function queueView(state: State, actor: string, after: number, size: number) {
  principal(state.catalog, actor);
  const numbered = state.cases.map((record, index) => ({ number: index + 1, record }))
    .filter(item => canRead(item.record, state.catalog, actor));
  return {
    version: state.version,
    ...page(numbered, after, size, item => item.number, ({ record }) => ({
      id: record.request.id,
      owner: record.request.owner,
      phase: record.phase,
      revision: record.revision,
      from: record.request.from,
      to: record.request.to,
      escort: record.plan.escort,
      start: record.plan.start,
      end: record.plan.end,
      holdsUntil: record.phase === 'held' ? record.holdUntil : null,
      openConfirmations: record.requiredConfirmers.filter(name => !Object.hasOwn(record.confirmations, name)),
      branches: isForked(record) ? record.branches.map(branch => ({
        id: branch.id, condition: branch.condition, primary: branch.primary,
        status: branch.status, start: branch.plan.start, end: branch.plan.end,
        escort: branch.plan.escort,
        openConfirmations: branch.requiredConfirmers.filter(name =>
          !Object.hasOwn(branch.confirmations, name)),
        blockingClosures: branch.blockingClosures,
      })) : null,
      selection: record.selection ?? null,
    })),
  };
}

export function noticeView(state: State, actor: string, window: Interval) {
  principal(state.catalog, actor);
  return {
    version: state.version,
    notices: state.closures.filter(item => overlaps(item, window)).map(({ by, liftedBy, ...publicNotice }) =>
      publicNotice),
  };
}

interface Use extends Interval {
  id: string;
  people: number;
  phase: Case['phase'];
  underway: boolean;
}

function useOf(record: Case, reach: string, window: Interval, now: number): Use[] {
  if (occupant(record, reach)) {
    const entry = record.travel.inside!;
    const part = { start: entry.at, end: Math.max(window.end, now + 1) };
    if (overlaps(part, window)) {
      return [{
        ...part, id: record.request.id, people: record.request.party,
        phase: record.phase, underway: true,
      }];
    }
    return [];
  }
  if (!reserved(record, now)) return [];
  if (isForked(record)) {
    return chargedIntervals(record, reach).filter(part => overlaps(part, window))
      .map(part => ({
        ...part, id: record.request.id, people: record.request.party,
        phase: record.phase, underway: false,
      }));
  }
  return record.plan.legs.slice(record.travel.cursor).flatMap(leg =>
    leg.reach === reach && overlaps(leg, window) ? [{
      start: leg.start, end: leg.end, id: record.request.id, people: record.request.party,
      phase: record.phase, underway: false,
    }] : []);
}

function capacityChanges(uses: Use[], window: Interval, capacity: number) {
  const times = new Map<number, { delta: number; actual: number }>();
  const add = (minute: number, sign: number, use: Use) => {
    const current = times.get(minute) ?? { delta: 0, actual: 0 };
    current.delta += sign * use.people;
    if (use.underway) current.actual += sign * use.people;
    times.set(minute, current);
  };
  for (const use of uses) {
    add(Math.max(use.start, window.start), 1, use);
    add(Math.min(use.end, window.end), -1, use);
  }
  let total = 0;
  let actual = 0;
  const boundaries = [...new Set([window.start, window.end, ...times.keys()])].sort((a, b) => a - b);
  const bands = [];
  for (let i = 0; i + 1 < boundaries.length; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const movement = times.get(start);
    if (movement) {
      total += movement.delta;
      actual += movement.actual;
    }
    bands.push({ start, end, planned: total - actual, present: actual, remaining: Math.max(0, capacity - total),
      overloaded: total > capacity });
  }
  return bands;
}

export function occupancy(state: State, actor: string, reachId: string, start: number, end: number) {
  const reach = state.catalog.reaches.find(item => item.id === reachId);
  requireCondition(reach, 'missing-reach', '未找到通行段', 404);
  requireCondition(principal(state.catalog, actor).role === 'dispatcher' || reach.custodian === actor,
    'actor-not-allowed', '只有调度员和路段管理人可查询占用表', 403);
  int(end, 'end', start + 1, start + 360);
  const window = { start, end };
  const usage = state.cases.flatMap(record => useOf(record, reachId, window, state.lastAt));
  return { version: state.version, reach: reachId, capacity: reach.capacity, window,
    bands: capacityChanges(usage, window, reach.capacity),
    uses: usage,
    closures: state.closures.filter(item => item.reach === reachId && overlaps(item, window)),
  };
}

export function shiftRegister(state: State, actor: string, start: number, end: number) {
  requireCondition(principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只有调度员可导出交班记录', 403);
  int(end, 'end', start + 1, start + 1440);
  const window = { start, end };
  const rows = state.history.filter(item => item.at >= start && item.at < end);
  const needsAttention = state.cases.filter(record => record.travel.inside ||
    record.phase === 'suspended' || (record.phase === 'active' && record.plan.end < state.lastAt));
  const planOverlap = state.cases.filter(record => overlaps(record.plan, window));
  const value = {
    version: state.version,
    at: state.lastAt,
    window,
    history: rows,
    cases: planOverlap.map(record => ({
      id: record.request.id, phase: record.phase, plan: record.plan, revision: record.revision,
      receipt: record.receipt?.digest ?? null, crossingCount: record.travel.crossings.length,
    })),
    carryForward: needsAttention.map(item => ({
      id: item.request.id, phase: item.phase, caseRevision: item.revision, inside: item.travel.inside ?? null,
      nextReach: item.plan.legs[item.travel.cursor]?.reach ?? null, endReason: item.endReason ?? null,
    })),
  };
  return { ...value, digest: fingerprint(value) };
}
