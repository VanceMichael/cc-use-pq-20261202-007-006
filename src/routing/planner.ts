import { maximumPlanMinutes, ordinal, requireCondition } from '../domain/model.js';
import type { Escort, Interval, Itinerary, Leg, Reach, Request, State } from '../domain/model.js';
import { escortLanes, openFor, reachCapacity } from './availability.js';
import type { ReachCapacity } from './availability.js';

interface Label {
  post: string;
  progress: number;
  started: boolean;
  length: number;
  first: number;
  pathKey: string;
  tail?: Trace;
}

interface Trace {
  before: Trace | undefined;
  leg: Leg;
}

export interface SearchStats {
  compatibleReaches: number;
  escortWindows: number;
  coveredEdges: number;
  examined: number;
  closed: number;
  saturated: number;
  restrictedWait: number;
}

function empty(): SearchStats {
  return {
    compatibleReaches: 0,
    escortWindows: 0,
    coveredEdges: 0,
    examined: 0,
    closed: 0,
    saturated: 0,
    restrictedWait: 0,
  };
}

function compareLabels(a: Label, b: Label) {
  return b.first - a.first || a.length - b.length || ordinal(a.pathKey, b.pathKey);
}

function retain(at: Map<string, Label>, label: Label) {
  const key = label.post + '/' + label.progress + '/' + Number(label.started);
  const previous = at.get(key);
  if (!previous || compareLabels(label, previous) < 0) at.set(key, label);
}

function legs(trace: Trace | undefined): Leg[] {
  const path: Leg[] = [];
  for (let item = trace; item; item = item.before) {
    path.push(item.leg);
  }
  return path.reverse();
}

function lastStops(request: Request, path: Reach, state: Label) {
  if (state.progress < request.milestones.length && path.to === request.milestones[state.progress]) {
    return state.progress + 1;
  }
  return state.progress;
}

function accessible(reach: Reach, request: Request) {
  return reach.capacity >= request.party && reach.purposes.includes(request.purpose) &&
    (request.mode === 'walk' || reach.assisted);
}

interface SearchContext {
  targets: Map<string, Reach[]>;
  calendars: Map<string, ReachCapacity>;
  wait: Set<string>;
  request: Request;
  stats: SearchStats;
}

function searchWindow(lane: Interval, escort: Escort, context: SearchContext): Itinerary | undefined {
  const buckets: Map<string, Label>[] = Array.from({ length: lane.end - lane.start + 1 }, () => new Map());
  const { request, stats } = context;
  const qualified = new Set(escort.reaches);
  for (let time = lane.start; time <= lane.end; time++) {
    const index = time - lane.start;
    const states = buckets[index];
    retain(states, {
      post: request.from,
      progress: 0,
      started: false,
      length: 0,
      first: time,
      pathKey: '',
    });
    const goals = [...states.values()].filter(label =>
      label.post === request.to && label.progress === request.milestones.length && label.started);
    if (goals.length) {
      const best = goals.sort(compareLabels)[0];
      return { catalog: '', escort: escort.id, start: best.first, end: time, legs: legs(best.tail) };
    }
    if (index + 1 >= buckets.length) continue;
    for (const label of states.values()) {
      if (label.started) {
        if (context.wait.has(label.post)) {
          retain(buckets[index + 1], label);
        } else {
          stats.restrictedWait++;
        }
      }
      for (const edge of context.targets.get(label.post) ?? []) {
        if (!qualified.has(edge.id)) continue;
        const end = time + edge.duration;
        if (end > lane.end) continue;
        stats.examined++;
        const leg = { reach: edge.id, from: edge.from, to: edge.to, start: time, end };
        const calendar = context.calendars.get(edge.id)!;
        if (!openFor(edge, leg) || calendar.blockedAt(time)) {
          stats.closed++;
          continue;
        }
        if (!calendar.freeAt(time)) {
          stats.saturated++;
          continue;
        }
        retain(buckets[end - lane.start], {
          post: edge.to,
          progress: lastStops(request, edge, label),
          started: true,
          length: label.length + 1,
          first: label.first,
          pathKey: label.pathKey + '/' + edge.id,
          tail: { leg, before: label.tail },
        });
      }
    }
  }
}

function comparePlans(a: Itinerary, b: Itinerary) {
  const key = (itinerary: Itinerary) => itinerary.legs.map(leg => leg.reach).join('/');
  return a.end - b.end || b.start - a.start || a.legs.length - b.legs.length ||
    ordinal(key(a), key(b)) || ordinal(a.escort, b.escort);
}

export function plan(state: State, request: Request, now: number, exclude?: string) {
  const min = Math.max(now + 1, request.earliest);
  const max = request.deadline;
  const stats = empty();
  if (min >= max) return { plan: null, stats };
  requireCondition(max - min <= maximumPlanMinutes, 'invalid-window', '踏勘搜索窗过大');
  const window = { start: min, end: max };
  const targets = new Map<string, Reach[]>();
  const calendars = new Map<string, ReachCapacity>();
  for (const edge of state.catalog.reaches) {
    if (!accessible(edge, request)) continue;
    stats.compatibleReaches++;
    const previous = targets.get(edge.from) ?? [];
    previous.push(edge);
    targets.set(edge.from, previous);
    calendars.set(edge.id, reachCapacity(state, edge, window, request.party, now, exclude));
  }
  const wait = new Set(state.catalog.posts.filter(post => post.allowWait).map(post => post.id));
  const candidates = [];
  for (const escort of state.catalog.escorts) {
    if (!escort.modes.includes(request.mode) || escort.maximumParty < request.party) continue;
    stats.coveredEdges += escort.reaches.filter(edge => calendars.has(edge)).length;
    const lanes = escortLanes(state, escort, window, now, exclude);
    for (const lane of lanes) {
      stats.escortWindows++;
      const found = searchWindow(lane, escort, { targets, calendars, wait, request, stats });
      if (found) candidates.push({ ...found, catalog: state.catalog.id });
    }
  }
  candidates.sort(comparePlans);
  return { plan: candidates[0] ?? null, stats };
}
