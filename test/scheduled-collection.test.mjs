import test from 'node:test';
import assert from 'node:assert/strict';
import { alignedECMWFURL,nativeECMWFURL,requestJSON,forecastURL,collect } from '../src/collect.mjs';
import { expectedCycleForSlot,compareExpectedCycle } from '../src/cycle-timing.mjs';
import { alertSources,validateExtra,wetTiming } from '../src/supplement.mjs';
import { makeFeed } from '../src/static-feed.mjs';
import { collectionMessage } from '../src/collection-health.mjs';
import { syntheticRecord,meta,NOW } from './helpers.mjs';
const e='ecmwf_ifs025_ensemble',g='cmc_gem_geps',now=Date.parse('2026-12-10T16:16:00Z');
const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
function timeout(){throw Object.assign(new TypeError('fetch failed'),{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}})}
test('hourly ECMWF range includes the whole final and opening native interval',()=>{
 const h=new URL(alignedECMWFURL({now})),n=new URL(alignedECMWFURL({now,native:true}));
 assert.equal(h.searchParams.get('start_hour'),'2026-12-08T22:00');
 assert.equal(h.searchParams.get('end_hour'),'2026-12-14T00:00');
 assert.equal(n.searchParams.get('start_hour'),null);
 assert.equal(n.searchParams.get('end_hour'),null);
 assert.equal(n.searchParams.get('past_days'),'1');
 assert.equal(n.searchParams.get('forecast_days'),'5');
 const fixed=new URL(nativeECMWFURL({now,fixedDates:true}));
 assert.equal(fixed.searchParams.get('start_date'),'2026-12-09');
 assert.equal(fixed.searchParams.get('end_date'),'2026-12-14');
 assert.equal(fixed.searchParams.get('past_days'),null);
 assert.equal(n.searchParams.get('temporal_resolution'),'hourly_3');
});
test('connection failures retry after 15,30,60,120 seconds, then stop',async()=>{
 const waits=[];let n=0;
 const r=await requestJSON(forecastURL(g),{connectionRecovery:true,fetchImpl:async()=>{n++;timeout()},sleep:async ms=>waits.push(ms)});
 assert.equal(n,5);assert.deepEqual(waits,[15000,30000,60000,120000]);assert.equal(r.status,'access_failed');
 assert.deepEqual(r.attempts.slice(0,4).map(x=>x.retry_wait_ms),waits);
});
test('connection retries stop on success and never bypass rate-limit delay',async()=>{
 const waits=[];let n=0;
 const r=await requestJSON(forecastURL(g),{connectionRecovery:true,fetchImpl:async()=>{if(++n===1)timeout();return json({ok:1})},sleep:async ms=>waits.push(ms)});
 assert.equal(n,2);assert.deepEqual(waits,[15000]);assert.equal(r.status,'json_received');
 waits.length=0;n=0;
 const q=await requestJSON(forecastURL(g),{connectionRecovery:true,fetchImpl:async()=>{n++;return new Response('',{status:429,headers:{'Retry-After':'180'}})},sleep:async ms=>waits.push(ms)});
 assert.equal(n,1);assert.equal(q.http_status,429);assert.deepEqual(waits,[]);
});
test('optional ECMWF-only scope makes no Canadian model requests and cannot be called complete',async()=>{
 const calls=[],raw=syntheticRecord(e).raw_response;
 const c=await collect({collectionScope:'ecmwf_only',precisionChecks:false,clock:()=>NOW,fetchImpl:async u=>{calls.push(u);return u.endsWith('meta.json')?json(meta().raw_response):json(raw)}});
 assert.ok(calls.every(u=>!u.includes(g)));assert.equal(c.records[1].status,'not_requested');assert.equal(c.records[1].received_at_utc,null);
 const f=makeFeed(c,NOW,{testOnly:true});assert.equal(f.collection_scope,'ecmwf_only');assert.equal(f.ready_at_generation,false);
 assert.equal(f.summary.models[1].collection_status,'not_requested');
 assert.match(collectionMessage({quality:'degraded'},f,c),/intentionally not requested/);
});
test('Eastern checkpoints map to the same UTC forecast cycles in winter and summer',()=>{
 for(const slot of ['2026-12-10T11:30:00Z','2026-07-10T10:30:00Z']){assert.equal(expectedCycleForSlot(e,slot).slice(11,13),'00');assert.equal(expectedCycleForSlot(g,slot).slice(11,13),'00')}
 for(const slot of ['2026-12-10T19:00:00Z','2026-07-10T18:00:00Z']){assert.equal(expectedCycleForSlot(e,slot).slice(11,13),'06');assert.equal(expectedCycleForSlot(g,slot).slice(11,13),'12')}
 assert.equal(expectedCycleForSlot(e,'2026-12-11T04:00:00Z'),'2026-12-10T18:00:00.000Z');
 assert.equal(expectedCycleForSlot(e,'2026-07-11T03:00:00Z'),'2026-07-10T18:00:00.000Z');
 assert.equal(expectedCycleForSlot(g,'2026-12-11T04:00:00Z'),null);
 assert.equal(compareExpectedCycle({model:e,state:'provider_cycle_reported',initialization_utc:'2026-12-09T18:00:00Z'},'2026-12-10T11:30:00Z').expected_cycle_status,'expected_cycle_not_yet_reported');
});
test('failed point alert request uses zone and county, then state if either fails',async()=>{
 const calls=[],point={data:{forecastZone:'https://api.weather.gov/zones/forecast/PAZ071',county:'https://api.weather.gov/zones/county/PAC101'}};
 const r=await alertSources(point,'39.95,-75.16',{fetchImpl:async u=>{calls.push(u.toString());return calls.length===1||calls.length===3?new Response('',{status:503}):json({type:'FeatureCollection',features:[]})}});
 assert.deepEqual(r.map(x=>x.id),['nws-alerts','nws-alerts-zone','nws-alerts-county','nws-alerts-state']);
 assert.equal(r[1].data.queried_scope,'forecast');assert.equal(r[3].data.queried_scope,'state');assert.equal(r[3].data.requires_fresh_read_for_warning_advice,true);
 assert.equal((await alertSources(point,'39.95,-75.16',{fetchImpl:async()=>json({type:'FeatureCollection',features:[]})})).length,1);
});
test('one invalid optional cell cannot erase valid hours or produce a reduced-member percentile',()=>{
 const raw=syntheticRecord(g).raw_response,h={time:raw.hourly.time},units={time:'iso8601'};
 for(let i=0;i<21;i++){const k=i?'cloud_cover_member'+String(i).padStart(2,'0'):'cloud_cover';h[k]=h.time.map(()=>40);units[k]='%'}
 const i=h.time.findIndex(t=>Date.parse(t+'Z')>=Math.ceil(NOW/3600000)*3600000);h.cloud_cover[i]=101;
 const s=validateExtra({...raw,hourly:h,hourly_units:units},g,'cloud_cover',NOW);
 assert.equal(s.invalid_value_count,1);assert.equal(s.status,'partial');assert.ok(s.hourly.some(h=>h.n===20&&h.median===null));assert.ok(s.hourly.some(h=>h.n===21&&h.median===40));
});
test('a bad precipitation cell blocks its own day, not other valid days',()=>{
 const r=syntheticRecord(g);r.raw_response.hourly.precipitation[r.raw_response.hourly.time.indexOf('2026-10-08T15:00')]=-1;
 const s=wetTiming(r,NOW);assert.equal(s.status,'partial');assert.equal(s.days[0].status,'incomplete');assert.ok(s.days.slice(1).some(d=>d.status==='derived'&&d.total_members===21));
});
