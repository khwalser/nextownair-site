import assert from 'node:assert/strict';
import {createDuffelGuard} from '../netlify/functions/duffel-guard.mjs';

const records=new Map();let clock=Date.UTC(2026,11,2,12,0,0);let revision=0;
const store={
  async get(key){return records.has(key)?structuredClone(records.get(key).value):null;},
  async getWithMetadata(key){
    const item=records.get(key);
    return item?{data:structuredClone(item.value),etag:item.etag,metadata:{}}:null;
  },
  async setJSON(key,value,opts={}){
    const existing=records.get(key);
    if(opts.onlyIfNew&&existing)return {modified:false};
    if(opts.onlyIfMatch&&(!existing||existing.etag!==opts.onlyIfMatch))return {modified:false};
    const etag='"'+(++revision)+'"';
    records.set(key,{value:structuredClone(value),etag});
    return {modified:true,etag};
  }
};
const g1=createDuffelGuard(store,()=>clock),g2=createDuffelGuard(store,()=>clock);
{
 const claims=await Promise.all(Array.from({length:15},(_,i)=>(i%2?g1:g2).claim()));
 assert.equal(claims.filter(x=>x.ok).length,4,'Atomic budget permits only four upstream calls per minute across workers');
 assert(claims.filter(x=>!x.ok).every(x=>x.retryAfterMs>0),'Rejections expose a safe retry time');
}
{
 clock+=60000;
 const claims=await Promise.all(Array.from({length:15},(_,i)=>(i%2?g1:g2).claim()));
 assert.equal(claims.filter(x=>x.ok).length,4,'New minute permits only four additional calls');
}
{
 await g1.recordCooldown(clock+25000);
 const check=await g2.claim();
 assert.equal(check.ok,false,'Another worker sees supplier cooldown');
 assert.equal(check.error,'pricing_rate_limited');
 assert(check.retryAfterMs>=24000);
 clock+=26000;
 assert.equal((await g2.claim()).ok,false,'Slots do not become available merely because cooldown expired');
}
{
 const fare={contractVersion:'nta-flights-v1',offers:[{
   id:'offer-1',expiresAt:new Date(clock+12000).toISOString(),fare:{amount:105,currency:'USD',status:'verified'}
 }]};
 const ttl=await g1.cache('DTW','APN','2026-12-10',fare);
 assert(ttl<=10&&ttl>=9,'Cache bounded by offer expiry with buffer');
 assert.equal((await g2.cached('DTW','APN','2026-12-10')).response.offers[0].id,'offer-1');
 clock+=11000;
 assert.equal(await g2.cached('DTW','APN','2026-12-10'),null,'Expired offers never served');
}
{
 clock=Date.UTC(2026,11,2,14,0,0);
 const claims=await Promise.all(Array.from({length:12},()=>g1.claim()));
 assert.equal(claims.filter(x=>x.ok).length,4,'Expired ring slots can be reclaimed with conditional writes');
 assert.equal((await g1.readCooldown),undefined,'Guard exposes only its documented operations');
}
console.log('PASS: cross-instance atomic slots, cooldown, fare TTL and bounded key reuse');
