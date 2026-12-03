import { findReach, getClosure, isForked, live, overlaps, ordinal, principal, requireCondition } from '../domain/model.js';
import type { BranchState, Case, Closure, Interval, Leg, State } from '../domain/model.js';
import { sharedReaches } from '../routing/availability.js';
import { broadcast, include } from './journal.js';

function permitted(state: State, actor: string, reach: string) {
  const holder = findReach(state.catalog, reach).custodian;
  requireCondition(actor === holder || principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只能封闭自己负责的路段，或由调度员处理', 403);
}

function intersects(record: Case, notice: Closure, now: number) {
  return record.plan.legs.some((leg, i) => {
    if (leg.reach !== notice.reach || i < record.travel.cursor) return false;
    if (record.travel.inside?.leg === i) return notice.end > now;
    return overlaps(leg, notice);
  });
}

function legIntersects(leg: Leg, notice: Closure) {
  return leg.reach === notice.reach && overlaps(leg, notice);
}

/**
 * 主备许可的封闭影响：
 * - 只命中一个分岔专属角落时，仅阻断该分支，另一支仍可选择，整单不暂停；
 * - 命中共用路段或全部有效分支时，整单暂停；
 * - 已在现场的队伍保留出入记录。
 */
function applyForkImpact(state: State, record: Case & { branches: BranchState[] }, notice: Closure, actor: string) {
  const shared = new Set(sharedReaches(record));
  const impactedBranches: string[] = [];
  let sharedHit = false;
  for (const branch of record.branches) {
    if (branch.status === 'released') continue;
    const hits = branch.plan.legs.filter(leg => legIntersects(leg, notice));
    if (!hits.length) continue;
    impactedBranches.push(branch.id);
    if (hits.some(leg => shared.has(leg.reach))) sharedHit = true;
    if (!branch.blockingClosures.includes(notice.id)) {
      branch.blockingClosures.push(notice.id);
      branch.blockingClosures.sort(ordinal);
    }
  }
  if (!impactedBranches.length) return null;
  const reserved = record.branches.filter(branch => branch.status !== 'released');
  const allBlocked = reserved.every(branch => branch.blockingClosures.length > 0);
  const suspendWhole = record.phase !== 'active' && (sharedHit || allBlocked);
  if (suspendWhole) record.phase = 'suspended';
  if (!record.suspensions.includes(notice.id)) {
    record.suspensions.push(notice.id);
    record.suspensions.sort(ordinal);
  }
  record.changedAt = state.lastAt;
  include(state, actor, 'closure-affects-case', {
    closure: notice.id, branches: impactedBranches, sharedHit, suspended: suspendWhole,
  }, record);
  broadcast(state, record, 'closure-announced',
    notice.id + ' ' + notice.reason + '（影响分支：' + impactedBranches.join('、') + '）');
  return { impactedBranches, suspended: suspendWhole };
}

export function announce(state: State, actor: string, id: string, reach: string, window: Interval, reason: string) {
  permitted(state, actor, reach);
  requireCondition(window.start >= state.lastAt, 'retroactive-closure', '封闭起点不能早于公告', 409);
  requireCondition(!state.closures.some(row => row.id === id),
    'duplicate-closure', '封闭编号已经使用', 409);
  const notice = { id, reach, ...window, reason, announcedAt: state.lastAt, by: actor };
  state.closures.push(notice);
  const impacts = [];
  for (const record of state.cases) {
    if (!(live.has(record.phase) || record.phase === 'suspended')) continue;
    if (isForked(record)) {
      const forkImpact = applyForkImpact(state, record, notice, actor);
      if (!forkImpact) continue;
      impacts.push({
        case: record.request.id, phase: record.phase, inside: record.travel.inside !== undefined,
        branches: forkImpact.impactedBranches, suspended: forkImpact.suspended,
      });
      continue;
    }
    if (!intersects(record, notice, state.lastAt)) continue;
    if (record.phase !== 'active') record.phase = 'suspended';
    record.suspensions.push(id);
    record.suspensions.sort(ordinal);
    record.changedAt = state.lastAt;
    impacts.push({ case: record.request.id, phase: record.phase, inside: record.travel.inside !== undefined });
    include(state, actor, 'closure-affects-case', { closure: id }, record);
    broadcast(state, record, 'closure-announced', id + ' ' + reason);
  }
  include(state, actor, 'closure-announced', { notice, impacts });
  return { notice, impacts };
}

export function lift(state: State, actor: string, id: string) {
  const notice = getClosure(state, id);
  permitted(state, actor, notice.reach);
  requireCondition(notice.liftedAt === undefined, 'closure-lifted', '该通知已解除', 409);
  notice.liftedAt = state.lastAt;
  notice.liftedBy = actor;
  const impacted = [];
  for (const record of state.cases) {
    if (isForked(record)) {
      const branchHits = record.branches.filter(branch => branch.blockingClosures.includes(id))
        .map(branch => branch.id);
      if (!branchHits.length && !record.suspensions.includes(id)) continue;
      for (const branch of record.branches) {
        branch.blockingClosures = branch.blockingClosures.filter(value => value !== id);
      }
      record.suspensions = record.suspensions.filter(value => value !== id);
      record.changedAt = state.lastAt;
      impacted.push(record.request.id);
      include(state, actor, 'closure-affect-lifted', { closure: id, branches: branchHits }, record);
      broadcast(state, record, 'closure-lifted', id + ' 已解除，分支封闭标记已清除');
      continue;
    }
    if (!record.suspensions.includes(id)) continue;
    record.suspensions = record.suspensions.filter(value => value !== id);
    record.changedAt = state.lastAt;
    impacted.push(record.request.id);
    broadcast(state, record, 'closure-lifted', id + ' 已解除，尚未开始的旧许可须重新排程');
    include(state, actor, 'closure-affect-lifted', { closure: id }, record);
  }
  include(state, actor, 'closure-lifted', { closure: id, impacted });
  return { notice, impacted };
}
