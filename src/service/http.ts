import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { id, page, readJson } from '../domain/input.js';
import { DomainError, maximumTime, requireCondition } from '../domain/model.js';
import { readiness } from '../routing/readiness.js';
import type { Ledger } from './ledger.js';
import {
  catalogView, details, noticeView, occupancy, personalInbox, preview, queueView, shiftRegister, timeline,
} from './views.js';
import { portableCloseout, viewDossier } from './evidence-export.js';
import { fieldPacket, reconcile } from './reconciliation.js';

const limit = 1_048_576;

function reply(response: ServerResponse, code: number, summary: unknown) {
  const payload = JSON.stringify(summary);
  response.writeHead(code, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
  });
  response.end(payload);
}

async function body(request: IncomingMessage) {
  const type = request.headers['content-type']?.split(';')[0].toLowerCase().trim();
  requireCondition(type === 'application/json', 'bad-content-type', '请选择 application/json', 415);
  const announced = Number(request.headers['content-length'] ?? 0);
  requireCondition(announced <= limit, 'body-too-large', '请求正文不能超过 1 MiB', 413);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += part.length;
    requireCondition(size <= limit, 'body-too-large', '请求正文不能超过 1 MiB', 413);
    parts.push(part);
  }
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size));
  } catch {
    throw new DomainError('bad-encoding', '请求须使用 UTF-8', 400);
  }
  return readJson(source);
}

function route(target: string | undefined) {
  requireCondition(typeof target === 'string' && target.startsWith('/') && !target.startsWith('//'),
    'bad-path', '请求路径错误', 400);
  const url = new URL(target, 'http://127.0.0.1');
  try {
    const parts = url.pathname.split('/').slice(1).map(item => decodeURIComponent(item));
    return { parts, search: url.searchParams };
  } catch {
    throw new DomainError('bad-path', '请求路径编码错误', 400);
  }
}

function query(search: URLSearchParams, allowed: string[]) {
  const counts = new Set<string>();
  for (const key of search.keys()) {
    requireCondition(allowed.includes(key) && !counts.has(key),
      'invalid-query', '有未知或重复查询字段 ' + key, 400);
    counts.add(key);
  }
}

function requireVerb(request: IncomingMessage, response: ServerResponse, name: string) {
  if (request.method !== name) {
    response.setHeader('allow', name);
    throw new DomainError('bad-method', '此资源不支持该方法', 405);
  }
}

function identity(request: IncomingMessage) {
  return id(request.headers['x-survey-actor'], 'x-survey-actor');
}

function cursorParams(search: URLSearchParams, extra: string[] = []) {
  query(search, ['after', 'limit', ...extra]);
  const after = page(search.get('after'), 'after', Number.MAX_SAFE_INTEGER, 0);
  const size = page(search.get('limit'), 'limit', 100, 20);
  requireCondition(size > 0, 'invalid-query', 'limit 至少为 1', 400);
  return { after, size };
}

function timeParams(search: URLSearchParams, extra: string[] = []) {
  query(search, ['start', 'end', ...extra]);
  const start = page(search.get('start'), 'start', maximumTime, -1);
  const end = page(search.get('end'), 'end', maximumTime, -1);
  requireCondition(start >= 0 && start < end, 'invalid-query', '时间起点及终点必填且区间非空', 400);
  return { start, end };
}

