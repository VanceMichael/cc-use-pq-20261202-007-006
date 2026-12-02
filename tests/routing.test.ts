import assert from 'node:assert/strict';
import test from 'node:test';
import { readCatalog, readRequest } from '../src/domain/input.js';
import { initialState } from '../src/domain/model.js';
import { plan } from '../src/routing/planner.js';
import { reachCapacity, escortLanes } from '../src/routing/availability.js';
import { Ledger } from '../src/service/ledger.js';
import { occupancy } from '../src/service/views.js';
import { readiness } from '../src/routing/readiness.js';
import { catalog, command, expectCode, hold, request } from './support.js';

test('exact segment capacity and personal escort availability constrain competing holds', () => {
  const depot = catalog();
  const ledger = new Ledger(':memory:', depot);
  try {
    const first = hold(ledger);
    assert.deepEqual(first.plan.legs.map(leg => [leg.reach, leg.start, leg.end]),
      [['Main', 20, 25], ['StoneBank', 25, 32]]);
    assert.equal(first.plan.escort, 'EastGuide');
    assert.deepEqual(first.requiredConfirmers, ['KeeperA', 'KeeperB']);
    const second = hold(ledger, request({id:'Second'}), 'CrewB', 1);
    assert.equal(second.plan.escort, 'TrackGuide');
    assert.deepEqual(second.plan.legs.map(leg => [leg.reach, leg.start, leg.end]),
      [['Alternate', 20, 30], ['BypassBank', 30, 38]]);
    const result = occupancy(ledger.snapshot(), 'KeeperA', 'Main', 18, 31);
    assert.deepEqual(result.bands.map(band => [band.start, band.end, band.planned, band.remaining]),
      [[18, 20, 0, 6], [20, 25, 4, 2], [25, 31, 0, 6]]);
    assert.deepEqual(result.uses.map(use => use.id), ['Survey']);
    const follow = occupancy(ledger.snapshot(), 'Dispatch', 'StoneBank', 25, 40);
    assert.deepEqual(follow.bands.map(band => [band.start,band.end,band.planned]),
      [[25,32,4],[32,40,0]]);
    assert.equal(second.plan.end,38);
    expectCode(() => occupancy(ledger.snapshot(), 'KeeperB', 'Main', 18, 31), 'actor-not-allowed');
    const view = readiness(ledger.snapshot(), 'Dispatch', {start:10,end:39}, true);
    assert.equal(view.summary.length, 2);
    assert.deepEqual(view.summary.map(item => item.issues.map(issue => issue.type)),
      [['pending-confirmation'], ['pending-confirmation','pending-confirmation']]);
  } finally {
    ledger.close();
  }
});

test('a capability group sharing a guide cannot double-book that guide', () => {
  const depot = catalog();
  depot.escorts[1].principals = ['GuideA'];
  const ledger = new Ledger(':memory:', depot);
  try {
    const first = hold(ledger);
    const second = hold(ledger, request({id:'Other',party:2}), 'CrewB', 1);
    assert.equal(second.plan.start, first.plan.end);
    assert.deepEqual(second.plan.legs.map(leg => leg.reach), ['Main','StoneBank']);
    assert.equal(second.plan.escort, 'EastGuide');
    const windows = escortLanes(ledger.snapshot(), depot.escorts[1], {start:18,end:50}, 1);
    assert.deepEqual(windows, [{start:18,end:20},{start:44,end:50}]);
    assert.equal(ledger.snapshot().version, 2);
  } finally {
    ledger.close();
  }
});

test('a site that forbids waiting can be reached later from the origin using a shifted start', () => {
  const source = catalog();
  source.reaches = source.reaches.filter(edge => ['DrySill','SillBank'].includes(edge.id));
  source.escorts = source.escorts.slice(0,1);
  source.escorts[0].reaches = source.reaches.map(item => item.id);
  let state = initialState(readCatalog(source));
  const input = request({party:2,mode:'walk',earliest:100,deadline:128});
  const row = readRequest(input,state.catalog,'CrewA');
  const chosen = plan(state,row,91);
  assert.ok(chosen.plan);
  assert.equal(chosen.plan.start, 117);
  assert.equal(chosen.plan.end, 123);
  assert.deepEqual(chosen.plan.legs.map(leg => [leg.start,leg.end]),
    [[117,120],[120,123]]);
  assert.ok(chosen.stats.restrictedWait > 0);
  assert.ok(chosen.stats.closed > 0);
  const closes = {...source, reaches: source.reaches.map(edge =>
    edge.id === 'DrySill' ? {...edge,openings:[{start:100,end:118}]} : edge)};
  state = initialState(readCatalog(closes));
  const without = plan(state, row, 91);
  assert.equal(without.plan, null);
  const open = {...closes, posts: closes.posts.map(post => post.id === 'Sill' ? {...post,allowWait:true} : post)};
  state = initialState(readCatalog(open));
  const restored = plan(state, row, 91);
  assert.ok(restored.plan);
  assert.equal(restored.plan.start, 115);
  assert.deepEqual(restored.plan.legs.map(leg => [leg.start,leg.end]), [[115,118],[120,123]]);
});

