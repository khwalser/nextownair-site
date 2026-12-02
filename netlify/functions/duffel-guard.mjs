// Shared, bounded Duffel admission control for Netlify Functions.
// Uses atomic conditional *slot claims*, not a shared read-modify-write counter.
// Four minute slots allow no more than eight claims in any rolling 60 seconds
// (including a minute boundary), leaving headroom for Duffel's 10/min limit.
// Site-wide Netlify Blobs survive warm starts and deploys.
export function createDuffelGuard(store, now=()=>Date.now()){
  const slots=4, intervalMs=60000, slotRingMinutes=120;
  // A bounded 4096-bucket overwrite cache: never accumulates an unbounded
  // key per searched route and travel date. Hash collisions are safe because
  // the complete lookup key is checked on every read.
  const lookupKey=(origin,destination,date)=>`${origin}|${destination}|${date}`;
  function responseKey(origin,destination,date){
    let hash=2166136261;
    for(const char of lookupKey(origin,destination,date)){
      hash^=char.charCodeAt(0);hash=Math.imul(hash,16777619);
    }
    return `fare/${(hash>>>0)%4096}`;
  }
  const cooldownKey=minute=>`cooldown/${((minute%slotRingMinutes)+slotRingMinutes)%slotRingMinutes}`;
  function blocked(ms,reason='shared_rate_budget'){
    const retryAfterMs=Math.max(1000,Math.ceil(ms));
    return {ok:false,error:reason,retryAfterMs,resetAt:new Date(now()+retryAfterMs).toISOString()};
  }
  async function readCooldown(){
    const minute=Math.floor(now()/intervalMs);
    let until=0;
    // Check current and previous two windows. Duffel's reset is normally <=60s.
    for(let offset=0;offset<=2;offset++){
      const data=await store.get(cooldownKey(minute-offset),{type:'json',consistency:'strong'});
      if(data&&data.minute===minute-offset&&Number.isFinite(data.until))until=Math.max(until,data.until);
    }
    return until;
  }
  async function cached(origin,destination,date){
    const entry=await store.get(responseKey(origin,destination,date),{type:'json',consistency:'strong'});
    if(!entry||entry.lookupKey!==lookupKey(origin,destination,date)||!entry.response||!Number.isFinite(entry.expiresAt)||entry.expiresAt<=now())return null;
    // Do not serve offers that have passed the supplier's own validity date.
    const offers=entry.response.offers||[];
    if(offers.some(o=>o.expiresAt&&Date.parse(o.expiresAt)<=now()+1500))return null;
    return {response:entry.response,ttlSeconds:Math.max(1,Math.floor((entry.expiresAt-now())/1000))};
  }
  async function claim(){
    const blockedUntil=await readCooldown();
    if(blockedUntil>now())return blocked(blockedUntil-now(),'pricing_rate_limited');
    const minute=Math.floor(now()/intervalMs);
    for(let slot=0;slot<slots;slot++){
      const key=`slot/${minute%slotRingMinutes}/${slot}`;
      const current=await store.getWithMetadata(key,{type:'json',consistency:'strong'});
      if(current&&current.data?.minute===minute)continue;
      // Use compare-and-swap for recycling a single old slot, never a counter.
      // Conditional claims prevent two instances from acquiring the same slot.
      const options=current?{onlyIfMatch:current.etag}:{onlyIfNew:true};
      const result=await store.setJSON(key,{minute,claimedAt:now()},options);
      if(result.modified){
        // A cooldown could have been recorded while claiming. A claimed slot is
        // intentionally not reused, even if we decide not to call Duffel.
        const cooldown=await readCooldown();
        if(cooldown>now())return blocked(cooldown-now(),'pricing_rate_limited');
        return {ok:true};
      }
    }
    return blocked((minute+1)*intervalMs-now()+250,'shared_rate_budget');
  }
  async function recordCooldown(resetAtMs){
    const until=Math.max(now()+1000,Number.isFinite(resetAtMs)?resetAtMs:now()+60000);
    const minute=Math.floor(now()/intervalMs);
    // Only one immutable write per minute; readers use the maximum of recent
    // entries. Never replace a newer cooldown with an older concurrent write.
    const key=cooldownKey(minute);
    const previous=await store.getWithMetadata(key,{type:'json',consistency:'strong'});
    if(!previous||previous.data?.minute!==minute){
      await store.setJSON(key,{minute,until},previous?{onlyIfMatch:previous.etag}:{onlyIfNew:true});
    }
    return until;
  }
  async function cache(origin,destination,date,response){
    const offers=Array.isArray(response.offers)?response.offers:[];
    const supplierExpiries=offers.flatMap(o=>[
      o.expiresAt,...(o.fareChoices||[]).map(f=>f.expiresAt)
    ]).filter(Boolean).map(x=>Date.parse(x)).filter(Number.isFinite);
    const bound=supplierExpiries.length?Math.min(...supplierExpiries)-now()-2000:15000;
    // If even one returned offer has already expired, do not cache the result.
    const ttlMs=Math.max(0,Math.min(15000,bound));
    if(ttlMs<2000)return 0;
    await store.setJSON(responseKey(origin,destination,date),{lookupKey:lookupKey(origin,destination,date),response,expiresAt:now()+ttlMs});
    return Math.max(1,Math.floor(ttlMs/1000));
  }
  return {cached,claim,recordCooldown,cache};
}
