import test from 'node:test';
import assert from 'node:assert/strict';
import {collectModel} from '../src/collect.mjs';
import {MAX_PRECISION_INTERVALS} from '../src/ecmwf-precision.mjs';
import {inspectNative} from '../src/precipitation-quality.mjs';
import {fixture,NOW,RUN} from './precision-fixture.mjs';
import {clone} from './helpers.mjs';
const model='ecmwf_ifs025_ensemble',H=3600000;
const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});
const k=id=>id?'precipitation_member'+String(id).padStart(2,'0'):'precipitation';
const iso=t=>new Date(t).toISOString();
function mock(r,first,fallback,proofs=async()=>clone(r.precipitation_quality.proofs),clock=()=>NOW){
 const calls=[];
 return {calls,options:{clock,sleep:async()=>{},precisionProofsImpl:proofs,fetchImpl:async url=>{
  const u=new URL(url);calls.push(u);
  if(u.pathname.endsWith('meta.json'))return json(r.metadata_after.raw_response);
  if(u.searchParams.get('temporal_resolution')!=='hourly_3')return json(r.raw_response);
  const value=u.searchParams.has('start_date')?fallback:first;
  return value instanceof Response?new Response(null,{status:value.status,headers:value.headers}):json(value);
 }}};
}
test('41 timestamps and 40 values on each of 51 members is rejected without shifting',()=>{
 const {r}=fixture(),n=r.precipitation_quality.native.raw_response;
 n.hourly.time=n.hourly.time.slice(0,41);
 for(let i=0;i<51;i++)n.hourly[k(i)]=n.hourly[k(i)].slice(0,40);
 const check=inspectNative(r);
 assert.equal(check.status,'unavailable');assert.equal(check.reason,'native_array_length_mismatch');
 assert.deepEqual(check.diagnostics,{timestamp_count:41,affected_member_count:51,min_member_value_count:40,max_member_value_count:40});
});
test('malformed primary recovers with checked fixed-day request; both raw responses retained',async()=>{
 const {r}=fixture(),valid=clone(r.precipitation_quality.native.raw_response),bad=clone(valid);
 for(let i=0;i<51;i++)bad.hourly[k(i)].pop();
 const h=mock(r,bad,valid),got=await collectModel(model,h.options);
 assert.equal(got.numerical_retry.performed,false);
 assert.equal(got.precipitation_quality.native_attempts.length,2);
 assert.equal(got.precipitation_quality.native_attempts[0].validation_reason,'native_array_length_mismatch');
 assert.equal(got.precipitation_quality.native_attempts[1].validation_status,'checked');
 assert.deepEqual(got.precipitation_quality.native.raw_response,valid);
 assert.deepEqual(got.precipitation_quality.native_attempts[0].response.raw_response,bad);
 assert.equal(got.numeric_validation.validated_variables.precipitation.precision_adjustments.length,1);
});
test('two malformed responses never become a correction or not_needed',async()=>{
 const {r}=fixture(),bad=clone(r.precipitation_quality.native.raw_response);
 for(let i=0;i<51;i++)bad.hourly[k(i)].pop();
 let decoded=0;const h=mock(r,bad,bad,async()=>{decoded++;return {status:'checked',intervals:[]};});
 const got=await collectModel(model,h.options);
 assert.equal(decoded,0);assert.equal(got.precipitation_quality.proofs.status,'blocked_native_response');
 assert.equal(got.precipitation_quality.proofs.reason,'native_array_length_mismatch');
 assert.equal(got.numeric_validation.validated_variables.precipitation.invalid_value_count,3);
 assert.equal(got.numeric_validation.validated_variables.temperature_2m.usable,true);
 assert.equal(got.numeric_validation.validated_variables.wind_speed_10m.usable,true);
 assert.equal(got.numerical_retry.performed,true);
});
test('short native response cannot conceal incomplete last interval',async()=>{
 const {r}=fixture(),good=clone(r.precipitation_quality.native.raw_response),bad=clone(good);
 for(const a of Object.values(bad.hourly))a.pop();
 const h=mock(r,bad,good),got=await collectModel(model,h.options);
 assert.equal(got.precipitation_quality.native_attempts[0].validation_reason,'native_coverage_incomplete');
 assert.equal(got.precipitation_quality.native_attempts[1].validation_status,'checked');
 assert.equal(got.numerical_retry.performed,false);
});
test('native HTTP 429 does not trigger alternate request',async()=>{
 const {r}=fixture(),good=clone(r.precipitation_quality.native.raw_response);
 const h=mock(r,new Response(null,{status:429,headers:{'retry-after':'120'}}),good);
 const got=await collectModel(model,h.options);
 assert.equal(got.precipitation_quality.proofs.status,'blocked_native_response');
 assert.equal(got.precipitation_quality.native_attempts.length,1);
 assert.ok(!h.calls.some(u=>u.searchParams.has('start_date')));
});
test('UTC midnight crossing pins native date range to hourly range',async()=>{
 const {r}=fixture(),good=clone(r.precipitation_quality.native.raw_response);
 const h=mock(r,good,good,async()=>({status:'checked',intervals:[]}),()=>NOW+24*H);
 const got=await collectModel(model,{...h.options,rangeNow:NOW});
 assert.equal(got.precipitation_quality.native_attempts[0].request_mode,'fixed_dates');
 const u=new URL(got.precipitation_quality.native.url);
 assert.equal(u.searchParams.get('start_date'),iso(RUN-24*H).slice(0,10));
 assert.equal(u.searchParams.get('end_date'),iso(RUN+96*H).slice(0,10));
});
test('24-cap is explicit and future intervals are prioritized',async()=>{
 assert.equal(MAX_PRECISION_INTERVALS,24);
 const {r}=fixture(-0.1),n=clone(r.precipitation_quality.native.raw_response);
 for(let id=0;id<51;id++){n.hourly[k(id)].fill(0);r.raw_response.hourly[k(id)].fill(0);}
 const end=RUN+36*H,old=RUN+6*H;
 for(let id=0;id<27;id++){
  const t=id===26?old:end;
  n.hourly[k(id)][n.hourly.time.indexOf(iso(t).slice(0,16))]=-0.1;
  for(const d of [-2,-1,0])r.raw_response.hourly[k(id)][r.raw_response.hourly.time.indexOf(iso(t+d*H).slice(0,16))]=-0.03;
 }
 const requests=[];const h=mock(r,n,n,async request=>{requests.push(request.intervals);return {status:'checked',intervals:request.intervals.map(i=>({...i,error:'synthetic unavailable'}))};});
 const got=await collectModel(model,h.options),p=got.precipitation_quality.proofs;
 assert.equal(requests.length,2);assert.ok(requests.every(xs=>xs.length===24&&xs.every(x=>x.member_id!==26)));
 assert.equal(p.candidate_count,27);assert.equal(p.eligible_count,27);assert.equal(p.requested_count,24);assert.equal(p.deferred_by_interval_limit,3);
 assert.equal(got.numeric_validation.validated_variables.precipitation.precision_adjustments.length,0);
});
