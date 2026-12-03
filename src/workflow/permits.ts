import {
  findCase, isForked, principal, requireCondition, terminal,
} from '../domain/model.js';
import type { Case, Itinerary, Request, State } from '../domain/model.js';
import { blockage } from '../routing/availability.js';
import { plan } from '../routing/planner.js';
import { broadcast, fingerprint, holders, include, receiptMaterial, requiredConfirmers, roleIs, send, verifyRevision } from './journal.js';
import {
  anyBranchStart, applyConfirmation, forkConfirmationsComplete,
  holdFork, issueForkChecks,
} from './forks.js';
import type { ForkDraft } from './forks.js';

function schedule(state: State, request: Request, exclude?: string) {
  const found = plan(state, request, state.lastAt, exclude);
  requireCondition(found.plan, 'no-feasible-itinerary',
    '没有同时满足路段开放、人数、经停点和引导资格的时段', 409);
  return found.plan;
}

function deadline(state: State, itinerary: Itinerary, expiresIn: number) {
  return Math.min(state.lastAt + expiresIn, itinerary.start);
}

export function hold(state: State, actor: string, request: Request, expiresIn: number): Case {
  roleIs(state, actor, 'crew');
  requireCondition(request.owner === actor, 'wrong-owner', '不能替另一团队占位', 403);
  requireCondition(!state.cases.some(item => item.request.id === request.id),
    'duplicate-case', '申请编号已经使用', 409);
  const itinerary = schedule(state, request);
  const record: Case = {
    request,
    phase: 'held',
    revision: 1,
    plan: itinerary,
    holdUntil: deadline(state, itinerary, expiresIn),
    superseded: [],
    requiredConfirmers: requiredConfirmers(state, itinerary),
    confirmations: {},
    suspensions: [],
    travel: { cursor: 0, crossings: [] },
    changedAt: state.lastAt,
  };
  state.cases.push(record);
  include(state, actor, 'hold-created', { itinerary: record.plan, holdUntil: record.holdUntil }, record);
  for (const custodian of record.requiredConfirmers) {
    send(state, custodian, record, 'confirmation-requested', '待确认本版本经过的路段');
  }
  return record;
}

export function holdForkPermit(state: State, actor: string, request: Request, expiresIn: number, drafts: ForkDraft[]): Case {
  return holdFork(state, actor, request, expiresIn, drafts);
}

export function expire(state: State) {
  const changed = [];
  for (const record of state.cases) {
    const initial = record.phase;
    const pending = initial === 'held' && record.holdUntil <= state.lastAt;
    const missed = initial === 'issued' &&
      (isForked(record) ? anyBranchStart(record) : record.plan.start) < state.lastAt;
    if (!pending && !missed) continue;
    record.phase = 'expired';
    record.changedAt = state.lastAt;
    record.endReason = missed ? '错过现场签到' : '占位到期';
    include(state, 'system', missed ? 'permit-missed' : 'hold-expired', { original: initial }, record);
    broadcast(state, record, 'expired', record.endReason);
    changed.push(record.request.id);
  }
  return changed;
}

export function confirm(state: State, actor: string, caseId: string, revision: number) {
  roleIs(state, actor, 'custodian');
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  requireCondition(record.phase === 'held', 'wrong-phase', '只有有效占位能确认', 409);
  if (isForked(record)) {
    const allowed = record.requiredConfirmers.includes(actor) ||
      record.branches.some(branch => branch.requiredConfirmers.includes(actor));
    requireCondition(allowed, 'actor-not-allowed', '本许可不需要你确认', 403);
    applyConfirmation(state, actor, record);
    return record;
  }
  requireCondition(record.requiredConfirmers.includes(actor),
    'actor-not-allowed', '本版本不需要你确认', 403);
  if (!Object.hasOwn(record.confirmations, actor)) {
    record.confirmations[actor] = state.lastAt;
    record.changedAt = state.lastAt;
    include(state, actor, 'reach-confirmed', {
      reaches: record.plan.legs.filter(leg => findCaseReachOwner(state, leg.reach) === actor).map(leg => leg.reach),
    }, record);
  }
  return record;
}

