import { encloses, isForked, live, liveBranches, mergeIntervals, overlaps, pointIn } from '../domain/model.js';
import type { Case, Closure, Escort, Interval, Reach, State } from '../domain/model.js';

export function blockage(closures: Closure[], reach: string, segment: Interval) {
  return closures.filter(item => item.reach === reach &&
    item.liftedAt === undefined && overlaps(item, segment));
}

export function reserved(record: Case, now: number): boolean {
  if (!live.has(record.phase)) return false;
  return record.phase !== 'held' || now < record.holdUntil;
}

export function occupant(record: Case, reach: string) {
  if (record.travel.inside === undefined) return false;
  return record.plan.legs[record.travel.inside.leg].reach === reach;
}

/**
 * 双分支许可的记账区间：
 * - held 阶段只有共同路段（两支都经过的通行段）进入台账，专属角落等待签发后再计入；
 * - 同一通行段上多支区间合并，本队人数在同一时段只占一次；
 * - 已选定后只兑现选中的一支，另一支立即释放。
 */
export function chargedIntervals(record: Case, reach: string): Interval[] {
  if (!isForked(record)) {
    return record.plan.legs.filter(leg => leg.reach === reach).map(leg => ({ start: leg.start, end: leg.end }));
  }
  if (record.selection) {
    const chosen = record.branches.find(branch => branch.status === 'chosen');
    return chosen ? chosen.plan.legs.filter(leg => leg.reach === reach)
      .map(leg => ({ start: leg.start, end: leg.end })) : [];
  }
  const active = liveBranches(record);
  const shared = new Set(sharedReaches(record));
  const collect = (branch: (typeof active)[number], onlyShared: boolean) =>
    branch.plan.legs.filter(leg => leg.reach === reach && (!onlyShared || shared.has(reach)))
      .map(leg => ({ start: leg.start, end: leg.end }));
  const parts = record.phase === 'held'
    ? active.flatMap(branch => collect(branch, true))
    : active.flatMap(branch => collect(branch, false));
  return mergeIntervals(parts);
}

