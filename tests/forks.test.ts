import assert from 'node:assert/strict';
import test from 'node:test';
import { Ledger } from '../src/service/ledger.js';
import type { Case, Catalog } from '../src/domain/model.js';
import { readCatalog } from '../src/domain/input.js';
import { occupancy } from '../src/service/views.js';
import { readiness } from '../src/routing/readiness.js';
import { fieldPacket } from '../src/service/reconciliation.js';
import { evaluateScenarios, participantsUnder } from '../src/routing/scenarios.js';
import { catalog, command, expectCode, request } from './support.js';
import { portableCloseout, verifyCompletion } from '../src/service/evidence-export.js';

const digest = 'a'.repeat(64);
const ref = (id: string, revision = 1) => ({ case: id, revision });
const forkBranches = [
  { id: 'dry', condition: 'clear', via: ['Stone'] },
  { id: 'wet', condition: 'waterlogged', via: ['Bypass'] },
];

function depot(tweak?: (source: Catalog) => void): Catalog {
  const source = catalog();
  tweak?.(source);
  return source;
}

function holdFork(ledger: Ledger, id: string, actor: string, at: number,
  overrides: Partial<ReturnType<typeof request>> = {}, expiresIn = 30): Case {
  return command(ledger, 'holdFork', actor, 'hold-fork-' + id, at, {
    request: request({ id, ...overrides }), expiresIn, branches: forkBranches,
  }).response.result as Case;
}

function confirmAll(ledger: Ledger, id: string, at: number, keepers = ['KeeperA', 'KeeperB', 'KeeperC']) {
  for (const [i, keeper] of keepers.entries()) {
    command(ledger, 'confirm', keeper, 'confirm-fork-' + id + '-' + i, at, ref(id));
  }
}

test('fork permit holds only the common segment before issue, then reserves both branches once signed', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1);
    assert.equal(held.phase, 'held');
    assert.deepEqual(held.branches!.map(branch => branch.plan.legs.map(leg => leg.reach)),
      [['Main', 'StoneBank'], ['Alternate', 'BypassBank']]);
    assert.deepEqual(held.requiredConfirmers, []);
    assert.deepEqual(held.branches!.map(branch => branch.requiredConfirmers),
      [['KeeperA', 'KeeperB'], ['KeeperC']]);
    // held 阶段高堤专属角落尚未计入台账
    assert.deepEqual(occupancy(ledger.snapshot(), 'KeeperC', 'Alternate', 18, 40).uses, []);
    confirmAll(ledger, 'Fork', 2);
    const issued = command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork')).response.result as Case;
    assert.equal(issued.phase, 'issued');
    assert.ok(issued.receipt);
    // 签发后两支各自的专属角落都计入
    const alternate = occupancy(ledger.snapshot(), 'KeeperC', 'Alternate', 18, 40).uses;
    assert.deepEqual(alternate.map(use => [use.id, use.start, use.end, use.people]), [['Fork', 20, 30, 4]]);
    const main = occupancy(ledger.snapshot(), 'KeeperA', 'Main', 18, 40).uses;
    assert.deepEqual(main.map(use => use.id), ['Fork']);
  } finally {
    ledger.close();
  }
});

test('a team sharing the common time window is charged only once per reach across both branches', () => {
  const source = depot();
  // 两支在 Main 上的区间若分别记账会重复计人；共用段只允许一队，验证合并后占用不翻倍。
  const main = source.reaches.find(reach => reach.id === 'Main')!;
  main.capacity = 4;
  const ledger = new Ledger(':memory:', source);
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1, { party: 4 });
    confirmAll(ledger, 'Fork', 2);
    command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork'));
    const bands = occupancy(ledger.snapshot(), 'KeeperA', 'Main', 18, 40).bands;
    const busy = bands.filter(band => band.planned > 0);
    assert.deepEqual(busy.map(band => [band.start, band.end, band.planned, band.remaining]),
      [[20, 25, 4, 0]]);
    assert.equal(held.branches!.length, 2);
  } finally {
    ledger.close();
  }
});

