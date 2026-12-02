import { findReach, getClosure, live, overlaps, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, Closure, Interval, State } from '../domain/model.js';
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

export function announce(state: State, actor: string, id: string, reach: string, window: Interval, reason: string) {
  permitted(state, actor, reach);
  requireCondition(window.start >= state.lastAt, 'retroactive-closure', '封闭起点不能早于公告', 409);
  requireCondition(!state.closures.some(row => row.id === id),
    'duplicate-closure', '封闭编号已经使用', 409);
  const notice = { id, reach, ...window, reason, announcedAt: state.lastAt, by: actor };
  state.closures.push(notice);
  const impacts = [];
  for (const record of state.cases) {
    if (!(live.has(record.phase) || record.phase === 'suspended') || !intersects(record, notice, state.lastAt)) continue;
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
