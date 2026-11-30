import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../trip-state.js',import.meta.url),'utf8');
const airports=['DTW','APN','ROC','ORD','ESC','CMX','SEA'].map(code=>({code,city:code,state:'MI',hubs:[]}));
const cache=new Map();
const localStorage={getItem:k=>cache.get(k)||null,setItem:(k,v)=>cache.set(k,v),removeItem:k=>cache.delete(k),key:i=>[...cache.keys()][i],get length(){return cache.size;}};
const window={NTA_DATA:{airports,routes:[['DTW','APN'],['DTW','ROC'],['DTW','ORD'],['ORD','ESC'],['ESC','CMX'],['DTW','SEA']],backboneRoutes:[]}};
const context={window,localStorage,sessionStorage:localStorage,location:{search:'',pathname:'/',hash:'',href:'https://nextownair.com/'},history:{replaceState(){}},URL,URLSearchParams,Date,Math,JSON,atob,btoa};
vm.createContext(context);vm.runInContext(source,context);
const N=window.NTA;
const fresh=(route,stays={},selections={})=>N.save({version:2,route,autoConnectors:[],autoConnectorIndices:[],startDate:'2026-12-15',stays,selections});
const keys=o=>JSON.parse(JSON.stringify(o));
{
 const old=fresh(['DTW','APN','ROC','DTW'],{'1':{mode:'nights',nights:3},'2':{mode:'date',date:'2026-12-21',nights:0}},{'0':'offer-0','1':'offer-1','2':'offer-2'});
 const next=N.setRoute(old,['DTW','ORD','APN','ROC','DTW']);
 assert.deepEqual(keys(next.stays),{'2':{mode:'nights',nights:3},'3':{mode:'date',date:'2026-12-21',nights:0}},'Inserted connector keeps surviving destination stays at new indices');
 assert.deepEqual(keys(next.selections),{},'Changed first leg invalidates downstream offers');
}
{
 const old=fresh(['DTW','APN','ROC','DTW'],{'1':{mode:'nights',nights:2},'2':{mode:'nights',nights:4}},{'0':'first','1':'second','2':'third'});
 const next=N.setRoute(old,['DTW','APN','DTW']);
 assert.deepEqual(keys(next.stays),{'1':{mode:'nights',nights:2}},'Removing one stop keeps unrelated stay');
 assert.deepEqual(keys(next.selections),{'0':'first'},'Identical leading leg retains selection');
}
{
 const old=fresh(['DTW','ROC','DTW','APN','DTW'],{'1':{mode:'nights',nights:1},'2':{mode:'nights',nights:2},'3':{mode:'nights',nights:3}},{'0':'a','1':'b','2':'c','3':'d'});
 const next=N.setRoute(old,['DTW','ROC','DTW','ORD','APN','DTW']);
 assert.deepEqual(keys(next.stays),{'1':{mode:'nights',nights:1},'2':{mode:'nights',nights:2},'4':{mode:'nights',nights:3}},'Repeated airport destinations map by occurrence');
 assert.deepEqual(keys(next.selections),{'0':'a','1':'b'},'Only unchanged leading flight offers survive');
}
{
 const old=fresh(['DTW','APN','DTW'],{'1':{mode:'nights',nights:2}},{'0':'a','1':'b'});
 const next=N.setRoute(old,['DTW','APN','DTW']);
 assert.deepEqual(keys(next.selections),{'0':'a','1':'b'},'Unchanged route retains selections');
 const clear=N.clearTrip();
 assert.equal(clear.route.length,0,'Clear trip resets route');
 assert.deepEqual(keys(clear.stays),{},'Clear trip resets stays');
}
console.log('PASS: route edits preserve stays and only date-safe leading flight selections');
