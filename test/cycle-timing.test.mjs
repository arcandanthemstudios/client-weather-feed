import test from 'node:test';
import assert from 'node:assert/strict';
import { describeCycle, extractPriorCycles, readPreviousPublishedCycles, cycleMessage } from '../src/cycle-timing.mjs';
import { makeFeed, renderText } from '../src/static-feed.mjs';
import { syntheticCapture, NOW } from './helpers.mjs';
const t=s=>Date.parse(s),iso=x=>new Date(x).toISOString(),now=t('2026-12-09T16:17:00Z');
const stable='provider_metadata_stable_not_value_level_provenance';
const model=(init='2026-12-09T06:00:00Z',available='2026-12-09T15:10:24Z',status=stable)=>({
 model:'ecmwf_ifs025_ensemble',received_at_utc:iso(now),metadata:{status,
 provider_reported_initialization_utc:init,provider_availability_utc:available,provider_modification_utc:available,
 nominal_update_interval_seconds:21600}});
const previous=(init='2026-12-09T00:00:00Z',available='2026-12-09T11:01:13Z')=>({
 status:'previous_publication_read',build_utc:'2026-12-09T16:00:00Z',models:[{
 model:'ecmwf_ifs025_ensemble',status:stable,initialization_utc:init,available_utc:available,
 modified_utc:available,received_utc:'2026-12-09T15:59:00Z',interval_seconds:21600}]});
test('a new download of the same cycle does not establish a new forecast',()=>{
 const c=describeCycle(model(),previous('2026-12-09T06:00:00Z','2026-12-09T15:10:24Z'),now);
 assert.equal(c.cycle_comparison,'same_cycle_reported');assert.equal(c.availability_delay_minutes,550.4);
 assert.equal(c.newer_nominal_reference_elapsed,true);assert.equal(c.per_value_initialization_verified,false);
 assert.match(cycleMessage(c),/not a new model cycle/);
});
test('equivalent UTC timestamp spellings do not count as revised cycle metadata',()=>{
 const equivalent=['2026-12-09T15:10:24Z','2026-12-09T15:10:24.0Z','2026-12-09T15:10:24.000Z'];
 for(const current of equivalent)for(const previousAvailable of equivalent)for(const previousModified of equivalent){
  const p=previous('2026-12-09T06:00:00.000Z',previousAvailable);
  p.models[0].modified_utc=previousModified;
  assert.equal(describeCycle(model('2026-12-09T06:00:00Z',current),p,now).cycle_comparison,
   'same_cycle_reported',`${current}; ${previousAvailable}; ${previousModified}`);
 }
});
test('a real change to either availability or modification remains a metadata revision',()=>{
 for(const field of ['available_utc','modified_utc']){
  const p=previous('2026-12-09T06:00:00Z','2026-12-09T15:10:24.000Z');
  p.models[0][field]='2026-12-09T15:10:23.999Z';
  const c=describeCycle(model(),p,now);
  assert.equal(c.cycle_comparison,'same_cycle_metadata_changed',field);
  assert.equal(c.per_value_initialization_verified,false);
 }
});
test('invalid prior timestamps cannot establish an unchanged cycle',()=>{
 for(const field of ['initialization_utc','available_utc','modified_utc','received_utc']){
  const p=previous('2026-12-09T06:00:00Z','2026-12-09T15:10:24Z');
  p.models[0][field]='invalid';
  assert.equal(describeCycle(model(),p,now).cycle_comparison,'no_verified_prior_publication',field);
 }
});
test('metadata advance, regression and revised same cycle remain separate',()=>{
 assert.equal(describeCycle(model(),previous(),now).cycle_comparison,'newer_cycle_reported');
 assert.equal(describeCycle(model('2026-12-09T00:00:00Z','2026-12-09T11:01:13Z'),
   previous('2026-12-09T06:00:00Z','2026-12-09T15:10:24Z'),now).state,'provider_metadata_requires_review');
 const p=previous('2026-12-09T06:00:00Z','2026-12-09T15:10:23Z');
 assert.equal(describeCycle(model(),p,now).cycle_comparison,'same_cycle_metadata_changed');
});
test('updates in progress, changing metadata, and absent prior evidence cannot be labeled new',()=>{
 const m=model('2026-12-09T06:00:00Z','2026-12-09T16:12:00Z','provider_update_still_propagating');
 const c=describeCycle(m,previous(),now);
 assert.equal(c.state,'provider_update_settling');assert.equal(c.earliest_recheck_utc,'2026-12-09T16:22:00.000Z');
 assert.equal(c.cycle_comparison,'unverified');
 assert.equal(describeCycle(model(undefined,undefined,'metadata_changed_during_fetch'),previous(),now).state,'provider_update_detected_during_download');
 assert.equal(describeCycle(model(),null,now).cycle_comparison,'no_verified_prior_publication');
 assert.equal(describeCycle({...model(),metadata:{}},previous(),now).state,'metadata_unavailable');
});
test('a public prior must be non-test, earlier, matching capture/build and stable',()=>{
 const m=model();m.received_at_utc='2026-12-09T16:15:00Z';
 const b={schema:'client-ensemble-pages-v1',test_only:false,generated_at_utc:'2026-12-09T16:16:00Z',
 summary:{source_capture_saved_at_utc:'2026-12-09T16:15:30Z',models:[m]}};
 assert.equal(extractPriorCycles(b,now).models.length,1);
 assert.equal(extractPriorCycles({...b,test_only:true},now),null);
 assert.equal(extractPriorCycles({...b,generated_at_utc:'2026-12-09T16:20:00Z'},now),null);
 b.summary.models.push(m);assert.equal(extractPriorCycles(b,now).models.length,0);
});
test('prior metadata fetch is bounded and failed access is explicit',async()=>{
 const r=await readPreviousPublishedCycles({clock:()=>now,fetchImpl:async()=>new Response('not found',{status:404})});
 assert.equal(r.status,'previous_publication_unavailable');
 const large=await readPreviousPublishedCycles({clock:()=>now,fetchImpl:async()=>new Response('x',{headers:{'content-length':String(3*1024*1024)}})});
 assert.equal(large.status,'previous_publication_over_budget');
});
test('timing information is independent of strict readiness and printed without promoting provenance',()=>{
 const c=syntheticCapture(NOW);const f=makeFeed(c,NOW,{testOnly:true});
 assert.equal(f.provider_cycle_timing.length,2);assert.equal(f.same_run_comparison_permitted,false);
 assert.match(renderText(f),/Model update timing/);
 assert.ok(f.provider_cycle_timing.every(x=>x.per_value_initialization_verified===false));
});

test('malformed cadence cannot crash collection or fabricate a release prediction',()=>{
 const m=model();m.metadata.nominal_update_interval_seconds=1e100;
 const c=describeCycle(m,previous(),now);
 assert.equal(c.next_nominal_reference_utc,null);assert.equal(c.newer_nominal_reference_elapsed,null);
 assert.equal(c.cycle_comparison,'newer_cycle_reported');
});