test('two fork permits whose wet backups collide under one notice cannot both be issued', () => {
  const source = depot(d => {
    for (const reach of d.reaches) {
      if (reach.id === 'Alternate' || reach.id === 'BypassBank') reach.capacity = 3;
    }
  });
  const ledger = new Ledger(':memory:', source);
  try {
    holdFork(ledger, 'ForkA', 'CrewA', 1, { party: 2 });
    holdFork(ledger, 'ForkB', 'CrewB', 2, { party: 2 });
    confirmAll(ledger, 'ForkA', 3);
    confirmAll(ledger, 'ForkB', 3);
    command(ledger, 'issue', 'Dispatch', 'issue-a', 4, ref('ForkA'));
    let blocked: unknown;
    try {
      command(ledger, 'issue', 'Dispatch', 'issue-b', 5, ref('ForkB'));
    } catch (error) {
      blocked = error;
    }
    assert.ok(blocked, '第二张主备许可应被拒绝');
    const conflict = blocked as { code: string; message: string };
    assert.equal(conflict.code, 'conditional-conflict');
    // 拒绝理由必须点名雨天高堤容量冲突，而不是泛化失败
    assert.match(conflict.message, /waterlogged/);
    assert.match(conflict.message, /Alternate|BypassBank/);
    // 第一张仍然有效，失败操作没有改动台账
    const first = ledger.snapshot().cases.find(item => item.request.id === 'ForkA')!;
    assert.equal(first.phase, 'issued');
    const second = ledger.snapshot().cases.find(item => item.request.id === 'ForkB')!;
    assert.equal(second.phase, 'held');
  } finally {
    ledger.close();
  }
});

test('two fork permits sharing one guide are rejected even when capacities would fit', () => {
  // 两个引导组共用同一引导人：晴天可各自错峰，但任一情景下同时出发都会争用引导。
  const source = depot(d => {
    d.escorts[1].principals = ['GuideA'];
  });
  const ledger = new Ledger(':memory:', source);
  try {
    holdFork(ledger, 'ForkA', 'CrewA', 1, { party: 2 });
    holdFork(ledger, 'ForkB', 'CrewB', 2, { party: 2 });
    confirmAll(ledger, 'ForkA', 3);
    confirmAll(ledger, 'ForkB', 3);
    command(ledger, 'issue', 'Dispatch', 'issue-a', 4, ref('ForkA'));
    let blocked: unknown;
    try {
      command(ledger, 'issue', 'Dispatch', 'issue-b', 5, ref('ForkB'));
    } catch (error) {
      blocked = error;
    }
    assert.ok(blocked, '共用引导人的第二张主备许可应被拒绝');
    const conflict = blocked as { code: string; message: string };
    assert.equal(conflict.code, 'conditional-conflict');
    assert.match(conflict.message, /引导|escort/);
  } finally {
    ledger.close();
  }
});

test('disjoint fork permits coexist in every scenario and both issue cleanly', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    holdFork(ledger, 'ForkA', 'CrewA', 1, { earliest: 20, deadline: 90 });
    holdFork(ledger, 'ForkB', 'CrewB', 2, { earliest: 60, deadline: 130 }, 40);
    confirmAll(ledger, 'ForkA', 3);
    confirmAll(ledger, 'ForkB', 3);
    command(ledger, 'issue', 'Dispatch', 'issue-a', 4, ref('ForkA'));
    const second = command(ledger, 'issue', 'Dispatch', 'issue-b', 5, ref('ForkB')).response.result as Case;
    assert.equal(second.phase, 'issued');
    assert.deepEqual(evaluateScenarios(ledger.snapshot()), []);
    assert.deepEqual(participantsUnder(ledger.snapshot(), 'waterlogged').map(item => item.id),
      ['ForkA', 'ForkB']);
  } finally {
    ledger.close();
  }
});

