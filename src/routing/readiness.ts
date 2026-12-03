import { findReach, isForked, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, Interval, Itinerary, State } from '../domain/model.js';
import { blockage, escortLanes, openFor, reachCapacity } from './availability.js';
import { plan } from './planner.js';

export interface ReadinessIssue {
  type: 'not-open' | 'closure' | 'reserved-capacity' | 'escort-busy' | 'already-missed' | 'pending-confirmation';
  reach: string | null;
  at: number;
  references: string[];
}

function unconfirmed(record: Case): ReadinessIssue[] {
  if (record.phase !== 'held') return [];
  const keepers = isForked(record)
    ? [...new Set([...record.requiredConfirmers,
      ...record.branches.flatMap(branch => branch.requiredConfirmers)])]
    : record.requiredConfirmers;
  const done = isForked(record)
    ? new Set([...Object.keys(record.confirmations),
      ...record.branches.flatMap(branch => Object.keys(branch.confirmations))])
    : new Set(Object.keys(record.confirmations));
  return keepers.filter(keeper => !done.has(keeper))
    .map(keeper => ({ type: 'pending-confirmation', references: [keeper],
      reach: null, at: record.holdUntil }));
}

function remaining(record: Case): Itinerary['legs'] {
  if (isForked(record) && !record.selection) {
    return record.branches.filter(branch => branch.status !== 'released')
      .flatMap(branch => branch.plan.legs);
  }
  return record.plan.legs.filter((_, i) => i >= record.travel.cursor && i !== record.travel.inside?.leg);
}

function branchClosureIssues(record: Case & { branches: NonNullable<Case['branches']> }): ReadinessIssue[] {
  if (record.selection) return [];
  return record.branches.filter(branch => branch.status !== 'released').flatMap(branch =>
    branch.blockingClosures.map(closure => ({
      type: 'closure' as const, reach: null, at: branch.plan.start,
      references: [branch.id, closure],
    })));
}

function scheduleRisks(state: State, record: Case): ReadinessIssue[] {
  const issues: ReadinessIssue[] = [];
  if (isForked(record) && !record.selection) {
    issues.push(...branchClosureIssues(record));
    return issues;
  }
  const legs = remaining(record);
  const now = state.lastAt;
  for (const leg of legs) {
    const edge = findReach(state.catalog, leg.reach);
    if (leg.start < now) {
      issues.push({ type: 'already-missed', reach: edge.id, at: leg.start, references: [] });
      continue;
    }
    if (!openFor(edge, leg)) {
      issues.push({ type: 'not-open', reach: edge.id, at: leg.start, references: [] });
    }
    const notice = blockage(state.closures, edge.id, leg);
    if (notice.length) {
      issues.push({ type: 'closure', reach: edge.id, at: leg.start, references: notice.map(item => item.id) });
    }
    const range = { start: leg.start, end: leg.end };
    const capacity = reachCapacity(state, edge, range, record.request.party, now, record.request.id);
    if (!capacity.freeAt(leg.start)) {
      issues.push({ type: 'reserved-capacity', reach: edge.id, at: leg.start,
        references: [String(capacity.peak), String(edge.capacity)] });
    }
  }
  return issues;
}

function escortRisk(state: State, record: Case): ReadinessIssue[] {
  if (!remaining(record).length || record.phase === 'active' || record.plan.start < state.lastAt) return [];
  if (isForked(record) && !record.selection) return [];
  const escort = state.catalog.escorts.find(team => team.id === record.plan.escort)!;
  const lane = escortLanes(state, escort, record.plan, state.lastAt, record.request.id);
  if (lane.some(item => item.start <= record.plan.start && item.end >= record.plan.end)) return [];
  return [{ type: 'escort-busy', reach: null, at: record.plan.start, references: [escort.id] }];
}

function checkpoint(state: State, record: Case, window: Interval) {
  const { plan: itinerary, request } = record;
  const issues = [...unconfirmed(record), ...scheduleRisks(state, record), ...escortRisk(state, record)]
    .filter(item => item.at >= window.start && item.at < window.end)
    .sort((a, b) => a.at - b.at || ordinal(a.type, b.type) || ordinal(a.reach ?? '', b.reach ?? ''));
  const risks = issues.filter(item => item.type !== 'pending-confirmation');
  const priority = record.travel.inside ? 0 : record.phase === 'suspended' ? 1 :
    risks.length ? 2 : issues.length ? 3 : 4;
  return {
    id: request.id,
    revision: record.revision,
    phase: record.phase,
    priority,
    next: remaining(record)[0] ?? null,
    start: itinerary.start,
    end: itinerary.end,
    issues,
    branches: isForked(record) ? record.branches.map(branch => ({
      id: branch.id, condition: branch.condition, primary: branch.primary, status: branch.status,
      start: branch.plan.start, end: branch.plan.end, escort: branch.plan.escort,
      blockingClosures: branch.blockingClosures,
    })) : null,
    selection: record.selection ?? null,
  };
}

export function readiness(state: State, actor: string, range: Interval, allowAlternative: boolean) {
  requireCondition(principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只有调度员可查看出发复核表', 403);
  requireCondition(range.end - range.start <= 360, 'invalid-window', '出发复核表最多查看六小时', 400);
  const eligible = state.cases.filter(record => record.phase === 'held' || record.phase === 'issued' ||
    record.phase === 'suspended' || record.phase === 'active');
  const covered = eligible.filter(record =>
    record.plan.start < range.end && (record.plan.end > range.start || record.phase === 'active'));
  const summary = covered.map(record => checkpoint(state, record, range)).sort((a, b) =>
    a.priority - b.priority || a.start - b.start || ordinal(a.id, b.id));
  const alternate = [];
  if (allowAlternative) {
    for (const item of summary.filter(item => item.priority === 1 || item.priority === 2).slice(0, 8)) {
      const current = covered.find(record => record.request.id === item.id)!;
      if (current.phase === 'active' || isForked(current)) continue;
      const candidate = plan(state, current.request, state.lastAt, current.request.id);
      const same = candidate.plan?.start === current.plan.start && candidate.plan?.escort === current.plan.escort &&
        candidate.plan?.legs.map(leg => leg.reach).join('/') === current.plan.legs.map(leg => leg.reach).join('/');
      alternate.push({ case: item.id, revision: item.revision, unchanged: Boolean(same),
        alternative: candidate.plan, reason: candidate.plan ? null : candidate.stats });
    }
  }
  return { version: state.version, at: state.lastAt, window: range, summary, alternate };
}
