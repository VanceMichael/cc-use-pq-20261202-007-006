import { isForked, ordinal, overlaps } from '../domain/model.js';
import type { Case, Interval, Itinerary, State } from '../domain/model.js';

export interface ScenarioConflict {
  scenario: string;
  kind: 'reach-capacity' | 'escort-busy';
  reach: string | null;
  escort: string | null;
  at: number;
  cases: string[];
  detail: string;
}

export const clearCondition = 'clear';

interface Participant {
  id: string;
  party: number;
  plan: Itinerary;
}

/**
 * 情景条件集合：始终包含晴天基准，以及所有已签发主备许可中出现过的通知条件。
 * 待签发的候选许可一并纳入，确保新承诺与既有承诺同情景可共存。
 */
export function scenarioConditions(state: State, candidate?: Case): string[] {
  const conditions = new Set<string>([clearCondition]);
  const consider = (record: Case) => {
    if (!isForked(record)) return;
    for (const branch of record.branches) {
      if (branch.status === 'reserved' || branch.status === 'chosen') conditions.add(branch.condition);
    }
  };
  for (const record of state.cases) {
    if (record.phase === 'issued' || record.phase === 'active') consider(record);
  }
  if (candidate) consider(candidate);
  return [...conditions].sort(ordinal);
}

/**
 * 某一通知情景下，各队真正会走的路线。
 * - 只对照已签发（issued/active）的硬承诺；held 仍是可到期或撤销的临时占位，
 *   其共同路段容量由占用台账单独约束，不在情景层面制造假冲突；
 * - 待签发候选以其当前分支状态参与模拟；
 * - 主备许可按条件命中对应分支；没有专属分支的情景退回主分支（晴天基准）；
 * - 已选定的许可只保留兑现的一支。
 */
export function participantsUnder(state: State, condition: string, candidate?: Case): Participant[] {
  const result: Participant[] = [];
  const consider = (record: Case) => {
    if (!isForked(record)) {
      result.push({ id: record.request.id, party: record.request.party, plan: record.plan });
      return;
    }
    let branch = record.branches.find(item => item.condition === condition &&
      (item.status === 'reserved' || item.status === 'chosen'));
    if (!branch && condition === clearCondition) {
      branch = record.branches.find(item => item.primary &&
        (item.status === 'reserved' || item.status === 'chosen'));
    }
    if (branch) result.push({ id: record.request.id, party: record.request.party, plan: branch.plan });
  };
  for (const record of state.cases) {
    if (!(record.phase === 'issued' || record.phase === 'active')) continue;
    consider(record);
  }
  if (candidate) consider(candidate);
  return result;
}

function reachConflicts(state: State, condition: string, participants: Participant[]): ScenarioConflict[] {
  const conflicts: ScenarioConflict[] = [];
  for (const reach of state.catalog.reaches) {
    const touches = participants.flatMap(item =>
      item.plan.legs.filter(leg => leg.reach === reach.id)
        .map(leg => ({ id: item.id, party: item.party, leg })));
    if (touches.length < 2) continue;
    const points = new Set<number>();
    for (const touch of touches) {
      points.add(touch.leg.start);
      points.add(touch.leg.end);
    }
    for (const at of [...points].sort((a, b) => a - b)) {
      const present = touches.filter(touch => touch.leg.start <= at && at < touch.leg.end);
      const people = present.reduce((sum, touch) => sum + touch.party, 0);
      if (people > reach.capacity) {
        conflicts.push({
          scenario: condition, kind: 'reach-capacity', reach: reach.id, escort: null, at,
          cases: present.map(touch => touch.id).sort(ordinal),
          detail: people + ' 人超过 ' + reach.id + ' 容量 ' + reach.capacity,
        });
      }
    }
  }
  return conflicts;
}

function escortGroups(state: State) {
  const groups = new Map<string, { principals: Set<string> }>();
  for (const escort of state.catalog.escorts) groups.set(escort.id, { principals: new Set(escort.principals) });
  return groups;
}

function escortConflicts(state: State, condition: string, participants: Participant[]): ScenarioConflict[] {
  const conflicts: ScenarioConflict[] = [];
  const groups = escortGroups(state);
  const lanes = participants.map(item => ({ id: item.id, plan: item.plan }));
  for (let i = 0; i < lanes.length; i++) {
    for (let j = i + 1; j < lanes.length; j++) {
      const a = lanes[i];
      const b = lanes[j];
      if (a.plan.escort !== b.plan.escort) {
        const left = groups.get(a.plan.escort);
        const right = groups.get(b.plan.escort);
        const shared = [...left!.principals].some(person => right!.principals.has(person));
        if (!shared) continue;
      }
      const windowA: Interval = { start: a.plan.start, end: a.plan.end };
      const windowB: Interval = { start: b.plan.start, end: b.plan.end };
      if (overlaps(windowA, windowB)) {
        conflicts.push({
          scenario: condition, kind: 'escort-busy', reach: null,
          escort: a.plan.escort === b.plan.escort ? a.plan.escort : a.plan.escort + '|' + b.plan.escort,
          at: Math.max(a.plan.start, b.plan.start),
          cases: [a.id, b.id].sort(ordinal),
          detail: '同一引导人在该情景下要同时带两支队伍',
        });
      }
    }
  }
  return conflicts;
}

const conflictOrder = (a: ScenarioConflict, b: ScenarioConflict) =>
  ordinal(a.scenario, b.scenario) || a.at - b.at || ordinal(a.kind, b.kind) ||
  ordinal(a.reach ?? '', b.reach ?? '') || ordinal(a.cases.join(','), b.cases.join(','));

/**
 * 评估所有通知情景下的可兑现性。同情景内冲突的主备承诺不能同时签发。
 * candidate 为待签发许可时，以其分支参与模拟，但不重复计入已在台账中的自身记录。
 */
export function evaluateScenarios(state: State, candidate?: Case): ScenarioConflict[] {
  const conflicts: ScenarioConflict[] = [];
  for (const condition of scenarioConditions(state, candidate)) {
    const participants = participantsUnder(state, condition, candidate)
      .filter(item => !(candidate && item.id === candidate.request.id &&
        state.cases.some(record => record.request.id === candidate.request.id &&
          (record.phase === 'issued' || record.phase === 'active'))));
    conflicts.push(...reachConflicts(state, condition, participants));
    conflicts.push(...escortConflicts(state, condition, participants));
  }
  return conflicts.sort(conflictOrder);
}

export function explainConflicts(conflicts: ScenarioConflict[]) {
  return conflicts.map(item =>
    '情景 ' + item.scenario + '：' + item.cases.join('、') + ' 在第 ' + item.at +
    ' 分钟' + (item.reach ? ' 争用 ' + item.reach : ' 争用引导 ' + item.escort) +
    '（' + item.detail + '）');
}