test('a notice touching only one fork branch blocks that branch without suspending the permit', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1);
    confirmAll(ledger, 'Fork', 2);
    command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork'));
    const announced = command(ledger, 'announce', 'KeeperA', 'rain', 4, {
      id: 'Rain', reach: 'Main', start: 18, end: 28, reason: '沿渠积水',
    }).response.result as { impacts: Array<{ case: string; suspended: boolean; branches: string[] }> };
    const impact = announced.impacts.find(item => item.case === 'Fork')!;
    assert.equal(impact.suspended, false);
    assert.deepEqual(impact.branches, ['dry']);
    const record = ledger.snapshot().cases[0];
    assert.equal(record.phase, 'issued');
    assert.deepEqual(record.branches![0].blockingClosures, ['Rain']);
    assert.deepEqual(record.branches![1].blockingClosures, []);
    const board = readiness(ledger.snapshot(), 'Dispatch', { start: 1, end: 60 }, false);
    const row = board.summary.find(item => item.id === 'Fork')!;
    assert.ok(row.issues.some(issue => issue.type === 'closure' && issue.references.includes('wet') === false
      && issue.references.includes('dry')));
  } finally {
    ledger.close();
  }
});

test('selecting a branch requires condition proof, releases the other branch, and locks the choice', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1);
    confirmAll(ledger, 'Fork', 2);
    const issued = command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork')).response.result as Case;
    command(ledger, 'announce', 'KeeperA', 'rain', 4, {
      id: 'Rain', reach: 'Main', start: 18, end: 28, reason: '沿渠积水',
    });
    // 无通知依据不能选择条件分支
    expectCode(() => command(ledger, 'select', 'Dispatch', 'select-no-proof', 5, {
      ...ref('Fork'), branch: 'wet', evidence: digest, reason: '试选',
    }), 'missing-condition-proof');
    // 引用无关通知会被拒绝
    command(ledger, 'announce', 'KeeperC', 'other', 5, {
      id: 'Other', reach: 'Alternate', start: 40, end: 44, reason: '别处封闭',
    });
    expectCode(() => command(ledger, 'select', 'Dispatch', 'select-wrong', 6, {
      ...ref('Fork'), branch: 'wet', evidence: digest, reason: '试选', notice: 'Other',
    }), 'condition-notice-mismatch');
    // 凭有效现场记录选择 wet
    const selected = command(ledger, 'select', 'Dispatch', 'select-wet', 7, {
      ...ref('Fork'), branch: 'wet', evidence: digest, reason: '现场积水照片', notice: 'Rain',
    }).response.result as Case;
    assert.deepEqual(selected.branches!.map(branch => [branch.id, branch.status]),
      [['dry', 'released'], ['wet', 'chosen']]);
    assert.equal(selected.selection!.branch, 'wet');
    assert.equal(selected.selection!.evidence, digest);
    assert.deepEqual(selected.plan.legs.map(leg => leg.reach), ['Alternate', 'BypassBank']);
    // 未选 dry 的时段立即释放
    assert.deepEqual(occupancy(ledger.snapshot(), 'KeeperA', 'Main', 18, 40).uses, []);
    // 选中 wet 的时段保留
    assert.deepEqual(occupancy(ledger.snapshot(), 'KeeperC', 'Alternate', 18, 40).uses.map(use => use.id), ['Fork']);
    // 同一凭证重复提交相反选择
    expectCode(() => command(ledger, 'select', 'Dispatch', 'select-reverse', 8, {
      ...ref('Fork'), branch: 'dry', evidence: digest, reason: '改主意',
    }), 'branch-already-chosen');
    // 原许可仍可查明两支承诺、条件依据与兑现分支
    assert.ok(issued.receipt);
    const packet = fieldPacket(ledger.snapshot(), 'KeeperC', 'Fork');
    assert.equal(packet.selection!.branch, 'wet');
    assert.equal(packet.branches!.find(branch => branch.id === 'dry')!.status, 'released');
  } finally {
    ledger.close();
  }
});

