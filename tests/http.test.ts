import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { surveyServer } from '../src/service/http.js';
import { Ledger } from '../src/service/ledger.js';
import type { Case } from '../src/domain/model.js';
import { catalog, request } from './support.js';

test('public API checks scope, uses stable pagination, and handles idempotent writes across connections', async t => {
  const ledger = new Ledger(':memory:',catalog());
  const server = surveyServer(ledger);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    server.close();
    await once(server,'close');
    ledger.close();
  });
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const get = (path: string, actor?: string) => fetch(origin+path,
    {headers:actor ? {'x-survey-actor':actor} : {}});
  const post = (path: string, actor: string, body: unknown) => fetch(origin+path,{
    method:'POST',headers:{'x-survey-actor':actor,'content-type':'application/json'},body:JSON.stringify(body),
  });
  const malformed = await fetch(origin+'/commands',{
    method:'POST',headers:{'x-survey-actor':'CrewA','content-type':'application/json'},body:'{',
  });
  assert.equal(malformed.status,400);
  assert.equal((await get('/health')).status,200);
  assert.equal((await get('/catalog')).status,400);
  assert.equal((await get('/catalog','Invalid')).status,403);
  const listing = await get('/catalog','CrewA');
  const visible = await listing.json() as {catalog:string;reaches:object[]};
  assert.equal(visible.catalog,'EastWorks');
  assert.ok(visible.reaches.every(edge => !('custodian' in edge)));
  const tooBig = await post('/preview','CrewA',{a:'a'.repeat(1_048_576)});
  assert.equal(tooBig.status,413);
  const choose = await post('/preview','CrewA',request());
  assert.equal(choose.status,200);
  const route = await choose.json() as {plan:{escort:string}};
  assert.equal(route.plan.escort,'EastGuide');
  const draft = {operation:'hold',key:'http-key',actor:'CrewA',at:1,input:{request:request(),expiresIn:17}};
  const mismatch = await post('/commands','CrewB',draft);
  assert.equal(mismatch.status,403);
  const writes = await Promise.all([post('/commands','CrewA',draft),post('/commands','CrewA',draft)]);
  const receipts = await Promise.all(writes.map(async item => {
    assert.equal(item.status,200);
    return await item.json() as {replayed:boolean;response:{result:Case}};
  }));
  assert.deepEqual(receipts.map(item => item.replayed).sort(),[false,true]);
  assert.equal(receipts[0].response.result.plan.end,32);
  assert.equal(ledger.snapshot().cases.length,1);
  const attempt = await get('/commands','CrewA');
  assert.equal(attempt.status,405);
  assert.equal(attempt.headers.get('allow'),'POST');
  assert.equal((await get('/cases/Survey','CrewB')).status,403);
  const history = await get('/cases/Survey/history?limit=1&limit=2','CrewA');
  assert.equal(history.status,400);
  assert.equal((await get('/reaches/Main/occupancy?start=20&end=26','CrewA')).status,403);
  const occupancy = await get('/reaches/Main/occupancy?start=20&end=26','KeeperA');
  assert.equal(occupancy.status,200);
  const places = await occupancy.json() as {bands:{planned:number}[]};
  assert.deepEqual(places.bands.map(band => band.planned),[4,0]);
  assert.equal((await get('/cases/Survey/packet','KeeperA')).status,200);
  assert.equal((await get('/cases/Survey/closeout','CrewA')).status,409);
  assert.equal((await get('/readiness?start=20&end=40&alternatives=no','Dispatch')).status,400);
  assert.equal((await get('/readiness?start=1&end=40&alternatives=true','Dispatch')).status,200);
});
