import { createHash } from 'node:crypto';
import { findReach, isForked, ordinal, principal, requireCondition } from '../domain/model.js';
import type { Case, Itinerary, State } from '../domain/model.js';

export function fingerprint(value: unknown): string {
  const encode = (part: unknown): string => {
    if (part === null || typeof part !== 'object') return JSON.stringify(part);
    if (Array.isArray(part)) return '[' + part.map(encode).join(',') + ']';
    const sorted = Object.entries(part).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => ordinal(a, b));
    return '{' + sorted.map(([key, item]) => JSON.stringify(key) + ':' + encode(item)).join(',') + '}';
  };
  return createHash('sha256').update(encode(value)).digest('hex');
}

export function include(state: State, actor: string, type: string, data?: unknown, record?: Case) {
  state.history.push({
    number: state.history.length + 1,
    at: state.lastAt,
    actor,
    type,
    case: record?.request.id,
    revision: record?.revision,
    data,
  });
}

export function send(state: State, recipient: string, record: Case, kind: string, detail: string) {
  state.outbox.push({
    id: state.outbox.length + 1,
    recipient,
    case: record.request.id,
    kind,
    detail,
    revision: record.revision,
    queuedAt: state.lastAt,
  });
}

export function holders(state: State, record: Case) {
  if (isForked(record)) {
    const escorts = record.branches.map(branch =>
      state.catalog.escorts.find(item => item.id === branch.plan.escort));
    const people = new Set<string>([
      record.request.owner,
      ...record.requiredConfirmers,
      ...record.branches.flatMap(branch => branch.requiredConfirmers),
      ...escorts.flatMap(escort => escort?.principals ?? []),
    ]);
    return [...people].sort(ordinal);
  }
  const escort = state.catalog.escorts.find(item => item.id === record.plan.escort);
  return [...new Set([
    record.request.owner, ...record.requiredConfirmers, ...escort?.principals ?? [],
  ])].sort(ordinal);
}

export function broadcast(state: State, record: Case, kind: string, detail: string) {
  for (const recipient of holders(state, record)) send(state, recipient, record, kind, detail);
}

export function requiredConfirmers(state: State, plan: Itinerary) {
  return [...new Set(plan.legs.map(leg => findReach(state.catalog, leg.reach).custodian))].sort(ordinal);
}

export function roleIs(state: State, actor: string, role: ReturnType<typeof principal>['role']) {
  requireCondition(principal(state.catalog, actor).role === role,
    'actor-not-allowed', '此操作须由角色 ' + role + ' 执行', 403);
}

export function verifyRevision(record: Case, revision: number) {
  requireCondition(record.revision === revision, 'stale-revision', '踏勘方案已更新，请重新读取版本', 409);
}

export function acknowledge(state: State, actor: string, delivery: number) {
  const item = state.outbox[delivery - 1];
  requireCondition(item && item.recipient === actor, 'missing-delivery', '未找到该通知', 404);
  if (item.acceptedAt === undefined) {
    item.acceptedAt = state.lastAt;
    include(state, actor, 'delivery-acknowledged', { delivery });
  }
  return item;
}

export interface ReceiptMaterial {
  case: string;
  request: Case['request'];
  revision: number;
  issuedAt: number;
  by: string;
  plan: Case['plan'];
  confirmedBy: string[];
  confirmations: Record<string, number>;
  branches?: Array<{
    id: string;
    condition: string;
    primary: boolean;
    plan: Case['plan'];
    confirmedBy: string[];
    confirmations: Record<string, number>;
  }>;
  selection?: Case['selection'];
}

export function receiptMaterial(record: Case, issuedAt: number, by: string): ReceiptMaterial {
  const confirmedBy = Object.keys(record.confirmations).sort(ordinal);
  const base: ReceiptMaterial = {
    case: record.request.id,
    request: record.request,
    revision: record.revision,
    issuedAt,
    by,
    plan: record.plan,
    confirmedBy,
    confirmations: record.confirmations,
  };
  if (!isForked(record)) return base;
  // 凭证固化签发时刻的两支承诺；事后选择不改变签发指纹，选择依据另存在 record.selection。
  return {
    ...base,
    branches: record.branches.map(branch => ({
      id: branch.id,
      condition: branch.condition,
      primary: branch.primary,
      plan: branch.plan,
      confirmedBy: Object.keys(branch.confirmations).sort(ordinal),
      confirmations: branch.confirmations,
    })),
  };
}
