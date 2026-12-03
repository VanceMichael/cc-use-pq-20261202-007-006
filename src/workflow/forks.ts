import { array, fields, id, int, obj, string } from '../domain/input.js';
import {
  findCase, findBranch, isForked, liveBranches, ordinal, principal, requireCondition,
} from '../domain/model.js';
import type {
  BranchState, Case, Itinerary, Request, State,
} from '../domain/model.js';
import { blockage, sharedReaches } from '../routing/availability.js';
import { plan } from '../routing/planner.js';
import { evaluateScenarios, explainConflicts } from '../routing/scenarios.js';
import {
  broadcast, fingerprint, include, receiptMaterial, requiredConfirmers, roleIs, send, verifyRevision,
} from './journal.js';

export interface ForkDraft {
  id: string;
  condition: string;
  via: string[];
}

export function readForks(data: Record<string, unknown>, state: State): ForkDraft[] {
  requireCondition(data.branches !== undefined, 'invalid-array', 'branches 为必填项', 400);
  const drafts = array(data.branches, 'branches', 2, 2, (raw, label) => {
    const item = obj(raw, label);
    fields(item, ['id', 'condition', 'via'], label);
    return {
      id: id(item.id, label + '.id'),
      condition: string(item.condition, label + '.condition', 1, 40),
      via: array(item.via ?? [], label + '.via', 0, 8, (value, path) => id(value, path)),
    };
  });
  const branchIds = new Set<string>();
  const conditions = new Set<string>();
  for (const draft of drafts) {
    requireCondition(!branchIds.has(draft.id), 'duplicate-item', '分支编号重复', 400);
    requireCondition(!conditions.has(draft.condition), 'duplicate-item', '分支触发条件重复', 400);
    branchIds.add(draft.id);
    conditions.add(draft.condition);
    const names = new Set(state.catalog.posts.map(post => post.id));
    requireCondition(draft.via.every(post => names.has(post)), 'invalid-reference', '分支经停点未登记', 400);
  }
  return drafts;
}

function planBranch(state: State, request: Request, draft: ForkDraft, caseId: string): Itinerary {
  const subRequest: Request = { ...request, milestones: [...request.milestones, ...draft.via] };
  const found = plan(state, subRequest, state.lastAt, caseId);
  requireCondition(found.plan, 'no-feasible-itinerary',
    '分支 ' + draft.id + ' 没有同时满足路段开放、人数、经停点和引导资格的时段', 409);
  return found.plan;
}

function reachKey(itinerary: Itinerary) {
  return itinerary.legs.map(leg => leg.reach).join('/');
}

export function holdFork(state: State, actor: string, request: Request, expiresIn: number, drafts: ForkDraft[]): Case {
  roleIs(state, actor, 'crew');
  requireCondition(request.owner === actor, 'wrong-owner', '不能替另一团队占位', 403);
  requireCondition(!state.cases.some(item => item.request.id === request.id),
    'duplicate-case', '申请编号已经使用', 409);
  const [primaryDraft, backupDraft] = drafts;
  const primary = planBranch(state, request, primaryDraft, request.id);
  const backup = planBranch(state, request, backupDraft, request.id);
  requireCondition(reachKey(primary) !== reachKey(backup),
    'identical-branches', '两支路线完全相同，不需要主备许可', 409);

  const provisional: Case = {
    request,
    phase: 'held',
    revision: 1,
    plan: primary,
    holdUntil: 0,
    superseded: [],
    requiredConfirmers: [],
    confirmations: {},
    suspensions: [],
    travel: { cursor: 0, crossings: [] },
    changedAt: state.lastAt,
    branches: [],
  };
  state.cases.push(provisional);
  const build = (draft: ForkDraft, itinerary: Itinerary, isPrimary: boolean): BranchState => ({
    id: draft.id,
    condition: draft.condition,
    primary: isPrimary,
    plan: itinerary,
    requiredConfirmers: requiredConfirmers(state, itinerary),
    confirmations: {},
    blockingClosures: [],
    status: 'reserved',
  });
  const branches = [build(primaryDraft, primary, true), build(backupDraft, backup, false)];
  provisional.branches = branches;

  const shared = new Set(sharedReaches(provisional as Case & { branches: BranchState[] }));
  const common = new Set<string>();
  const branchOwners = new Map<string, Set<string>>();
  for (const branch of branches) {
    const owners = new Set<string>();
    for (const leg of branch.plan.legs) {
      const custodian = state.catalog.reaches.find(reach => reach.id === leg.reach)!.custodian;
      if (shared.has(leg.reach)) common.add(custodian);
      else owners.add(custodian);
    }
    branchOwners.set(branch.id, owners);
    branch.requiredConfirmers = [...owners].sort(ordinal);
  }
  provisional.requiredConfirmers = [...common].sort(ordinal);
  provisional.holdUntil = Math.min(state.lastAt + expiresIn,
    ...branches.map(branch => branch.plan.start));

  include(state, actor, 'fork-hold-created', {
    branches: branches.map(branch => ({
      id: branch.id, condition: branch.condition, primary: branch.primary,
      itinerary: branch.plan, shared: [...shared].sort(ordinal),
    })),
    holdUntil: provisional.holdUntil,
  }, provisional);
  const recipients = new Set<string>([...common,
    ...branches.flatMap(branch => branch.requiredConfirmers)]);
  for (const custodian of recipients) {
    send(state, custodian, provisional, 'confirmation-requested', '待确认主备许可经过的路段');
  }
  return provisional;
}

