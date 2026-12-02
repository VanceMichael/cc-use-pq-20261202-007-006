import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readCatalog } from '../src/domain/input.js';
import type { Case, Catalog } from '../src/domain/model.js';
import type { Ledger } from '../src/service/ledger.js';

export function catalog(): Catalog {
  return readCatalog(JSON.parse(readFileSync(new URL('../../examples/catalog.json', import.meta.url), 'utf8')));
}

export interface RequestDraft {
  id: string;
  party: number;
  mode: 'walk' | 'assisted';
  purpose: 'survey' | 'inspection';
  from: string;
  to: string;
  earliest: number;
  deadline: number;
  milestones: string[];
}

export function request(overrides: Partial<RequestDraft> = {}): RequestDraft {
  return {
    id: 'Survey', party: 4, mode: 'assisted', purpose: 'survey',
    from: 'Gate', to: 'Bank', earliest: 20, deadline: 100, milestones: [],
    ...overrides,
  };
}

export function command(ledger: Ledger, operation: string, actor: string, key: string, at: number, input: unknown) {
  return ledger.dispatch({operation, actor, key, at, input});
}

export function hold(ledger: Ledger, partition: RequestDraft = request(), actor = 'CrewA', time = 1) {
  return command(ledger, 'hold', actor, 'hold-' + partition.id, time,
    { request: partition, expiresIn: 18 }).response.result as Case;
}

export function issue(ledger: Ledger, held: Case, time = 2) {
  const ref = { case: held.request.id, revision: held.revision };
  for (const [i, custodian] of held.requiredConfirmers.entries()) {
    command(ledger, 'confirm', custodian, 'confirm-' + held.request.id + '-' + i, time, ref);
  }
  const record = command(ledger, 'issue', 'Dispatch', 'issue-' + held.request.id, time, ref).response.result as Case;
  assert.equal(record.phase, 'issued');
  assert.ok(record.receipt);
  return { record, receipt: { ...ref, digest: record.receipt.digest } };
}

export function travel(ledger: Ledger, issued: ReturnType<typeof issue>) {
  const { record, receipt } = issued;
  const guide = record.plan.escort === 'EastGuide' ? 'GuideA' : 'GuideB';
  command(ledger, 'checkIn', guide, 'in-' + receipt.case, record.plan.start, receipt);
  for (const [leg, section] of record.plan.legs.entries()) {
    command(ledger, 'enter', guide, 'in-' + receipt.case + '-' + leg, section.start, { ...receipt, leg });
    command(ledger, 'leave', guide, 'out-' + receipt.case + '-' + leg, section.end, { ...receipt, leg });
  }
  return command(ledger, 'finish', guide, 'finish-' + receipt.case, record.plan.end,
    { ...receipt, disposition: 'normal' }).response.result as Case;
}

export function expectCode(fn: () => unknown, code: string) {
  assert.throws(fn, (value: unknown) =>
    typeof value === 'object' && value !== null && 'code' in value && value.code === code);
}