async function handle(ledger: Ledger, request: IncomingMessage, response: ServerResponse) {
  const { parts, search } = route(request.url);
  if (parts.length === 1 && (parts[0] === '' || parts[0] === 'health')) {
    requireVerb(request, response, 'GET');
    query(search, []);
    reply(response, 200, { status: 'ready', service: 'heritage-field-survey' });
    return;
  }
  if (parts.length === 1 && parts[0] === 'commands') {
    requireVerb(request, response, 'POST');
    query(search, []);
    const actor = identity(request);
    const raw = await body(request);
    requireCondition(raw && typeof raw === 'object' && 'actor' in raw && raw.actor === actor,
      'actor-mismatch', '正文与接入人员不一致', 403);
    reply(response, 200, ledger.dispatch(raw));
    return;
  }
  if (parts.length === 1 && parts[0] === 'preview') {
    requireVerb(request, response, 'POST');
    query(search, []);
    const actor = identity(request);
    const requestBody = await body(request);
    reply(response, 200, preview(ledger.snapshot(), actor, requestBody));
    return;
  }
  const [resource, ref, action] = parts;
  const list = new Set(['catalog', 'inbox', 'cases', 'notices', 'shift', 'reconcile', 'readiness']);
  const exists = (parts.length === 1 && list.has(resource)) ||
    (parts.length === 2 && resource === 'cases' && Boolean(ref)) ||
    (parts.length === 3 && resource === 'cases' && Boolean(ref) && ['history', 'packet', 'dossier', 'closeout'].includes(action)) ||
    (parts.length === 3 && resource === 'reaches' && Boolean(ref) && action === 'occupancy');
  requireCondition(exists, 'missing-route', '此资源不存在', 404);
  requireVerb(request, response, 'GET');
  const actor = identity(request);
  const state = ledger.snapshot();
  switch (resource) {
    case 'catalog':
      query(search, []);
      reply(response, 200, catalogView(state, actor));
      return;
    case 'inbox': {
      const { after, size } = cursorParams(search, ['pending']);
      const pending = search.get('pending');
      requireCondition(pending === null || pending === 'true' || pending === 'false',
        'invalid-query', 'pending 应为 true 或 false', 400);
      reply(response, 200, personalInbox(state, actor, after, size, pending !== 'false'));
      return;
    }
    case 'cases': {
      if (parts.length === 1) {
        const { after, size } = cursorParams(search);
        reply(response, 200, queueView(state, actor, after, size));
      } else if (action === 'history') {
        const { after, size } = cursorParams(search);
        reply(response, 200, timeline(state, actor, ref, after, size));
      } else {
        query(search, []);
        const result = action === 'packet' ? fieldPacket(state, actor, ref) :
          action === 'dossier' ? viewDossier(state, actor, ref) :
          action === 'closeout' ? portableCloseout(state, actor, ref) : details(state, actor, ref);
        reply(response, 200, result);
      }
      return;
    }
    case 'notices': {
      const window = timeParams(search);
      requireCondition(window.end - window.start <= 1440, 'invalid-query', '最长可查一天', 400);
      reply(response, 200, noticeView(state, actor, window));
      return;
    }
    case 'reaches': {
      const { start, end } = timeParams(search);
      reply(response, 200, occupancy(state, actor, id(ref, 'reach'), start, end));
      return;
    }
    case 'shift': {
      const { start, end } = timeParams(search);
      reply(response, 200, shiftRegister(state, actor, start, end));
      return;
    }
    case 'readiness': {
      const range = timeParams(search, ['alternatives']);
      const alternative = search.get('alternatives');
      requireCondition(alternative === null || alternative === 'true' || alternative === 'false',
        'invalid-query', 'alternatives 应为 true 或 false', 400);
      reply(response, 200, readiness(state, actor, range, alternative === 'true'));
      return;
    }
    case 'reconcile': {
      const { start, end } = timeParams(search);
      reply(response, 200, reconcile(state, actor, start, end));
      return;
    }
  }
}

export function surveyServer(ledger: Ledger, onInternalError = console.error) {
  return createServer({ requestTimeout: 25_000, headersTimeout: 10_000 }, (request, response) => {
    handle(ledger, request, response).catch((error: unknown) => {
      request.resume();
      if (response.destroyed || response.headersSent) return;
      if (error instanceof DomainError && error.status < 500) {
        reply(response, error.status, { code: error.code, error: error.message });
        return;
      }
      if (typeof error === 'object' && error !== null && 'errcode' in error &&
        (error.errcode === 5 || error.errcode === 6)) {
        response.setHeader('retry-after', '1');
        reply(response, 503, { code: 'ledger-busy', error: '台账繁忙，稍后用同一操作键重试' });
        return;
      }
      onInternalError(error);
      reply(response, 500, { code: 'internal-error', error: '无法处理踏勘台账' });
    });
  });
}
