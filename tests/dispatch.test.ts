import assert from 'node:assert/strict';
import test from 'node:test';
import { Ledger } from '../src/service/ledger.js';
import type { Case } from '../src/domain/model.js';
import { readiness } from '../src/routing/readiness.js';
import { occupancy, personalInbox, timeline } from '../src/service/views.js';
import { fieldPacket, reconcile } from '../src/service/reconciliation.js';
import { catalog, command, expectCode, hold, issue, request } from './support.js';

test('closure invalidates issued reservations, preserves old proof, and requires revision-specific agreement', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const first = issue(ledger, hold(ledger));
    const key = {case:'Survey',revision:1};
    const closed = command(ledger,'announce','KeeperA','no-main',4,
      {id:'Notice',reach:'Main',start:15,end:45,reason:'雨后临时封闭'});
    assert.deepEqual((closed.response.result as {impacts:unknown[]}).impacts,
      [{case:'Survey',phase:'suspended',inside:false}]);
    assert.deepEqual(occupancy(ledger.snapshot(),'KeeperA','Main',15,31).uses,[]);
    const board = readiness(ledger.snapshot(),'Dispatch',{start:19,end:60},true);
    assert.equal(board.summary[0].priority,1);
    assert.deepEqual(board.summary[0].issues[0].references,['Notice']);
    assert.deepEqual(board.alternate[0].alternative?.legs.map(item => item.reach),['Alternate','BypassBank']);
    assert.deepEqual(fieldPacket(ledger.snapshot(),'KeeperA','Survey').legs.map(item => item.status),['blocked']);
    expectCode(() => command(ledger,'checkIn','GuideA','blocked-check',20,first.receipt),'wrong-receipt');
    assert.equal(ledger.snapshot().lastAt,4);
    const newPlan = command(ledger,'recover','Dispatch','new-plan',5,
      {...key,expiresIn:25}).response.result as Case;
    assert.equal(newPlan.revision,2);
    assert.deepEqual(newPlan.requiredConfirmers,['KeeperC']);
    assert.deepEqual(newPlan.confirmations,{});
    assert.equal(newPlan.superseded[0].digest,first.receipt.digest);
    assert.equal(newPlan.receipt,undefined);
    expectCode(() => command(ledger,'confirm','KeeperA','stale',5,key),'stale-revision');
    expectCode(() => command(ledger,'issue','Dispatch','no-sig',5,{...key,revision:2}),'missing-confirmation');
    command(ledger,'confirm','KeeperC','new-confirm',6,{...key,revision:2});
    const signed = command(ledger,'issue','Dispatch','new-issue',6,{...key,revision:2}).response.result as Case;
    assert.equal(signed.phase,'issued');
    assert.notEqual(signed.receipt?.digest,first.receipt.digest);
    command(ledger,'lift','KeeperA','lift-main',7,{id:'Notice'});
    assert.equal(ledger.snapshot().cases[0].plan.legs[0].reach,'Alternate');
    const oldInbox = personalInbox(ledger.snapshot(),'KeeperA',0,100,true);
    assert.ok(oldInbox.items.some(item => item.kind === 'route-released'));
    assert.ok(oldInbox.items.every(item => item.recipient === 'KeeperA'));
    assert.deepEqual(timeline(ledger.snapshot(),'CrewA','Survey',0,100).items
      .filter(item => item.type === 'permit-issued').map(item => item.revision),[1,2]);
  } finally {
    ledger.close();
  }
});

test('lifting a closure does not reactivate an old permit after its capacity was released', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const held = hold(ledger);
    command(ledger,'announce','KeeperA','close-si',3,{
      id:'Notice',reach:'Main',start:20,end:24,reason:'坡道临时积水',
    });
    command(ledger,'lift','KeeperA','lift-si',4,{id:'Notice'});
    const snapshot = ledger.snapshot();
    assert.deepEqual(snapshot.cases[0].suspensions,[]);
    assert.equal(snapshot.cases[0].phase,'suspended');
    assert.equal(snapshot.cases[0].plan.start,held.plan.start);
    expectCode(() => command(ledger,'confirm','KeeperA','confirm-lifted',4,{case:'Survey',revision:1}),
      'wrong-phase');
    const other = hold(ledger,request({id:'Next'}),'CrewB',5);
    assert.equal(other.plan.start,20);
    const recovered = command(ledger,'recover','Dispatch','repair',6,
      {case:'Survey',revision:1,expiresIn:10}).response.result as Case;
    assert.deepEqual(recovered.plan.legs.map(leg => leg.reach),['Alternate','BypassBank']);
    assert.deepEqual(occupancy(ledger.snapshot(),'KeeperA','Main',20,29).uses.map(use => use.id),['Next']);
    assert.equal(recovered.revision,2);
  } finally {
    ledger.close();
  }
});

