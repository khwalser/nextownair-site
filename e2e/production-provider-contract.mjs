import assert from 'node:assert/strict';

const base=(process.env.E2E_BASE_URL||'https://nextownair.com').replace(/\/$/,'');
async function query(path){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),30000);
 try{
  const response=await fetch(base+path,{headers:{Accept:'application/json'},signal:controller.signal});
  const data=await response.json();
  return {status:response.status,data};
 }finally{clearTimeout(timer);}
}
{
 const {status,data}=await query('/api/flights?origin=DTW&destination=APN&date=2026-02-30');
 assert.equal(status,400,'Invalid departure date must be rejected before the provider is called');
 assert.match(String(data.error||''),/date|code/i);
 console.log('PASS: live fare API rejects impossible departure dates');
}
{
 const {status,data}=await query('/api/schedule-calendar?origin=DTW&destination=APN&month=2026-13');
 assert.equal(status,400,'Invalid schedule month must be rejected before the provider is called');
 console.log('PASS: schedule API rejects impossible months');
}
if(process.env.PROBE_LIVE_PROVIDER==='1'){
 const {status,data}=await query('/api/flights?origin=DTW&destination=APN&date=2026-12-09');
 assert([200,429,502,503].includes(status),'Live fare service responded unexpectedly: '+status);
 if(status===200){
  assert.equal(data.contractVersion,'nta-flights-v1');
  assert(Array.isArray(data.offers),'Successful fare response has offers array');
  for(const offer of data.offers){
   assert(offer.fare&&Number.isFinite(Number(offer.fare.amount))&&Number(offer.fare.amount)>=0,'Live offer needs a nonnegative numeric fare');
   assert(['verified','prototype'].includes(offer.fare.status));
   assert(!(offer.fare.status==='verified'&&!offer.liveMode),'Test offer must never present as verified live fare');
  }
  console.log('PASS: live fare provider returned '+data.offers.length+' normalized direct offers; empty inventory is not proof no flight operates');
 }else{
  assert(data.error&&typeof data.error==='string','Provider failure must include a machine-readable error');
  assert(!Array.isArray(data.offers)||data.offers.length===0,'Provider failure must not invent offers');
  console.log('PROVIDER LIMITATION: HTTP '+status+' '+data.error+' (not treated as no flights)');
 }
}

if(process.env.PROBE_LIVE_PROVIDER!=='1')console.log('SKIP: priced Duffel request reserved for manual workflow dispatch to protect provider quota');
