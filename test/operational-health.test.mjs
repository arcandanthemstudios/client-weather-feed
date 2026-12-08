import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { classifyCollection, verifyEvidence, collectionMessage } from '../src/collection-health.mjs';
import { makeCollectionReceipt } from '../src/collection-receipt.mjs';
const now=Date.parse('2026-12-07T12:00:00Z'), time=new Date(now).toISOString(), next=new Date(now+3600000).toISOString();
const ids=['ecmwf_ifs025_ensemble','cmc_gem_geps'];
const stats=n=>({n,expected_n:n,complete:true,p10:1,median:2,p90:3});
const fixture=()=>({schema:'philly-ensemble-pages-v1',test_only:false,generated_at_utc:time,ready_at_generation:false,
  readiness_at_generation:{ready:false,models:ids.map(model=>({model,usable:false,fresh_acquisition:true,provider_metadata_guard_passed:true}))},
  summary:{source_capture_saved_at_utc:time,models:ids.map((model,i)=>({model,received_at_utc:time,
    complete_future_required_variables:false,returned_value_checks_passed:false,hourly:[]}))}});
test('complete readiness is distinct from successful degraded collection',()=>{
 const f=fixture(); f.readiness_at_generation.models.forEach(m=>m.usable=true); f.readiness_at_generation.ready=f.ready_at_generation=true;
 assert.equal(classifyCollection(f,null,now).quality,'complete');
});
test('partial all-member future temperature window is degraded without changing readiness',()=>{
 const f=fixture();f.summary.models[0].hourly=[{valid_utc:next,temperature_c:stats(51)}];
 assert.equal(classifyCollection(f,null,now).quality,'degraded');assert.equal(f.ready_at_generation,false);
});
test('incomplete member, elapsed, stale and blocked-metadata windows cannot hide a failed collection',()=>{
 const f=fixture(),m=f.summary.models[0];
 assert.equal(classifyCollection(f,null,now).quality,'unavailable');
 m.hourly=[{valid_utc:next,temperature_c:{...stats(51),n:50}}];assert.equal(classifyCollection(f,null,now).quality,'unavailable');
 m.hourly=[{valid_utc:new Date(now-3600000).toISOString(),temperature_c:stats(51)}];assert.equal(classifyCollection(f,null,now).quality,'unavailable');
 m.hourly=[{valid_utc:next,temperature_c:stats(51)}];m.received_at_utc=new Date(now-91*60000).toISOString();assert.equal(classifyCollection(f,null,now).quality,'unavailable');
 m.received_at_utc=time;f.readiness_at_generation.models[0].provider_metadata_guard_passed=false;assert.equal(classifyCollection(f,null,now).quality,'unavailable');
});
test('a matching independently validated NWS forecast preserves degraded service; AQ and alerts alone do not',()=>{
 const f=fixture(),s={schema:'client-weather-supplement-v1',test_only:false,normalizer_version:'source-checks-v1',base_capture_saved_at_utc:time,
 sources:[{id:'airnow-reporting-areas',status:'validated_reporting_area',http_status:200,received_at_utc:time}]};
 assert.equal(classifyCollection(f,s,now).quality,'unavailable');
 s.sources.push({id:'nws-hourly',status:'validated_forecast',http_status:200,received_at_utc:time,data:{status:'validated_forecast',properties:{periods:[{startTime:time,endTime:next,temperature:32,temperatureUnit:'F'}]}}});
 assert.equal(classifyCollection(f,s,now).quality,'degraded');
 s.base_capture_saved_at_utc=next;assert.equal(classifyCollection(f,s,now).quality,'unavailable');
});
test('invalid readiness identity fails instead of reporting success',()=>{
 const f=fixture();f.ready_at_generation=true;assert.throws(()=>classifyCollection(f,null,now),/readiness/);
});
test('matching evidence hashes and workflow identity are required; full future coverage alone is not full validation',()=>{
 const f=fixture();f.summary.models[0].complete_future_required_variables=true;
 const env={GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'a'.repeat(40),GITHUB_EVENT_NAME:'schedule'};
 const c={capture_schema:'philly-ensemble-collector-v1',execution_location:'github_actions_once',saved_at_utc:time,records:ids.map(requested_model=>({requested_model,http_status:200,raw_response:{}}))};
 const files={'capture.json':JSON.stringify(c),'validated.json':JSON.stringify(f)};
 const r=makeCollectionReceipt(files,env,time);assert.equal(r.items[0].complete_future_required_variables,true);assert.equal(r.items[0].validated_at_collection,false);
 assert.equal(verifyEvidence(files,r,env).feed.ready_at_generation,false);
 assert.throws(()=>verifyEvidence({...files,'capture.json':files['capture.json']+' '},r,env),/hash/);
 assert.throws(()=>verifyEvidence(files,r,{...env,GITHUB_RUN_ATTEMPT:'2'}),/identity/);
});
test('workflow keeps the four schedules and decouples deploy from numerical quality',()=>{
 const w=readFileSync(new URL('../.github/workflows/weather.yml',import.meta.url),'utf8');
 const [beforeDeploy,afterDeploy]=w.split('\n  deploy:\n');const [deploy,quality]=afterDeploy.split('\n  data_quality:\n');
 assert.ok(beforeDeploy.includes('timeout-minutes: 2\n        continue-on-error: true\n        run: bash ops/install-decoder.sh'));
 assert.ok(deploy.includes('Verify the deployed snapshot can be retrieved'));assert.ok(!deploy.includes('needs.collect.outputs.ready'));
 assert.ok(quality.includes('needs: collect'));assert.ok(quality.includes("Success. Partial data, usable forecasts retained."));assert.ok(quality.includes("Collection failure. No usable weather data."));assert.ok(quality.includes('complete|degraded) exit 0'));assert.ok(deploy.includes('Deployment verification failure.'));
 assert.equal(w,readFileSync(new URL('../WORKFLOW.yml',import.meta.url),'utf8'));
});
test('decoder installation checks existing ABI and bounds both apt operations',()=>{
 const s=readFileSync(new URL('../ops/install-decoder.sh',import.meta.url),'utf8');
 assert.ok(s.includes('if probe; then'));assert.ok(s.includes('35s apt-get'));assert.ok(s.includes('45s apt-get'));
 assert.ok(s.includes('Acquire::Retries=0'));assert.ok(s.includes('::warning::'));assert.ok(s.includes('exit 0'));
});

