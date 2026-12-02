import { id } from '../domain/input.js';
import { canRead, findCase, ordinal, principal, requireCondition } from '../domain/model.js';
import type { State } from '../domain/model.js';
import { dossierFor } from '../workflow/dossier.js';
import { fingerprint, receiptMaterial } from '../workflow/journal.js';

export function viewDossier(state: State, actor: string, caseRef: string) {
  const record = findCase(state, id(caseRef, 'case'));
  requireCondition(canRead(record, state.catalog, actor), 'actor-not-allowed', '不能查看此踏勘档案', 403);
  const current = dossierFor(state, record);
  const keeper = principal(state.catalog, actor).role === 'custodian';
  const visits = current.visits.filter(visit => !keeper || visit.reviewedBy.includes(actor));
  const visible = new Set(visits.map(visit => visit.index));
  const observations = current.observations.filter(observed => visible.has(observed.visit));
  const ids = new Set(observations.map(observation => observation.id));
  const review = current.reviews.filter(row => ids.has(row.observation));
  return {
    version: state.version,
    phase: record.phase,
    case: caseRef,
    revision: record.revision,
    visits,
    observations,
    reviews: review,
    closeout: current.closed && keeper ? {
      issuedAt: current.closed.issuedAt, outcome: current.closed.outcome,
      issueDigest: current.closed.issueDigest,
    } : current.closed,
  };
}

export function portableCloseout(state: State, actor: string, caseRef: string) {
  const record = findCase(state, id(caseRef, 'case'));
  const person = principal(state.catalog, actor);
  requireCondition(person.role === 'dispatcher' || record.request.owner === actor,
    'actor-not-allowed', '只有调度员和本队申请人可导出完整凭单', 403);
  const current = dossierFor(state, record);
  requireCondition(current.closed && record.receipt, 'dossier-open', '交班凭单尚未签发', 409);
  const { issueDigest, ...claims } = current.closed;
  const evidence = { visits: current.visits, data: current.observations, review: current.reviews };
  const permit = { ...record.receipt };
  const material = receiptMaterial(record, permit.issuedAt, permit.by);
  requireCondition(issueDigest === fingerprint(claims) &&
    current.closed.reviewDigest === fingerprint(evidence) &&
    current.closed.permit === permit.digest && fingerprint(material) === permit.digest,
    'integrity-failure', '交班凭单与台账内的证据不一致', 500);
  return { schema: 1, closeout: current.closed, permit, material, evidence };
}

function proofLinks(root: Record<string, unknown>, rows: unknown) {
  if (!Array.isArray(rows) || !Array.isArray(root.visits)) return false;
  if (root.visits.length > 361 || rows.length > 100_000) return false;
  const visits = new Map<number, string>();
  for (const candidate of Array.isArray(root.visits) ? root.visits : []) {
    if (!candidate || typeof candidate.index !== 'number' || typeof candidate.post !== 'string' ||
      visits.has(candidate.index)) return false;
    visits.set(candidate.index, candidate.post);
  }
  const references = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || references.has(row.id) || visits.get(row.visit) !== row.post) {
      return false;
    }
    references.add(row.id);
  }
  return Array.isArray(root.review) && root.review.every(row => row && references.has(row.observation)) &&
    visits.size > 0;
}

export function verifyCompletion(input: unknown) {
  function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  }
  const root = object(input);
  const closeout = object(root?.closeout);
  const permit = object(root?.permit);
  const evidence = object(root?.evidence);
  const material = object(root?.material);
  requireCondition(root?.schema === 1 && closeout && permit && evidence && material,
    'bad-export', '交班凭单格式不完整', 400);
  const { issueDigest, ...actual } = closeout;
  const validDigest = typeof issueDigest === 'string' && fingerprint(actual) === issueDigest;
  const materialDigest = fingerprint(evidence);
  const validEvidence = closeout.reviewDigest === materialDigest;
  const validPermit = typeof permit.digest === 'string' && permit.digest === closeout.permit &&
    permit.revision === closeout.revision && material.revision === permit.revision &&
    material.by === permit.by && material.case === closeout.case &&
    material.issuedAt === permit.issuedAt && fingerprint(material) === permit.digest;
  const plannedIds = closeout.observations;
  const data = evidence.data;
  const actualIds = Array.isArray(data) ? data.map(entry => object(entry)?.id) : [];
  const ordered = actualIds.every(item => typeof item === 'string') ? (actualIds as string[]).sort(ordinal) : null;
  const references = Array.isArray(plannedIds) && Array.isArray(data) &&
    plannedIds.every(item => typeof item === 'string') && ordered !== null &&
    plannedIds.length === data.length &&
    plannedIds.every((item, i) => item === ordered[i]);
  const visitLinks = proofLinks(evidence, data);
  return { valid: validDigest && validEvidence && validPermit && references && visitLinks,
    issueDigest, materialDigest, validDigest, validEvidence, validPermit, references, visitLinks };
}
