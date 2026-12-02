import { writeFileSync } from 'node:fs';
import { id, int } from './domain/input.js';
import { requireCondition } from './domain/model.js';
import { loadInput, surveyConfiguration } from './service/config.js';
import { Ledger } from './service/ledger.js';
import { portableCloseout, verifyCompletion } from './service/evidence-export.js';
import { shiftRegister } from './service/views.js';
import { fieldPacket } from './service/reconciliation.js';

type Handler = (ledger: Ledger, args: string[]) => unknown;
const operations: Record<string, { count: number; usage: string; run: Handler }> = {
  command: {
    count: 1, usage: 'command <command.json>',
    run: (ledger, [file]) => ledger.dispatch(loadInput(file)),
  },
  packet: {
    count: 2, usage: 'packet <actor> <case>',
    run: (ledger, [actor, key]) => fieldPacket(ledger.snapshot(), id(actor, 'actor'), key),
  },
  closeout: {
    count: 3, usage: 'closeout <actor> <case> <output.json>',
    run: (ledger, [actor, key, file]) => {
      const result = portableCloseout(ledger.snapshot(), id(actor, 'actor'), key);
      writeFileSync(file, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
      return { output: file, sha256: result.closeout.issueDigest };
    },
  },
  shift: {
    count: 3, usage: 'shift <actor> <start> <end>',
    run: (ledger, [actor, start, end]) => shiftRegister(ledger.snapshot(),
      id(actor, 'actor'), minute(start), minute(end)),
  },
};

function minute(raw: string) {
  requireCondition(/^\d+$/.test(raw), 'invalid-time', '时间应为非负整数分钟', 400);
  return int(Number(raw), 'minute');
}

function main(args: string[]) {
  const [name, ...values] = args;
  if (name === undefined || name === '--help') {
    const commands = Object.values(operations).map(item => '  ' + item.usage);
    console.log(['用法 npm run field -- <命令>，通过 SURVEY_DB 选择已有台账',
      ...commands, '  verify <closeout.json>'].join('\n'));
    return;
  }
  if (name === 'verify') {
    requireCondition(values.length === 1, 'bad-command', 'verify 需要一个文件', 400);
    const result = verifyCompletion(loadInput(values[0]));
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exitCode = 2;
    return;
  }
  const selected = Object.hasOwn(operations, name) ? operations[name] : undefined;
  requireCondition(selected && selected.count === values.length,
    'bad-command', '未知命令或参数数量错误，请查看 --help', 400);
  const settings = surveyConfiguration(process.env);
  requireCondition(settings.db !== ':memory:', 'missing-db', '请用 SURVEY_DB 指定持久台账', 400);
  const ledger = new Ledger(settings.db, settings.catalog);
  try {
    console.log(JSON.stringify(selected.run(ledger, values), null, 2));
  } finally {
    ledger.close();
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