test('a fork permit cannot check in until a branch has been selected, then travels that branch', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1);
    confirmAll(ledger, 'Fork', 2);
    const issued = command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork')).response.result as Case;
    const receipt = { ...ref('Fork'), digest: issued.receipt!.digest };
    expectCode(() => command(ledger, 'checkIn', 'GuideA', 'early-checkin', issued.plan.start, receipt),
      'branch-not-chosen');
    const selected = command(ledger, 'select', 'Dispatch', 'select-dry', 4, {
      ...ref('Fork'), branch: 'dry', evidence: digest, reason: '天气正常',
    }).response.result as Case;
    const guide = selected.plan.escort === 'EastGuide' ? 'GuideA' : 'GuideB';
    command(ledger, 'checkIn', guide, 'checkin', selected.plan.start, receipt);
    for (const [leg, section] of selected.plan.legs.entries()) {
      command(ledger, 'enter', guide, 'enter-' + leg, section.start, { ...receipt, leg });
      command(ledger, 'leave', guide, 'leave-' + leg, section.end, { ...receipt, leg });
    }
    const done = command(ledger, 'finish', guide, 'finish', selected.plan.end,
      { ...receipt, disposition: 'normal' }).response.result as Case;
    assert.equal(done.phase, 'completed');
    assert.equal(done.selection!.branch, 'dry');
  } finally {
    ledger.close();
  }
});

test('fork permits reject replanning and invalid branch inputs', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    holdFork(ledger, 'Fork', 'CrewA', 1);
    expectCode(() => command(ledger, 'recover', 'Dispatch', 'recover-fork', 2, {
      ...ref('Fork'), expiresIn: 10,
    }), 'fork-not-replanable');
    // 分支必须恰好两支、条件互不相同
    expectCode(() => command(ledger, 'holdFork', 'CrewB', 'bad-branch', 2, {
      request: request({ id: 'Bad' }), expiresIn: 20,
      branches: [forkBranches[0], { ...forkBranches[0], id: 'wet' }],
    }), 'duplicate-item');
    // 两支路线完全相同则无主备意义
    expectCode(() => command(ledger, 'holdFork', 'CrewB', 'same-branch', 2, {
      request: request({ id: 'Same' }), expiresIn: 20,
      branches: [
        { id: 'one', condition: 'clear', via: ['Stone'] },
        { id: 'two', condition: 'waterlogged', via: ['Stone'] },
      ],
    }), 'identical-branches');
  } finally {
    ledger.close();
  }
});

test('a completed fork permit seals and exports a closeout whose permit digest still verifies', () => {
  const ledger = new Ledger(':memory:', depot());
  try {
    const held = holdFork(ledger, 'Fork', 'CrewA', 1);
    confirmAll(ledger, 'Fork', 2);
    const issued = command(ledger, 'issue', 'Dispatch', 'issue-fork', 3, ref('Fork')).response.result as Case;
    const selected = command(ledger, 'select', 'Dispatch', 'select-dry', 4, {
      ...ref('Fork'), branch: 'dry', evidence: digest, reason: '天气正常',
    }).response.result as Case;
    const guide = selected.plan.escort === 'EastGuide' ? 'GuideA' : 'GuideB';
    const receipt = { ...ref('Fork'), digest: issued.receipt!.digest };
    command(ledger, 'checkIn', guide, 'in', selected.plan.start, receipt);
    for (const [leg, section] of selected.plan.legs.entries()) {
      command(ledger, 'enter', guide, 'e' + leg, section.start, { ...receipt, leg });
      command(ledger, 'leave', guide, 'l' + leg, section.end, { ...receipt, leg });
    }
    command(ledger, 'finish', guide, 'fin', selected.plan.end, { ...receipt, disposition: 'normal' });
    command(ledger, 'seal', 'Dispatch', 'seal', selected.plan.end, ref('Fork'));
    const document = portableCloseout(ledger.snapshot(), 'CrewA', 'Fork');
    assert.equal(document.closeout.outcome, 'complete');
    assert.equal(document.closeout.permit, issued.receipt!.digest);
    // 双分支许可的签发材料含两支承诺，指纹与台账内凭证一致并可离线核验
    assert.equal(verifyCompletion(document).valid, true);
    assert.deepEqual(document.material.branches!.map(branch => branch.id), ['dry', 'wet']);
    assert.equal(document.material.selection, undefined);
    // 兑现分支与条件依据仍可在台账记录中查明
    const stored = ledger.snapshot().cases.find(item => item.request.id === 'Fork')!;
    assert.equal(stored.selection!.branch, 'dry');
    assert.equal(stored.branches!.find(branch => branch.id === 'wet')!.status, 'released');
  } finally {
    ledger.close();
  }
});
