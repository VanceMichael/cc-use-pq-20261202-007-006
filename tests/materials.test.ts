import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../src/service/ledger.js';
import { portableCloseout, verifyCompletion, viewDossier } from '../src/service/evidence-export.js';
import { personalInbox, shiftRegister } from '../src/service/views.js';
import { catalog, command, expectCode, hold, issue, request, travel } from './support.js';

test('visits determine who can review evidence; seal locks the document and records non-urgent follow-up', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const issued = issue(ledger, hold(ledger,request({milestones:['Stone']})));
    const completed = travel(ledger,issued);
    assert.equal(completed.phase,'completed');
    const base = {case:'Survey',revision:1};
    const post = { id:'StoneProof',post:'Stone',visit:1,category:'condition',severity:'urgent',
      note:'石碑台阶缝有松动，照片已留存' };
    const refs = [{media:'image',sha256:'a'.repeat(64),label:'平台照片'}];
    expectCode(() => command(ledger,'seal','Dispatch','pre-seal',33,base),'unreviewed-milestone');
    expectCode(() => command(ledger,'observe','CrewA','incorrect-visit',33,{...base,...post,visit:2,refs}),'unvisited-post');
    expectCode(() => command(ledger,'observe','CrewA','lack-proof',33,{...base,...post}),'missing-evidence');
    expectCode(() => command(ledger,'observe','CrewB','another-team',33,{...base,...post,refs}),'actor-not-allowed');
    command(ledger,'observe','CrewA','add-stone',33,{...base,...post,refs});
    command(ledger,'observe','GuideA','add-bank',33,{...base,...post,
      id:'BankFollowUp',post:'Bank',visit:2,severity:'follow-up',note:'出口标牌下次需要补漆'});
    expectCode(() => command(ledger,'review','KeeperB','outside-ownership',34,
      {observation:'StoneProof',result:'accept',note:'复核'}),'actor-not-allowed');
    command(ledger,'review','KeeperA','review-back',34,
      {observation:'StoneProof',result:'return',note:'照片需要由勘察员说明方向'});
    expectCode(() => command(ledger,'seal','Dispatch','still-open',35,base),'unreviewed-milestone');
    command(ledger,'review','KeeperA','review-accept',35,
      {observation:'StoneProof',result:'accept',note:'同现场说明及原照片核对，无异议'});
    const sealed = command(ledger,'seal','Dispatch','seal',36,base);
    assert.equal(sealed.response.operation,'seal');
    const snapshot = ledger.snapshot();
    const certificate = portableCloseout(snapshot,'CrewA','Survey');
    assert.deepEqual(certificate.closeout.visited,['Gate','Stone','Bank']);
    assert.deepEqual(certificate.closeout.openFindings,['BankFollowUp']);
    assert.deepEqual(certificate.closeout.observations,['BankFollowUp','StoneProof']);
    assert.equal(certificate.closeout.outcome,'complete');
    assert.ok(verifyCompletion(certificate).valid);
    assert.equal(certificate.permit.digest,issued.receipt.digest);
    const altered = structuredClone(certificate);
    altered.evidence.data[0].note += ' 篡改';
    const verification = verifyCompletion(altered);
    assert.equal(verification.valid,false);
    assert.equal(verification.validDigest,true);
    assert.equal(verification.validEvidence,false);
    assert.equal(verifyCompletion({...certificate,permit:{...certificate.permit,revision:9}}).valid,false);
    const restricted = viewDossier(snapshot,'KeeperB','Survey');
    assert.deepEqual(restricted.visits.map(visit => visit.post),['Bank']);
    assert.deepEqual(restricted.observations.map(item => item.id),['BankFollowUp']);
    expectCode(() => portableCloseout(snapshot,'KeeperB','Survey'),'actor-not-allowed');
    expectCode(() => command(ledger,'review','KeeperA','change-seal',37,
      {observation:'StoneProof',result:'return',note:'交班后退回'}),'dossier-sealed');
    expectCode(() => command(ledger,'observe','CrewA','new-after-seal',37,
      {...base,...post,id:'AfterSeal',refs}),'dossier-sealed');
    assert.ok(personalInbox(snapshot,'CrewA',0,100,true).items.some(item =>
      item.kind === 'field-closeout' && item.detail === certificate.closeout.issueDigest));
    const shift = shiftRegister(snapshot,'Dispatch',30,37);
    assert.equal(shift.cases[0].phase,'completed');
    assert.deepEqual(shift.history.filter(item => item.type === 'dossier-sealed')
      .map(item => item.data),[{digest:certificate.closeout.issueDigest}]);
    assert.match(shift.digest,/^[a-f\d]{64}$/);
  } finally {
    ledger.close();
  }
});

test('a failed command commits neither time, invitations, nor expiry, and can be corrected with the same key', t => {
  const dir = mkdtempSync(join(tmpdir(),'survey-ledger-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'desk.sqlite');
  const depot = catalog();
  let one = new Ledger(file,depot);
  const other = new Ledger(file,depot);
  const wanted = request();
  try {
    const initial = hold(one,wanted);
    const old = one.snapshot();
    expectCode(() => command(other,'issue','Dispatch','reused',19,{case:'Survey',revision:1}),'wrong-phase');
    assert.deepEqual(one.snapshot(),old);
    assert.equal(old.cases[0].holdUntil,19);
    const result = command(one,'hold','CrewA','hold-Survey',1,{expiresIn:18,request:wanted});
    assert.equal(result.replayed,true);
    assert.deepEqual(result.response.result,initial);
    expectCode(() => command(other,'hold','CrewA','hold-Survey',1,{expiresIn:19,request:wanted}),'different-retry');
    const signed = issue(one,initial,7);
    one.close();
    one = new Ledger(file,{...depot,posts:[...depot.posts].reverse()});
    const completed = travel(other,signed);
    assert.deepEqual(one.snapshot().cases[0],completed);
    const previous = command(one,'hold','CrewA','hold-Survey',1,{request:wanted,expiresIn:18});
    assert.equal((previous.response.result as {phase:string}).phase,'held');
    assert.equal(one.snapshot().cases[0].phase,'completed');
    expectCode(() => new Ledger(file,{...depot,id:'Different'}),'catalog-mismatch');
    const repaired = command(other,'tick','Dispatch','reused',33,{});
    assert.equal(repaired.replayed,false);
    assert.equal(repaired.response.at,33);
  } finally {
    one.close();
    other.close();
  }
});

test('ledger and historical response corruption are detected without claiming successful replay', t => {
  const dir = mkdtempSync(join(tmpdir(),'survey-integrity-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'l.sqlite');
  const ledger = new Ledger(file,catalog());
  const external = new DatabaseSync(file);
  try {
    hold(ledger);
    external.prepare('UPDATE operations SET result=? WHERE actor=?').run('{}','CrewA');
    expectCode(() => command(ledger,'hold','CrewA','hold-Survey',1,{request:request(),expiresIn:18}),'integrity-failure');
    assert.equal(ledger.snapshot().cases[0].phase,'held');
    external.prepare('UPDATE ledger SET version=version+1').run();
    expectCode(() => ledger.snapshot(),'integrity-failure');
  } finally {
    ledger.close();
    external.close();
  }
});