test('human messages preserve machine status and name only evidenced causes',()=>{
 const f=fixture(),c={records:ids.map(requested_model=>({requested_model,http_status:200}))};
 f.readiness_at_generation.models[1].usable=true;
 c.records[0].numeric_validation={validated_variables:{precipitation:{invalid_values:[{reason:'negative'}]}}};
 assert.equal(collectionMessage({quality:'degraded'},f,c),
  'Success. Partial data, usable forecasts retained. Cause: ECMWF: negative precipitation values.');
 assert.equal(f.ready_at_generation,false);
 assert.equal(collectionMessage({quality:'complete'},f,c),'Success. Both weather models passed validation.');
 c.records[0]={requested_model:ids[0],http_status:null,error:'Acquisition timeout'};
 assert.equal(collectionMessage({quality:'unavailable'},f,c),
  'Collection failure. No usable weather data. Cause: ECMWF: the request timed out.');
 c.records[0].error='unknown provider failure\n::error::injected';
 assert.equal(collectionMessage({quality:'degraded'},f,c),
  'Success. Partial data, usable forecasts retained. Cause: ECMWF: weather data could not be retrieved.');
 c.records[0]={requested_model:ids[0],http_status:200};
 assert.ok(!collectionMessage({quality:'degraded'},f,c).includes('negative'));
 f.readiness_at_generation.models[0].provider_metadata_guard_passed=false;
 f.readiness_at_generation.models[0].provider_metadata_status='metadata_changed_during_fetch';
 assert.match(collectionMessage({quality:'degraded'},f,c),/model update changed during collection/);
});