test('ordered milestones, travel mode, specific purpose and escort qualifications interact', () => {
  const source = catalog();
  source.reaches.find(edge => edge.id === 'Main')!.openings = [{start:100,end:200}];
  const state = initialState(readCatalog(source));
  const options = { party:2,mode:'walk',milestones:['Stone'],earliest:20,deadline:70 } as const;
  const full = plan(state,readRequest(request({...options,milestones:['Stone']}),state.catalog,'CrewA'),1);
  assert.deepEqual(full.plan?.legs.map(leg => leg.reach), ['Alternate','SillGuide','StoneBank']);
  assert.equal(full.plan?.end, 46);
  const assisted = plan(state,readRequest(request({...options,milestones:['Stone'],mode:'assisted'}),state.catalog,'CrewA'),1);
  assert.equal(assisted.plan, null);
  const wrongPurpose = plan(state,readRequest(request({...options,milestones:['Stone'],purpose:'inspection'}),state.catalog,'CrewA'),1);
  assert.equal(wrongPurpose.plan, null);
  const route = readRequest(request({...options,milestones:['Bypass','Stone']}),state.catalog,'CrewA');
  assert.deepEqual(plan(state,route,1).plan?.legs.map(leg => leg.to), ['Bypass','Stone','Bank']);
  const short = {...route, deadline:45};
  assert.equal(plan(state,short,1).plan, null);
});

test('half-open capacity calendars agree with direct minute-by-minute reservation sums', () => {
  const ledger = new Ledger(':memory:', catalog());
  try {
    hold(ledger, request({party:3}));
    hold(ledger, request({party:2,id:'Two',earliest:22}), 'CrewB', 1);
    const snapshot = ledger.snapshot();
    const main = snapshot.catalog.reaches.find(edge => edge.id === 'Main')!;
    for (const party of [1,2,3,5,6]) {
      const range = {start:19,end:45};
      const map = reachCapacity(snapshot,main,range,party,1);
      for (let start=19;start<=40;start++) {
        const minutes = Array.from({length:main.duration},(_,i)=>start+i);
        const feasible = minutes.every(at => {
          const used = snapshot.cases.filter(item => item.plan.legs.some(leg =>
            leg.reach === main.id && leg.start <= at && at < leg.end))
            .reduce((sum,item)=>sum + item.request.party,0);
          return used + party <= main.capacity;
        });
        assert.equal(map.freeAt(start), feasible, String(start));
      }
    }
  } finally {
    ledger.close();
  }
});

test('invalid graph declarations and unsupported request inputs fail before state changes', () => {
  const source = catalog();
  expectCode(() => readCatalog({...source, reaches:[...source.reaches,{...source.reaches[0]}]}), 'duplicate-item');
  expectCode(() => readCatalog({...source, reaches:[{...source.reaches[0],to:'Absent'}]}), 'invalid-reference');
  const broken = source.escorts[0];
  expectCode(() => readCatalog({...source, escorts:[{...broken,principals:['CrewA']}]}), 'invalid-reference');
  expectCode(() => readCatalog({...source, escorts:[{...broken,availability:[{start:0,end:30},{start:29,end:40}]}]}),'overlapping-interval');
  expectCode(() => readRequest(request({party:41}),source,'CrewA'),'invalid-number');
  expectCode(() => readRequest(request({milestones:['Gate']}),source,'CrewA'),'invalid-route');
  expectCode(() => readRequest(request({milestones:['NotHere']}),source,'CrewA'),'invalid-reference');
  expectCode(() => readRequest(request({deadline:400}),source,'CrewA'),'invalid-number');
  const ledger = new Ledger(':memory:', catalog());
  try {
    expectCode(() => command(ledger,'hold','GuideA','wrong',3,{request:request(),expiresIn:3}),'actor-not-allowed');
    expectCode(() => hold(ledger,request({deadline:22})), 'no-feasible-itinerary');
    assert.equal(ledger.snapshot().version,0);
    assert.equal(ledger.snapshot().lastAt,0);
    assert.deepEqual(ledger.snapshot().outbox,[]);
  } finally {
    ledger.close();
  }
});