function findCaseReachOwner(state: State, reach: string) {
  return state.catalog.reaches.find(item => item.id === reach)?.custodian;
}

export function issue(state: State, actor: string, caseId: string, revision: number) {
  roleIs(state, actor, 'dispatcher');
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  requireCondition(record.phase === 'held', 'wrong-phase', '只有有效占位能签发', 409);
  if (isForked(record)) {
    requireCondition(forkConfirmationsComplete(record),
      'missing-confirmation', '共同路段或分支路段尚未全部确认', 409);
    issueForkChecks(state, record);
    const body = receiptMaterial(record, state.lastAt, actor);
    record.receipt = {
      revision, digest: fingerprint(body), issuedAt: body.issuedAt, by: actor,
      confirmedBy: body.confirmedBy,
    };
    record.phase = 'issued';
    record.changedAt = state.lastAt;
    include(state, actor, 'permit-issued', { receipt: record.receipt, branches: record.branches.map(branch => branch.id) }, record);
    broadcast(state, record, 'permit-issued', record.receipt.digest);
    return record;
  }
  requireCondition(record.requiredConfirmers.every(id => Object.hasOwn(record.confirmations, id)),
    'missing-confirmation', '路段尚未全部确认', 409);
  requireCondition(record.plan.legs.every(leg => !blockage(state.closures, leg.reach, leg).length),
    'closed-reach', '路线已遇封闭，不能签发', 409);
  const body = receiptMaterial(record, state.lastAt, actor);
  record.receipt = { revision, digest: fingerprint(body), issuedAt: body.issuedAt, by: actor,
    confirmedBy: body.confirmedBy };
  record.phase = 'issued';
  record.changedAt = state.lastAt;
  include(state, actor, 'permit-issued', { receipt: record.receipt }, record);
  broadcast(state, record, 'permit-issued', record.receipt.digest);
  return record;
}

export function recover(state: State, actor: string, caseId: string, revision: number, expiresIn: number) {
  roleIs(state, actor, 'dispatcher');
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  requireCondition(record.phase === 'suspended' || record.phase === 'held',
    'wrong-phase', '只可重排尚未开始的占位或封闭暂停申请', 409);
  requireCondition(!isForked(record), 'fork-not-replanable',
    '主备许可不能整条重排；请撤销后重新申请，或在出发时按现场记录选择可通行的分支', 409);
  const previous = { plan: record.plan, receipt: record.receipt, revision: record.revision };
  const itinerary = schedule(state, record.request, caseId);
  const oldHolders = holders(state, record);
  record.plan = itinerary;
  if (record.receipt) record.superseded.push(record.receipt);
  delete record.receipt;
  record.revision++;
  record.phase = 'held';
  record.requiredConfirmers = requiredConfirmers(state, itinerary);
  record.confirmations = {};
  record.suspensions = [];
  record.holdUntil = deadline(state, itinerary, expiresIn);
  record.changedAt = state.lastAt;
  include(state, actor, 'route-replanned', { previous, itinerary, holdUntil: record.holdUntil }, record);
  const current = new Set(holders(state, record));
  for (const recipient of oldHolders) {
    if (!current.has(recipient)) send(state, recipient, record, 'route-released', '原路线和占位已释放');
  }
  broadcast(state, record, 'route-replanned', '新路线需要重新确认');
  return record;
}

export function cancel(state: State, actor: string, caseId: string, revision: number, reason: string) {
  const record = findCase(state, caseId);
  verifyRevision(record, revision);
  requireCondition(principal(state.catalog, actor).role === 'dispatcher' || record.request.owner === actor,
    'actor-not-allowed', '只有申请人或调度员可撤销', 403);
  requireCondition(!terminal.has(record.phase) && record.phase !== 'active',
    'wrong-phase', '已进入现场的申请必须完成现场交接', 409);
  record.phase = 'cancelled';
  record.endReason = reason;
  record.changedAt = state.lastAt;
  include(state, actor, 'case-cancelled', { reason }, record);
  broadcast(state, record, 'case-cancelled', reason);
  return record;
}
