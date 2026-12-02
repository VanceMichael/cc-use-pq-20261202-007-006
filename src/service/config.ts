import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { int, readJson } from '../domain/input.js';
import { requireCondition } from '../domain/model.js';

export function loadInput(path: string | URL, maximum = 4 * 1024 * 1024) {
  const info = statSync(path);
  requireCondition(info.isFile() && info.size <= maximum,
    'invalid-file', '输入须为指定容量内的普通文件', 400);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  return readJson(source);
}

export function port(value: string | undefined) {
  if (value === undefined) return 8080;
  requireCondition(/^\d{1,5}$/.test(value), 'invalid-port', 'PORT 应为端口号', 400);
  return int(Number(value), 'PORT', 0, 65535);
}

export function surveyConfiguration(environment: NodeJS.ProcessEnv) {
  const config = environment.SURVEY_CATALOG;
  const packageCatalog = new URL('../../../examples/catalog.json', import.meta.url);
  const source = config ? config : packageCatalog;
  return {
    db: environment.SURVEY_DB ?? ':memory:',
    catalog: loadInput(source),
    port: port(environment.PORT),
  };
}

export function isEntry(module: string) {
  return process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === module;
}