/**
 * 确认路段：共同路段记入许可级确认，分支专属路段记入对应分支。
 */
export function applyConfirmation(state: State, actor: string, record: Case & { branches: BranchState[] }) {
  if (Object.hasOwn(record.confirmations, actor)) return;
  for (const branch of record.branches) {
    if (branch.requiredConfirmers.includes(actor) && !Object.hasOwn(branch.confirmations, actor)) {
      branch.confirmations[actor] = state.lastAt;
    }
  }
  if (record.requiredConfirmers.includes(actor)) {
    record.confirmations[actor] = state.lastAt;
  }
  record.changedAt = state.lastAt;
  const reaches = record.branches.flatMap(branch =>
    branch.plan.legs.filter(leg =>
      state.catalog.reaches.find(reach => reach.id === leg.reach)?.custodian === actor)
      .map(leg => leg.reach));
  include(state, actor, 'reach-confirmed', { reaches: [...new Set(reaches)].sort(ordinal) }, record);
}

export function forkConfirmationsComplete(record: Case & { branches: BranchState[] }) {
  const sharedDone = record.requiredConfirmers.every(id => Object.hasOwn(record.confirmations, id));
  const branchDone = record.branches.every(branch =>
    branch.requiredConfirmers.every(id => Object.hasOwn(branch.confirmations, id)));
  return sharedDone && branchDone;
}

export function forkBlockedClosures(state: State, branch: BranchState): string[] {
  const ids: string[] = [];
  for (const leg of branch.plan.legs) {
    for (const closure of blockage(state.closures, leg.reach, leg)) ids.push(closure.id);
  }
  return [...new Set(ids)].sort(ordinal);
}

/**
 * 签发主备许可：两支路线都不能处于封闭中，且所有通知情景下的承诺都必须可兑现。
 */
export function issueForkChecks(state: State, record: Case & { branches: BranchState[] }) {
  for (const branch of record.branches) {
    const blocking = forkBlockedClosures(state, branch);
    requireCondition(!blocking.length, 'closed-reach',
      '分支 ' + branch.id + ' 路线已遇封闭，不能签发：' + blocking.join('、'), 409);
  }
  const conflicts = evaluateScenarios(state, record);
  requireCondition(!conflicts.length, 'conditional-conflict',
    '主备承诺在同一通知情景下冲突，不能都算作可兑现：' + explainConflicts(conflicts).join('；'), 409);
}

export interface SelectionInput {
  case: string;
  revision: number;
  branch: string;
  evidence: string;
  reason: string;
  notice?: string;
}

function evidenceDigest(value: unknown): string {
  requireCondition(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
    'invalid-digest', '现场记录指纹格式错误', 400);
  return value;
}

