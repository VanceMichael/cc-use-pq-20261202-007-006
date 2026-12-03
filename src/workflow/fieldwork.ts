import {
  findCase, findReach, isForked, overlaps, pointIn, principal, requireCondition,
} from '../domain/model.js';
import type { Case, Leg, State } from '../domain/model.js';
import { actualPeople, blockage, openFor } from '../routing/availability.js';
import { broadcast, include, verifyRevision } from './journal.js';

function escortFor(state: State, actor: string, record: Case) {
  const escort = state.catalog.escorts.find(item => item.id === record.plan.escort);
  requireCondition(escort?.principals.includes(actor),
    'actor-not-allowed', '此人不是本方案的引导员', 403);
  return escort;
}

function existingAt(state: State, requested: string, except: string) {
  const escort = state.catalog.escorts.find(item => item.id === requested)!;
  return state.cases.some(item => {
    if (item.request.id === except || item.phase !== 'active') return false;
    const occupying = state.catalog.escorts.find(group => group.id === item.plan.escort)!;
    return occupying.id === escort.id || occupying.principals.some(person => escort.principals.includes(person));
  });
}

function active(state: State, actor: string, caseId: string, revision: number, digest: string, custodian = false) {
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  requireCondition(record.phase === 'active' && record.receipt,
    'wrong-phase', '该申请未进入现场', 409);
  requireCondition(record.receipt.digest === digest, 'wrong-receipt', '现场凭证与已签发版本不一致', 409);
  if (!custodian) escortFor(state, actor, record);
  return record;
}

export function checkIn(state: State, actor: string, caseId: string, revision: number, digest: string) {
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  escortFor(state, actor, record);
  requireCondition(record.phase === 'issued' && record.receipt?.digest === digest,
    'wrong-receipt', '该版本的签发凭证不可用于签到', 409);
  requireCondition(!isForked(record) || record.selection,
    'branch-not-chosen', '主备许可须先凭现场记录选定分支，再办理签到', 409);
  requireCondition(state.lastAt === record.plan.start, 'outside-checkin', '请在计划开始分钟签到', 409);
  requireCondition(!existingAt(state, record.plan.escort, caseId),
    'escort-still-in-field', '引导组上一趟踏勘尚未交接', 409);
  record.phase = 'active';
  record.travel.checkedInAt = state.lastAt;
  record.travel.lastAt = state.lastAt;
  record.changedAt = state.lastAt;
  include(state, actor, 'checked-in', { digest }, record);
  return record;
}

function expectedLeg(record: Case, index: number): Leg {
  const expected = record.plan.legs[record.travel.cursor];
  requireCondition(expected && record.travel.cursor === index,
    'out-of-order', '通行记录的路段顺序不一致', 409);
  return expected;
}

export function enter(state: State, actor: string, caseId: string, revision: number, digest: string, index: number) {
  const record = active(state, actor, caseId, revision, digest);
  const leg = expectedLeg(record, index);
  const reach = findReach(state.catalog, leg.reach);
  requireCondition(record.travel.inside === undefined, 'already-inside', '必须先退出正在通行的路段', 409);
  requireCondition(state.lastAt === leg.start,
    'outside-leg', '只能按当前签发方案的路段进入分钟登记', 409);
  const gate = { start: state.lastAt, end: state.lastAt + reach.duration };
  requireCondition(!blockage(state.closures, reach.id, gate).length && openFor(reach, gate),
    'closed-reach', '该路段当前不能进入', 409);
  requireCondition(actualPeople(state, reach.id, caseId) + record.request.party <= reach.capacity,
    'occupied-reach', '现场仍有未退出的队伍，请留在通行段外', 409);
  record.travel.inside = { leg: index, at: state.lastAt, by: actor };
  record.travel.lastAt = state.lastAt;
  record.changedAt = state.lastAt;
  include(state, actor, 'leg-entered', { reach: reach.id, leg: index }, record);
  return record;
}

function closedDuringTravel(state: State, leg: Leg, entered: number, exited: number) {
  return state.closures.some(item => {
    if (item.reach !== leg.reach) return false;
    const closure = { start: item.start, end: Math.min(item.end, item.liftedAt ?? item.end) };
    return closure.end > closure.start && (pointIn(closure, entered) ||
      overlaps(closure, { start: entered, end: exited }));
  });
}

export function leave(state: State, actor: string, caseId: string, revision: number, digest: string, index: number) {
  const record = active(state, actor, caseId, revision, digest, true);
  const leg = expectedLeg(record, index);
  const holder = findReach(state.catalog, leg.reach).custodian;
  const entry = record.travel.inside;
  requireCondition(entry?.leg === index, 'not-inside', '该路段没有相应进入记录', 409);
  if (actor !== holder) escortFor(state, actor, record);
  requireCondition(state.lastAt >= leg.end, 'early-exit', '实际退出不能早于本段最短通行时间', 409);
  const disposition = closedDuringTravel(state, leg, entry.at, state.lastAt) ? 'closed-while-inside' : 'normal';
  const crossing = { ...entry, leftAt: state.lastAt, leftBy: actor, disposition } as const;
  record.travel.crossings.push(crossing);
  delete record.travel.inside;
  record.travel.cursor++;
  record.travel.lastAt = state.lastAt;
  record.changedAt = state.lastAt;
  include(state, actor, 'leg-cleared', { reach: leg.reach, ...crossing }, record);
  if (crossing.disposition !== 'normal') broadcast(state, record, 'cleared-under-closure', '封闭期间已完成现场退出');
  return record;
}

export function finish(state: State, actor: string, caseId: string, revision: number,
  digest: string, disposition: 'normal' | 'abort', note?: string) {
  const record = active(state, actor, caseId, revision, digest, disposition === 'abort');
  requireCondition(!record.travel.inside, 'already-inside', '仍有人在路段内，不能结束', 409);
  const reachedGoal = record.travel.cursor === record.plan.legs.length;
  if (disposition === 'normal') {
    requireCondition(reachedGoal, 'incomplete-route', '仍有未通行的路线', 409);
  } else {
    if (principal(state.catalog, actor).role !== 'dispatcher') escortFor(state, actor, record);
    requireCondition(Boolean(note), 'missing-reason', '提前结束需要填写现场缘由', 400);
    requireCondition(!reachedGoal, 'wrong-disposition', '完整路线请用正常交接', 409);
  }
  const post = record.travel.cursor === 0 ? record.request.from : record.plan.legs[record.travel.cursor - 1].to;
  record.changedAt = state.lastAt;
  record.travel.finishedAt = state.lastAt;
  record.travel.lastAt = state.lastAt;
  record.phase = disposition === 'normal' ? 'completed' : 'cancelled';
  if (note) record.endReason = note;
  include(state, actor, disposition === 'normal' ? 'survey-handed-over' : 'survey-ended-at-post', {
    checkedInAt: record.travel.checkedInAt, post, note,
  }, record);
  broadcast(state, record, 'survey-ended', post);
  return record;
}
