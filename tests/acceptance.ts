import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Case } from '../src/domain/model.js';
import { verifyCompletion } from '../src/service/evidence-export.js';
import { request } from './support.js';

const child = spawn(process.execPath,['dist/src/server.js'], {
  env:{...process.env,PORT:'0',SURVEY_DB:':memory:'},
  stdio:['ignore','pipe','inherit'],
});
const lines = createInterface({input:child.stdout!});
const done = once(child,'close');
const deadline = setTimeout(() => child.kill('SIGKILL'),15_000);
try {
  const startup = await Promise.race([
    once(lines,'line').then(([line]) => String(line)),
    done.then(() => { throw new Error('工作台在就绪前结束'); }),
  ]);
  const base = startup.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(base,startup);
  let sequence = 0;
  async function invoke<T>(operation:string,actor:string,at:number,input:unknown):Promise<T> {
    const response = await fetch(base + '/commands',{
      method:'POST',headers:{'content-type':'application/json','x-survey-actor':actor},
      body:JSON.stringify({operation,actor,at,input,key:'Step-'+(++sequence)}),
    });
    const data = await response.json() as {response:{result:T}};
    assert.equal(response.status,200,JSON.stringify(data));
    return data.response.result;
  }
  const availability = await fetch(base + '/health');
  assert.equal(availability.status,200);
  const held = await invoke<Case>('hold','CrewA',1,{request:request(),expiresIn:14});
  const one = {case:held.request.id,revision:held.revision};
  assert.equal(held.plan.legs[0].reach,'Main');
  await invoke('confirm','KeeperA',2,one);
  await invoke('confirm','KeeperB',2,one);
  const issued = await invoke<Case>('issue','Dispatch',3,one);
  assert.ok(issued.receipt);
  await invoke('announce','KeeperA',4,{id:'Wet',reach:'Main',start:19,end:29,reason:'台阶临时封闭'});
  const rebooked = await invoke<Case>('recover','Dispatch',5,{...one,expiresIn:20});
  assert.equal(rebooked.revision,2);
  assert.deepEqual(rebooked.plan.legs.map(item => item.reach),['Alternate','BypassBank']);
  assert.equal(rebooked.superseded[0].digest,issued.receipt.digest);
  const two = {case:held.request.id,revision:rebooked.revision};
  await invoke('confirm','KeeperC',6,two);
  const next = await invoke<Case>('issue','Dispatch',7,two);
  const receipt = {...two,digest:next.receipt!.digest};
  await invoke('checkIn','GuideA',next.plan.start,receipt);
  for (const [leg, edge] of next.plan.legs.entries()) {
    await invoke('enter','GuideA',edge.start,{...receipt,leg});
    await invoke('leave','GuideA',edge.end,{...receipt,leg});
  }
  await invoke('finish','GuideA',next.plan.end,{...receipt,disposition:'normal'});
  await invoke('seal','Dispatch',next.plan.end,two);
  const result = await fetch(base + '/cases/Survey/closeout', {headers:{'x-survey-actor':'CrewA'}});
  assert.equal(result.status,200);
  const document = await result.json() as {closeout:{visited:string[];outcome:string}};
  assert.deepEqual(document.closeout.visited,['Gate','Bypass','Bank']);
  assert.equal(document.closeout.outcome,'complete');
  assert.equal(verifyCompletion(document).valid,true);
  console.log('完成临时封闭后的重新许可、替代路线实地交接和封存凭单离线核验。');
} finally {
  lines.close();
  child.kill('SIGTERM');
  await done;
  clearTimeout(deadline);
}
