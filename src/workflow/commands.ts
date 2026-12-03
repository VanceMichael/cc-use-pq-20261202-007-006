import { id, int, interval, obj, fields, readRequest, string, choose } from '../domain/input.js';
import { principal, requireCondition } from '../domain/model.js';
import type { State } from '../domain/model.js';
import { readObservation } from '../domain/evidence.js';
import { registerObservation, reviewObservation, sealDossier } from './dossier.js';
import { acknowledge } from './journal.js';
import { announce, lift } from './closures.js';
import { cancel, confirm, expire, hold, holdForkPermit, issue, recover } from './permits.js';
import { readForks, readSelection, select as selectBranch } from './forks.js';
import { checkIn, enter, finish, leave } from './fieldwork.js';

interface Shape {
  operation: string;
  actor: string;
  key: string;
  at: number;
  input: Record<string, unknown>;
}

export function readCommand(raw: unknown): Shape {
  const data = obj(raw, 'command');
  fields(data, ['operation', 'actor', 'key', 'at', 'input'], 'command');
  return {
    operation: id(data.operation, 'operation'),
    actor: id(data.actor, 'actor'),
    key: id(data.key, 'key'),
    at: int(data.at, 'at'),
    input: obj(data.input, 'input'),
  };
}

function permitInput(data: Record<string, unknown>, extra: string[] = []) {
  fields(data, ['case', 'revision', ...extra], 'input');
  return [id(data.case, 'case'), int(data.revision, 'revision', 1)] as const;
}

function receipt(value: unknown): string {
  const digest = string(value, 'digest', 64, 64);
  requireCondition(/^[0-9a-f]{64}$/.test(digest), 'invalid-digest', '指纹格式错误', 400);
  return digest;
}

type Handler = (state: State, actor: string, data: Shape['input']) => unknown;

const operations: Record<string, Handler> = {
  hold(state, actor, data) {
    fields(data, ['request', 'expiresIn'], 'input');
    return hold(state, actor, readRequest(data.request, state.catalog, actor), int(data.expiresIn, 'expiresIn', 1, 45));
  },
  holdFork(state, actor, data) {
    fields(data, ['request', 'expiresIn', 'branches'], 'input');
    const drafts = readForks(data, state);
    return holdForkPermit(state, actor, readRequest(data.request, state.catalog, actor),
      int(data.expiresIn, 'expiresIn', 1, 45), drafts);
  },
  select(state, actor, data) {
    return selectBranch(state, actor, readSelection(data));
  },
  confirm(state, actor, data) {
    return confirm(state, actor, ...permitInput(data));
  },
  issue(state, actor, data) {
    return issue(state, actor, ...permitInput(data));
  },
  recover(state, actor, data) {
    const base = permitInput(data, ['expiresIn']);
    return recover(state, actor, ...base, int(data.expiresIn, 'expiresIn', 1, 45));
  },
  cancel(state, actor, data) {
    const base = permitInput(data, ['reason']);
    return cancel(state, actor, ...base, string(data.reason, 'reason'));
  },
  announce(state, actor, data) {
    fields(data, ['id', 'reach', 'start', 'end', 'reason'], 'input');
    return announce(state, actor, id(data.id, 'closure.id'), id(data.reach, 'reach'),
      interval(data.start, data.end, 'closure'), string(data.reason, 'reason'));
  },
  lift(state, actor, data) {
    fields(data, ['id'], 'input');
    return lift(state, actor, id(data.id, 'closure.id'));
  },
  checkIn(state, actor, data) {
    const base = permitInput(data, ['digest']);
    return checkIn(state, actor, ...base, receipt(data.digest));
  },
  enter(state, actor, data) {
    const base = permitInput(data, ['digest', 'leg']);
    return enter(state, actor, ...base, receipt(data.digest), int(data.leg, 'leg', 0, 360));
  },
  leave(state, actor, data) {
    const base = permitInput(data, ['digest', 'leg']);
    return leave(state, actor, ...base, receipt(data.digest), int(data.leg, 'leg', 0, 360));
  },
  finish(state, actor, data) {
    const base = permitInput(data, ['digest', 'disposition', 'note']);
    const disposition = choose(data.disposition, ['normal', 'abort'], 'disposition');
    const note = data.note === undefined ? undefined : string(data.note, 'note');
    return finish(state, actor, ...base, receipt(data.digest), disposition, note);
  },
  observe(state, actor, data) {
    return registerObservation(state, actor, readObservation(data, actor, state.lastAt));
  },
  review(state, actor, data) {
    fields(data, ['observation', 'result', 'note'], 'input');
    return reviewObservation(state, actor, id(data.observation, 'observation'),
      choose(data.result, ['accept', 'return'], 'result'), string(data.note, 'note'));
  },
  seal(state, actor, data) {
    return sealDossier(state, actor, ...permitInput(data));
  },
  acknowledge(state, actor, data) {
    fields(data, ['delivery'], 'input');
    return acknowledge(state, actor, int(data.delivery, 'delivery', 1, Number.MAX_SAFE_INTEGER));
  },
  tick(state, actor, data) {
    fields(data, [], 'input');
    requireCondition(principal(state.catalog, actor).role === 'dispatcher',
      'actor-not-allowed', '只有调度员可推进交班时钟', 403);
    return { at: state.lastAt };
  },
};

export function execute(state: State, command: Shape) {
  const actor = principal(state.catalog, command.actor);
  requireCondition(command.at >= state.lastAt, 'regressive-clock', '操作时间早于台账最新时间', 409);
  requireCondition(Object.hasOwn(operations, command.operation),
    'unknown-operation', '未知操作 ' + command.operation, 400);
  state.lastAt = command.at;
  const expired = expire(state);
  const result = operations[command.operation](state, actor.id, command.input);
  state.version++;
  return { operation: command.operation, version: state.version, at: state.lastAt, expired, result };
}