export function readSelection(data: Record<string, unknown>): SelectionInput {
  fields(data, ['case', 'revision', 'branch', 'evidence', 'reason', 'notice'], 'input');
  const notice = data.notice === undefined || data.notice === null ? undefined : id(data.notice, 'notice');
  return {
    case: id(data.case, 'case'),
    revision: int(data.revision, 'revision', 1),
    branch: id(data.branch, 'branch'),
    evidence: evidenceDigest(data.evidence),
    reason: string(data.reason, 'reason', 1, 300),
    notice,
  };
}

/**
 * 现场选择兑现分支：
 * - 提交能证明条件成立的现场记录指纹；
 * - 非主分支须引用一条仍有效的、与其触发条件相符的封闭通知；
 * - 选定后另一支立即释放，调度员可立刻把时段安排给新队伍；
 * - 同一凭证重复提交相反选择会得到可解释的拒绝。
 */
export function select(state: State, actor: string, input: SelectionInput): Case {
  const role = principal(state.catalog, actor).role;
  const record = findCase(state, input.case);
  verifyRevision(record, input.revision);
  requireCondition(isForked(record), 'not-forked', '该许可不是主备许可，没有可选分支', 409);
  requireCondition(role === 'dispatcher' ||
    record.branches.some(branch =>
      state.catalog.escorts.find(escort => escort.id === branch.plan.escort)?.principals.includes(actor)),
    'actor-not-allowed', '只有调度员或本许可的引导员能现场选定路线', 403);
  requireCondition(record.phase === 'issued' && record.receipt,
    'wrong-phase', '只有已签发且未出发的主备许可可以选择分支', 409);
  requireCondition(!record.selection, 'branch-already-chosen',
    '分支已经选定为 ' + record.selection?.branch + '，不能再改走另一支', 409);

  const chosen = findBranch(record, input.branch);
  requireCondition(chosen.status === 'reserved', 'branch-unavailable',
    '分支 ' + chosen.id + ' 已释放，不能选择', 409);
  const blocking = forkBlockedClosures(state, chosen);
  requireCondition(!blocking.length, 'branch-blocked',
    '所选分支当前被封闭通知阻挡：' + blocking.join('、'), 409);

  if (!chosen.primary) {
    requireCondition(input.notice, 'missing-condition-proof',
      '选择条件分支必须引用证明现场条件成立的封闭通知', 409);
    const notice = state.closures.find(item => item.id === input.notice);
    requireCondition(notice && notice.liftedAt === undefined, 'missing-condition-proof',
      '引用的通知不存在或已解除，不能证明条件成立', 409);
    // 通知须命中所避开的其他分支，证明改走本分支的条件确实成立。
    const avoided = record.branches.filter(branch => branch.id !== chosen.id);
    const justifies = avoided.some(branch =>
      branch.plan.legs.some(leg =>
        blockage(state.closures, leg.reach, { start: leg.start, end: leg.end })
          .some(item => item.id === input.notice)));
    requireCondition(justifies, 'condition-notice-mismatch',
      '引用的通知没有阻断其他分支，不能作为选择本分支的条件依据', 409);
  }

  for (const branch of record.branches) {
    if (branch.id === chosen.id) branch.status = 'chosen';
    else branch.status = 'released';
  }
  record.selection = {
    branch: chosen.id,
    condition: chosen.condition,
    at: state.lastAt,
    by: actor,
    evidence: input.evidence,
    reason: input.reason,
    notice: input.notice,
  };
  record.plan = chosen.plan;
  record.changedAt = state.lastAt;

  const released = record.branches.filter(branch => branch.status === 'released').map(branch => branch.id);
  include(state, actor, 'branch-selected', {
    selection: record.selection, released, receipt: record.receipt.digest,
  }, record);
  broadcast(state, record, 'branch-selected',
    '已按现场记录选择 ' + chosen.id + '，未选分支 ' + released.join('、') + ' 的时段已释放');
  return record;
}

export function anyBranchStart(record: Case & { branches: BranchState[] }): number {
  return Math.min(...liveBranches(record).map(branch => branch.plan.start));
}
