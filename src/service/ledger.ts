import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { initialState, requireCondition } from '../domain/model.js';
import type { Catalog, State } from '../domain/model.js';
import { readCatalog } from '../domain/input.js';
import { execute, readCommand } from '../workflow/commands.js';
import { fingerprint } from '../workflow/journal.js';

interface LedgerRow {
  version: number;
  payload: string;
  digest: string;
}

interface CommandRow {
  request: string;
  result: string;
  result_hash: string;
}

const migration = `
  CREATE TABLE IF NOT EXISTS installation (
    number INTEGER PRIMARY KEY CHECK (number = 1),
    catalog TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ledger (
    number INTEGER PRIMARY KEY CHECK (number = 1),
    version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operations (
    actor TEXT NOT NULL,
    request_key TEXT NOT NULL,
    version INTEGER NOT NULL UNIQUE,
    request TEXT NOT NULL,
    result TEXT NOT NULL,
    result_hash TEXT NOT NULL,
    PRIMARY KEY (actor, request_key)
  ) WITHOUT ROWID, STRICT;
`;

const schema = 1;
const largest = 12 * 1024 * 1024;

function encoded(state: State) {
  const payload = JSON.stringify(state);
  requireCondition(Buffer.byteLength(payload) <= largest,
    'ledger-capacity', '当前踏勘台账已达到容量上限', 507);
  return { payload, digest: fingerprint(state) };
}

function decoded(row: LedgerRow): State {
  const state = JSON.parse(row.payload) as State;
  requireCondition(state.version === row.version && row.digest === fingerprint(state),
    'integrity-failure', '台账指纹或版本核对失败', 500);
  return state;
}

export interface Document {
  version: number;
  at: number;
  operation: string;
  expired: string[];
  result: unknown;
}

export interface Applied {
  replayed: boolean;
  response: Document;
}

export class Ledger {
  private db: DatabaseSync;

  constructor(path: string, rawCatalog: unknown) {
    const catalog = readCatalog(rawCatalog);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
      this.transaction(() => {
        const current = this.db.prepare('PRAGMA user_version').get()?.user_version;
        requireCondition(current === 0 || current === schema, 'schema-mismatch', '台账版本不受支持', 500);
        this.db.exec(migration);
        this.install(catalog);
        this.db.exec('PRAGMA user_version = ' + schema);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private install(catalog: Catalog) {
    const expected = fingerprint(catalog);
    const registration = this.db.prepare('SELECT catalog FROM installation WHERE number = 1').get();
    if (registration) {
      requireCondition(registration.catalog === expected,
        'catalog-mismatch', '已存在的台账绑定了另一份设备与人员图录', 409);
      const state = this.snapshot();
      requireCondition(fingerprint(state.catalog) === expected, 'integrity-failure', '图录不能回读', 500);
      return;
    }
    const bytes = encoded(initialState(catalog));
    this.db.prepare('INSERT INTO installation VALUES (1, ?)').run(expected);
    this.db.prepare('INSERT INTO ledger VALUES (1, 0, ?, ?)').run(bytes.payload, bytes.digest);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  snapshot(): State {
    const row = this.db.prepare('SELECT version,payload,digest FROM ledger WHERE number=1').get();
    requireCondition(row, 'missing-ledger', '无法读取台账', 500);
    return decoded(row as unknown as LedgerRow);
  }

  private commandFor(...key: [string, string]) {
    const query = 'SELECT request,result,result_hash FROM operations WHERE actor=? AND request_key=?';
    return this.db.prepare(query).get(...key) as unknown as CommandRow | undefined;
  }

  private store(state: State, request: string, result: Document, actor: string, key: string) {
    const previous = state.version - 1;
    const bytes = encoded(state);
    const next = this.db.prepare('UPDATE ledger SET version=?,payload=?,digest=? WHERE number=1 AND version=?')
      .run(state.version, bytes.payload, bytes.digest, previous);
    requireCondition(next.changes === 1, 'stale-ledger', '台账已经更新', 409);
    const values: SQLInputValue[] = [actor, key, state.version, request, JSON.stringify(result), fingerprint(result)];
    this.db.prepare('INSERT INTO operations VALUES (?,?,?,?,?,?)').run(...values);
  }

  dispatch(raw: unknown): Applied {
    const command = readCommand(raw);
    const source = fingerprint(command);
    return this.transaction(() => {
      const previous = this.commandFor(command.actor, command.key);
      if (previous) {
        requireCondition(previous.request === source, 'different-retry', '同一操作键对应不同内容', 409);
        const response = JSON.parse(previous.result) as Document;
        requireCondition(fingerprint(response) === previous.result_hash,
          'integrity-failure', '历史操作回执指纹无效', 500);
        return { replayed: true, response };
      }
      const state = this.snapshot();
      const response = execute(state, command);
      this.store(state, source, response, command.actor, command.key);
      return { replayed: false, response };
    });
  }

  close() {
    this.db.close();
  }
}