export function sharedReaches(record: Case & { branches: NonNullable<Case['branches']> }): string[] {
  if (record.selection) return [];
  const counts = new Map<string, number>();
  for (const branch of record.branches) {
    for (const id of new Set(branch.plan.legs.map(leg => leg.reach))) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return [...counts].filter(([, count]) => count === record.branches.length).map(([id]) => id);
}

function sumUsage(records: Case[], reach: Reach, window: Interval, now: number) {
  const marks = new Int32Array(window.end - window.start + 1);
  const charge = (part: Interval, people: number) => {
    const first = Math.max(window.start, part.start);
    const end = Math.min(window.end, part.end);
    if (first >= end) return;
    marks[first - window.start] += people;
    marks[end - window.start] -= people;
  };
  for (const record of records) {
    if (occupant(record, reach.id)) {
      charge({ start: now, end: window.end }, record.request.party);
      continue;
    }
    if (!reserved(record, now)) continue;
    if (!isForked(record)) {
      for (const [i, leg] of record.plan.legs.entries()) {
        if (leg.reach === reach.id && i >= record.travel.cursor) charge(leg, record.request.party);
      }
      continue;
    }
    for (const part of chargedIntervals(record, reach.id)) charge(part, record.request.party);
  }
  return marks;
}

export interface ReachCapacity {
  freeAt(start: number): boolean;
  blockedAt(start: number): boolean;
  peak: number;
}

export function reachCapacity(state: State, reach: Reach, window: Interval,
  party: number, now: number, exclude?: string): ReachCapacity {
  const records = state.cases.filter(record => record.request.id !== exclude);
  const usage = sumUsage(records, reach, window, now);
  const last = window.end - window.start;
  const invalid = new Int32Array(last + 1);
  const closed = new Int32Array(last + 1);
  let people = 0;
  let peak = 0;
  for (let i = 0; i < last; i++) {
    people += usage[i];
    peak = Math.max(people, peak);
    const tick = window.start + i;
    const closing = state.closures.some(item =>
      item.reach === reach.id && item.liftedAt === undefined && pointIn(item, tick));
    closed[i + 1] = closed[i] + Number(closing);
    invalid[i + 1] = invalid[i] + Number(people + party > reach.capacity);
  }
  function fits(prefix: Int32Array, start: number): boolean {
    const from = start - window.start;
    const end = from + reach.duration;
    return from >= 0 && end <= last && prefix[from] === prefix[end];
  }
  return { freeAt: start => fits(invalid, start), blockedAt: start => !fits(closed, start), peak };
}

function intersect(left: Interval, right: Interval): Interval | undefined {
  const start = Math.max(left.start, right.start);
  const end = Math.min(left.end, right.end);
  return start < end ? { start, end } : undefined;
}

function without(windows: Interval[], busy: Interval): Interval[] {
  return windows.flatMap(window => {
    if (!overlaps(window, busy)) return [window];
    const rest = [];
    if (window.start < busy.start) rest.push({ start: window.start, end: busy.start });
    if (busy.end < window.end) rest.push({ start: busy.end, end: window.end });
    return rest;
  });
}

/**
 * 双分支许可对某个引导组产生的占用区间：
 * - held 阶段仅共同路段上的引导时段被锁定，专属引导等待签发；
 * - 签发后各有效分支的完整行程区间都计入，选中后只剩兑现的一支。
 */
export function forkedEscortBusy(state: State,
  record: Case & { branches: NonNullable<Case['branches']> }, escort: Escort): Interval[] {
  const related = (plan: Case['plan']) => {
    if (plan.escort === escort.id) return true;
    const group = state.catalog.escorts.find(item => item.id === plan.escort);
    return group?.principals.some(member => escort.principals.includes(member)) === true;
  };
  if (record.selection) {
    const chosen = record.branches.find(branch => branch.status === 'chosen');
    return chosen && related(chosen.plan) ? [{ start: chosen.plan.start, end: chosen.plan.end }] : [];
  }
  const active = liveBranches(record);
  if (record.phase === 'held') {
    const shared = new Set(sharedReaches(record));
    return active.flatMap(branch => {
      if (!related(branch.plan)) return [];
      const legs = branch.plan.legs.filter(leg => shared.has(leg.reach));
      if (!legs.length) return [];
      return [{ start: legs[0].start, end: legs.at(-1)!.end }];
    });
  }
  return active.filter(branch => related(branch.plan))
    .map(branch => ({ start: branch.plan.start, end: branch.plan.end }));
}

export function escortLanes(state: State, escort: Escort, range: Interval, now: number, exclude?: string) {
  let windows = escort.availability.flatMap(entry => {
    const part = intersect(entry, range);
    return part ? [part] : [];
  });
  for (const record of state.cases) {
    if (record.request.id === exclude) continue;
    if (isForked(record)) {
      if (record.phase === 'active' && (record.travel.inside || record.plan.end <= now)) {
        windows = without(windows, { start: record.plan.start, end: range.end });
        continue;
      }
      if (!reserved(record, now)) continue;
      const busy = forkedEscortBusy(state, record, escort);
      for (const part of mergeIntervals(busy)) windows = without(windows, part);
      continue;
    }
    const group = state.catalog.escorts.find(item => item.id === record.plan.escort);
    if (record.plan.escort !== escort.id && !group?.principals.some(member => escort.principals.includes(member))) continue;
    if (record.phase === 'active' && (record.travel.inside || record.plan.end <= now)) {
      windows = without(windows, { start: record.plan.start, end: range.end });
      continue;
    }
    if (reserved(record, now)) windows = without(windows, record.plan);
  }
  return windows;
}

export function openFor(reach: Reach, part: Interval) {
  return reach.openings.some(window => encloses(window, part));
}

export function actualPeople(state: State, reach: string, except: string) {
  return state.cases.reduce((sum, item) =>
    item.request.id !== except && occupant(item, reach) ? sum + item.request.party : sum, 0);
}
