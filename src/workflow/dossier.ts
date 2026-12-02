import { findCase, findReach, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, State } from '../domain/model.js';
import type { Closeout, Observation, Review } from '../domain/evidence.js';
import { fingerprint, include, send, verifyRevision } from './journal.js';

export interface Visit {
  index: number;
  post: string;
  arrivedAt: number;
  reviewedBy: string[];
}

export function visits(state: State, record: Case): Visit[] {
  const start = record.travel.checkedInAt;
  if (start === undefined) return [];
  const first = findReach(state.catalog, record.plan.legs[0].reach).custodian;
  const rows: Visit[] = [{ index: 0, post: record.request.from, arrivedAt: start, reviewedBy: [first] }];
  for (const crossing of record.travel.crossings) {
    const leg = record.plan.legs[crossing.leg];
    const reviewer = findReach(state.catalog, leg.reach).custodian;
    rows.push({ index: crossing.leg + 1, post: leg.to, arrivedAt: crossing.leftAt, reviewedBy: [reviewer] });
  }
  return rows;
}

function surveyActor(state: State, record: Case, actor: string) {
  const escort = state.catalog.escorts.find(item => item.id === record.plan.escort);
  requireCondition(record.request.owner === actor || escort?.principals.includes(actor),
    'actor-not-allowed', '只有本队申请人或引导员能提交踏勘记录', 403);
}

function observerVisit(state: State, record: Case, observed: Observation) {
  const visit = visits(state, record)[observed.visit];
  requireCondition(visit && visit.post === observed.post,
    'unvisited-post', '请选实际到访的站点及到访序号', 409);
  return visit;
}

export function registerObservation(state: State, actor: string, observed: Observation) {
  const record = findCase(state, observed.case);
  verifyRevision(record, observed.revision);
  surveyActor(state, record, actor);
  requireCondition(record.travel.checkedInAt !== undefined &&
    (record.phase === 'active' || record.travel.finishedAt !== undefined),
    'wrong-phase', '没有到访材料，不能记录现场情况', 409);
  requireCondition(!state.dossier.closeouts.some(item => item.case === observed.case),
    'dossier-sealed', '交班凭单已封存', 409);
  requireCondition(!state.dossier.observations.some(item => item.id === observed.id),
    'duplicate-observation', '该观察编号已被采用', 409);
  const visit = observerVisit(state, record, observed);
  requireCondition(observed.severity !== 'urgent' || observed.refs.length > 0,
    'missing-evidence', '紧急发现需给出至少一份材料指纹', 409);
  state.dossier.observations.push(observed);
  for (const recipient of visit.reviewedBy) {
    send(state, recipient, record, 'field-observation', observed.id + ' ' + observed.severity);
  }
  include(state, actor, 'observation-recorded', {
    observation: observed.id, post: visit.post, visit: visit.index, severity: observed.severity,
  }, record);
  return observed;
}

function observation(state: State, ref: string) {
  const item = state.dossier.observations.find(entry => entry.id === ref);
  requireCondition(item, 'missing-observation', '找不到现场观察', 404);
  return item;
}

export function reviewObservation(state: State, actor: string, ref: string, result: Review['result'], note: string) {
  const observed = observation(state, ref);
  const record = findCase(state, observed.case);
  const visit = observerVisit(state, record, observed);
  requireCondition(visit.reviewedBy.includes(actor) && principal(state.catalog, actor).role === 'custodian',
    'actor-not-allowed', '只能由该到访记录关联的路段管理人复核', 403);
  requireCondition(!state.dossier.closeouts.some(item => item.case === observed.case),
    'dossier-sealed', '交班凭单已封存', 409);
  const item = { observation: ref, result, note, by: actor, at: state.lastAt };
  state.dossier.reviews.push(item);
  include(state, actor, 'observation-reviewed', { observation: ref, result }, record);
  send(state, observed.author, record, 'field-review', ref + ' ' + result);
  return item;
}

export function dossierFor(state: State, record: Case) {
  const observations = state.dossier.observations.filter(entry =>
    entry.case === record.request.id && entry.revision === record.revision);
  const ids = new Set(observations.map(entry => entry.id));
  const reviews = state.dossier.reviews.filter(row => ids.has(row.observation));
  const latest = new Map(reviews.map(item => [item.observation, item]));
  const closed = state.dossier.closeouts.find(entry => entry.case === record.request.id) ?? null;
  return { visits: visits(state, record), observations, reviews, latest, closed };
}

function openFindings(observations: Observation[], reviews: Map<string, Review>) {
  return observations.filter(observed => observed.severity !== 'routine' &&
    reviews.get(observed.id)?.result !== 'accept').map(observed => observed.id).sort(ordinal);
}

export function sealDossier(state: State, actor: string, ref: string, revision: number) {
  requireCondition(principal(state.catalog, actor).role === 'dispatcher',
    'actor-not-allowed', '只有调度员可签发交班凭单', 403);
  const record = findCase(state, ref);
  verifyRevision(record, revision);
  requireCondition(record.travel.finishedAt !== undefined && record.receipt &&
    (record.phase === 'completed' || record.phase === 'cancelled'),
    'wrong-phase', '现场出入口交接完成后方可签发凭单', 409);
  const current = dossierFor(state, record);
  requireCondition(!current.closed, 'dossier-sealed', '已有签发凭单', 409);
  const covered = new Set(current.observations.filter(observed => current.latest.get(observed.id)?.result === 'accept')
    .map(observed => observed.visit));
  const plannedMilestones = new Set(record.request.milestones);
  const missing = current.visits.filter(visit => plannedMilestones.has(visit.post) && !covered.has(visit.index));
  requireCondition(!missing.length, 'unreviewed-milestone',
    '已到访的经停点仍无复核通过材料：' + missing.map(item => item.post).join('、'), 409);
  const open = openFindings(current.observations, current.latest);
  requireCondition(!current.observations.some(item => item.severity === 'urgent' && open.includes(item.id)),
    'unreviewed-urgent', '仍有紧急观察等待处理', 409);
  const body = {
    case: ref,
    revision: record.revision,
    permit: record.receipt.digest,
    parties: record.request.party,
    outcome: (record.phase === 'completed' ? 'complete' : 'partial') as Closeout['outcome'],
    visited: current.visits.map(visit => visit.post),
    openFindings: open,
    observations: current.observations.map(item => item.id).sort(ordinal),
    reviewDigest: fingerprint({ visits: current.visits, data: current.observations, review: current.reviews }),
    issuedAt: state.lastAt,
    issuedBy: actor,
  };
  const document = { ...body, issueDigest: fingerprint(body) };
  state.dossier.closeouts.push(document);
  include(state, actor, 'dossier-sealed', { digest: document.issueDigest }, record);
  send(state, record.request.owner, record, 'field-closeout', document.issueDigest);
  return document;
}
