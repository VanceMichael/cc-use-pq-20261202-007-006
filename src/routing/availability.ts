import { encloses, live, overlaps, pointIn } from '../domain/model.js';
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
    for (const [i, leg] of record.plan.legs.entries()) {
      if (leg.reach === reach.id && i >= record.travel.cursor) charge(leg, record.request.party);
    }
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

export function escortLanes(state: State, escort: Escort, range: Interval, now: number, exclude?: string) {
  let windows = escort.availability.flatMap(entry => {
    const part = intersect(entry, range);
    return part ? [part] : [];
  });
  for (const record of state.cases) {
    if (record.request.id === exclude) continue;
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
