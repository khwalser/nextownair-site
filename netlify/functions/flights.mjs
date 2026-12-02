import https from 'node:https';
import {getStore} from '@netlify/blobs';
import {createDuffelGuard} from './duffel-guard.mjs';

// Coalesce identical concurrent lookups in one warm function instance.
const inFlight = new Map();

function sleep(ms){return new Promise(resolve=>setTimeout(resolve,ms));}

function httpsRequestJson(options, body = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = data ? JSON.parse(data) : {}; }
        catch (_) { return reject(new Error(`Invalid JSON from upstream (${res.statusCode})`)); }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail = parsed.error_description || parsed.error || JSON.stringify(parsed.errors || parsed);
          const err = new Error(`Upstream HTTP ${res.statusCode}: ${detail}`);
          err.statusCode = res.statusCode;
          err.headers = res.headers || {};
          return reject(err);
        }
        resolve(parsed);
      });
    });
    req.setTimeout(23000, () => req.destroy(new Error('Upstream request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function validCode(v){return /^[A-Z]{3}$/.test(v);}
function validDate(v){
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if(!m)return false;
  const year=Number(m[1]),month=Number(m[2]),day=Number(m[3]);
  return year>=1000&&month>=1&&month<=12&&day>=1&&day<=new Date(Date.UTC(year,month,0)).getUTCDate();
}
function validMoneyAmount(v){
  return v!==null&&v!==undefined&&String(v).trim()!==''&&Number.isFinite(Number(v))&&Number(v)>=0;
}
function parseIsoDuration(v){
  const m=String(v||'').match(/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if(!m)return null;
  return (Number(m[1]||0)*1440)+(Number(m[2]||0)*60)+Number(m[3]||0)+(Number(m[4]||0)>=30?1:0);
}
function json(statusCode, body, extraHeaders={}){
  return {
    statusCode,
    headers:{
      'Access-Control-Allow-Origin':'*',
      'Access-Control-Allow-Methods':'GET, OPTIONS',
      'Access-Control-Allow-Headers':'Content-Type',
      'Content-Type':'application/json',
      'Cache-Control':'no-store',
      ...extraHeaders
    },
    body:JSON.stringify(body)
  };
}

async function searchDuffel(origin,destination,departureDate){
  const token=process.env.DUFFEL_ACCESS_TOKEN;
  if(!token)return null;

  const body=JSON.stringify({
    data:{
      cabin_class:'economy',
      max_connections:0,
      passengers:[{type:'adult'}],
      slices:[{origin,destination,departure_date:departureDate}]
    }
  });

  const response=await httpsRequestJson({
    hostname:'api.duffel.com',
    path:'/air/offer_requests?return_offers=true&supplier_timeout=18000',
    method:'POST',
    headers:{
      'Authorization':`Bearer ${token}`,
      'Duffel-Version':'v2',
      'Accept':'application/json',
      'Content-Type':'application/json',
      'Content-Length':Buffer.byteLength(body)
    }
  }, body);

  const request=response.data||{};
  // Summarize filtering without exposing upstream passenger or offer payloads.
  // Zero raw offers indicates the supplier response had no inventory; a
  // nonzero raw count but zero normalized offers indicates a parsing/filter gap.
  const upstreamOffers=Array.isArray(request.offers)?request.offers:[];
  const coverageDiagnostics={
    upstreamOfferCount:upstreamOffers.length,
    connectingOffersExcluded:0,
    missingFareOffersExcluded:0
  };
  const rawOffers=upstreamOffers
    .map(offer=>{
      const slice=(offer.slices||[])[0]||{};
      const segments=slice.segments||[];
      if(segments.length!==1){coverageDiagnostics.connectingOffersExcluded++;return null;}
      const seg=segments[0]||{};
      const carrier=seg.operating_carrier||{};
      if(!validMoneyAmount(offer.total_amount)){coverageDiagnostics.missingFareOffersExcluded++;return null;}
      const amount=Number(offer.total_amount);
      return {
        provider:'duffel',
        liveMode:Boolean(offer.live_mode),
        offerId:offer.id||null,
        origin,
        destination,
        departureDate,
        departureTime:seg.departing_at||null,
        arrivalTime:seg.arriving_at||null,
        durationMinutes:parseIsoDuration(seg.duration),
        operatingCarrier:carrier.name||null,
        operatingCarrierCode:carrier.iata_code||null,
        flightNumber:seg.operating_carrier_flight_number?
          `${carrier.iata_code||''}${seg.operating_carrier_flight_number}`:null,
        amount,
        currency:offer.total_currency||'USD',
        expiresAt:offer.expires_at||null
      };
    })
    .filter(Boolean);

  const grouped=new Map();
  for(const offer of rawOffers){
    const key=[
      offer.operatingCarrierCode||offer.operatingCarrier||'',
      offer.flightNumber||'',
      offer.departureTime||'',
      offer.arrivalTime||''
    ].join('|');
    const existing=grouped.get(key);
    if(!existing){
      grouped.set(key,{...offer,fareCount:1,fareChoices:[{
        offerId:offer.offerId,amount:offer.amount,currency:offer.currency,expiresAt:offer.expiresAt
      }]});
      continue;
    }
    existing.fareCount+=1;
    existing.fareChoices.push({
      offerId:offer.offerId,amount:offer.amount,currency:offer.currency,expiresAt:offer.expiresAt
    });
    if(offer.amount<existing.amount){
      Object.assign(existing,{
        offerId:offer.offerId,amount:offer.amount,currency:offer.currency,expiresAt:offer.expiresAt,
        liveMode:offer.liveMode,durationMinutes:offer.durationMinutes
      });
    }
  }

  // Keep the lowest-priced distinct flights before limiting the payload.
  // Slicing a departure-time-sorted list first can hide the cheapest
  // afternoon/evening fare from the monthly calendar.
  const offers=[...grouped.values()]
    .map(offer=>({
      ...offer,
      fareChoices:offer.fareChoices
        .sort((a,b)=>a.amount-b.amount)
        .filter((x,i,arr)=>i===0||x.amount!==arr[i-1].amount||x.currency!==arr[i-1].currency)
    }))
    .sort((a,b)=>a.amount-b.amount||String(a.departureTime||'').localeCompare(String(b.departureTime||'')))
    .slice(0,12)
    .sort((a,b)=>String(a.departureTime||'').localeCompare(String(b.departureTime||''))||a.amount-b.amount);

  return {
    contractVersion:'nta-flights-v1',
    sourceProvider:'duffel',
    coverageDiagnostics:{
      ...coverageDiagnostics,
      directPricedOfferCount:rawOffers.length,
      distinctFlightCount:grouped.size
    },
    checkedAt:new Date().toISOString(),
    origin,
    destination,
    departureDate,
    offers:offers.map(offer=>({
      id:offer.offerId||null,
      origin:offer.origin,
      destination:offer.destination,
      departureDate:offer.departureDate,
      departureTime:offer.departureTime,
      arrivalTime:offer.arrivalTime,
      durationMinutes:offer.durationMinutes,
      operatingCarrier:offer.operatingCarrier,
      operatingCarrierCode:offer.operatingCarrierCode,
      flightNumber:offer.flightNumber,
      fare:{
        amount:offer.amount,
        currency:offer.currency,
        status:Boolean(request.live_mode&&offer.liveMode)?'verified':'prototype'
      },
      timeStatus:Boolean(request.live_mode&&offer.liveMode)?'verified':'prototype',
      liveMode:Boolean(request.live_mode&&offer.liveMode),
      expiresAt:offer.expiresAt||null,
      fareCount:offer.fareCount||1,
      fareChoices:(offer.fareChoices||[]).map(f=>({
        id:f.offerId||null,
        amount:f.amount,
        currency:f.currency,
        expiresAt:f.expiresAt||null
      }))
    }))
  };
}

async function handleRequest(event){
  if(event.httpMethod==='OPTIONS')return json(204,{});
  if(event.httpMethod!=='GET')return json(405,{error:'Method not allowed'});

  const p=event.queryStringParameters||{};
  const origin=String(p.origin||'').toUpperCase();
  const destination=String(p.destination||'').toUpperCase();
  const departureDate=String(p.date||'');

  if(!validCode(origin)||!validCode(destination)||!validDate(departureDate)){
    return json(400,{error:'Use three-letter origin/destination codes and date=YYYY-MM-DD'});
  }

  if(!process.env.DUFFEL_ACCESS_TOKEN){
    return json(503,{
      contractVersion:'nta-flights-v1',
      error:'pricing_not_configured',
      message:'No live fare provider is configured.'
    });
  }
  const key=`${origin}|${destination}|${departureDate}`;
  if(inFlight.has(key))return inFlight.get(key);
  const pending=handleGuardedSearch(origin,destination,departureDate);
  inFlight.set(key,pending);
  try{return await pending;}
  finally{if(inFlight.get(key)===pending)inFlight.delete(key);}
}
async function handleGuardedSearch(origin,destination,departureDate){
  let guard;
  try{
    guard=createDuffelGuard(getStore({name:'duffel-request-budget',consistency:'strong'}));
    const cached=await guard.cached(origin,destination,departureDate);
    if(cached)return json(200,cached.response,{
      'Netlify-CDN-Cache-Control':`public, durable, max-age=${cached.ttlSeconds}`,
      'X-NTA-Fare-Cache':'shared-hit'
    });
    const admission=await guard.claim();
    if(!admission.ok){
      return json(429,{
        contractVersion:'nta-flights-v1',
        error:admission.error==='shared_rate_budget'?'pricing_rate_limited':admission.error,
        message:'Fare checks are temporarily queued by the shared provider budget. Please retry after the indicated interval.',
        retryAfterMs:admission.retryAfterMs,
        resetAt:admission.resetAt
      },{'Retry-After':String(Math.ceil(admission.retryAfterMs/1000))});
    }
  }catch(error){
    console.error('Shared Duffel coordination unavailable',error);
    // Fail closed: no uncoordinated Duffel traffic from additional instances.
    return json(503,{
      contractVersion:'nta-flights-v1',
      error:'pricing_coordination_unavailable',
      message:'Live fare request coordination is temporarily unavailable. Retry shortly.'
    },{'Retry-After':'15'});
  }
  try{
    const duffel=await searchDuffel(origin,destination,departureDate);
    if(!duffel)return json(503,{error:'pricing_not_configured',message:'No fare provider configured.'});
    let seconds=0;
    try{seconds=await guard.cache(origin,destination,departureDate,duffel);}
    catch(error){console.error('Could not cache fare result',error);}
    return json(200,duffel,seconds>0?{
      'Netlify-CDN-Cache-Control':`public, durable, max-age=${seconds}`,
      'X-NTA-Fare-Cache':'fresh'
    }:{});
  }catch(err){
    console.error('flights api error',err);
    if(err?.statusCode===429){
      const resetHeader=String(err?.headers?.['ratelimit-reset']||'');
      const resetAt=Date.parse(resetHeader);
      const retryAfterMs=Number.isFinite(resetAt)?Math.max(1000,resetAt-Date.now()+500):60000;
      try{await guard.recordCooldown(Date.now()+retryAfterMs);}
      catch(error){console.error('Could not persist Duffel cooldown',error);}
      return json(429,{
        error:'pricing_rate_limited',
        message:'Live fare provider rate limit reached.',
        retryAfterMs,
        resetAt:Number.isFinite(resetAt)?new Date(resetAt).toISOString():null
      },{'Retry-After':String(Math.max(1,Math.ceil(retryAfterMs/1000)))});
    }
    return json(502,{
      error:'pricing_lookup_failed',
      message:'Flight pricing lookup is unavailable.'
    });
  }
}

export default async(req)=>{
  const url=new URL(req.url);
  const event={
    httpMethod:req.method,
    queryStringParameters:Object.fromEntries(url.searchParams.entries())
  };
  const result=await handleRequest(event);
  return new Response(result.body,{status:result.statusCode,headers:result.headers});
};

export const config={path:"/api/flights"};