test('in-progress incident preserves occupied capacity, then records actual exit and partial handoff', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const {receipt} = issue(ledger,hold(ledger));
    command(ledger,'checkIn','GuideA','check',20,receipt);
    expectCode(() => command(ledger,'enter','GuideA','skip',20,{...receipt,leg:1}),'out-of-order');
    command(ledger,'enter','GuideA','field-first',20,{...receipt,leg:0});
    command(ledger,'announce','KeeperA','rain',22,{id:'Closure',reach:'Main',start:22,end:30,reason:'暂时停行'});
    const mid = occupancy(ledger.snapshot(),'KeeperA','Main',22,33);
    assert.equal(mid.bands[0].present,4);
    assert.equal(fieldPacket(ledger.snapshot(),'GuideA','Survey').legs[0].status,'inside');
    expectCode(() => command(ledger,'leave','KeeperB','wrong-exit',25,{...receipt,leg:0}),'actor-not-allowed');
    expectCode(() => command(ledger,'leave','GuideA','early-exit-0',24,{...receipt,leg:0}),'early-exit');
    expectCode(() => command(ledger,'finish','Dispatch','bad-abort',24,{...receipt,disposition:'abort',note:'等待撤离'}),'already-inside');
    command(ledger,'tick','Dispatch','close-time',26,{});
    const observed = reconcile(ledger.snapshot(),'KeeperA',20,44);
    assert.equal(observed.findings[0].kind,'overdue-exit');
    const left = command(ledger,'leave','KeeperA','clear-first',27,{...receipt,leg:0}).response.result as Case;
    assert.equal(left.travel.crossings[0].disposition,'closed-while-inside');
    assert.equal(left.travel.crossings[0].leftAt,27);
    assert.equal(occupancy(ledger.snapshot(),'KeeperA','Main',27,33).bands[0].present,0);
    expectCode(() => command(ledger,'enter','GuideA','missed-next',27,{...receipt,leg:1}),'outside-leg');
    expectCode(() => command(ledger,'finish','GuideA','refuse-normal',27,{...receipt,disposition:'normal'}),'incomplete-route');
    const stopped = command(ledger,'finish','Dispatch','stop-at-stone',27,{
      ...receipt,disposition:'abort',note:'退出后交接于石碑平台',
    }).response.result as Case;
    assert.equal(stopped.phase,'cancelled');
    assert.equal(stopped.travel.cursor,1);
    assert.equal(stopped.travel.finishedAt,27);
    assert.equal(reconcile(ledger.snapshot(),'Dispatch',20,44).findings[0].kind,'closed-while-in-field');
  } finally {
    ledger.close();
  }
});

test('half-open expiry releases holds, expired permits and pending notifications with monotonic time', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    const wanted = request({id:'Old',earliest:8,deadline:19});
    const failed = request({id:'Early',earliest:8,deadline:20});
    expectCode(() => hold(ledger,wanted),'no-feasible-itinerary');
    const old = hold(ledger,failed);
    assert.equal(old.holdUntil,8);
    command(ledger,'tick','Dispatch','clock-8',8,{});
    assert.equal(ledger.snapshot().cases[0].phase,'expired');
    assert.equal(occupancy(ledger.snapshot(),'Dispatch','Main',8,14).bands[0].planned,0);
    const missed = issue(ledger,hold(ledger,request({id:'Late'}),'CrewA',9),10);
    assert.equal(missed.record.plan.start,20);
    const next = command(ledger,'tick','Dispatch','clock-21',21,{});
    assert.deepEqual(next.response.expired,['Late']);
    assert.equal(ledger.snapshot().cases[1].endReason,'错过现场签到');
    expectCode(() => command(ledger,'tick','Dispatch','regression',20,{}),'regressive-clock');
    const a = personalInbox(ledger.snapshot(),'CrewA',0,1,true);
    assert.ok(a.next);
    const event = a.items[0];
    expectCode(() => command(ledger,'acknowledge','CrewB','not-my-item',22,{delivery:event.id}), 'missing-delivery');
    command(ledger,'acknowledge','CrewA','listen',22,{delivery:event.id});
    command(ledger,'acknowledge','CrewA','listen-again',23,{delivery:event.id});
    assert.equal(ledger.snapshot().outbox[event.id-1].acceptedAt,22);
    assert.ok(!personalInbox(ledger.snapshot(),'CrewA',0,99,true).items.some(item => item.id === event.id));
  } finally {
    ledger.close();
  }
});
