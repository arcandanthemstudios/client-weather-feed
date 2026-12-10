import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHistoryRecord, validateHistoryRecord, HISTORY_REPOSITORY, utc } from '../src/model-history.mjs';
import { persistHistory, historyPath } from '../src/persist-model-history.mjs';
import { makeCollectionReceipt } from '../src/collection-receipt.mjs';
import { makeFeed } from '../src/static-feed.mjs';
import { syntheticCapture, meta, NOW } from './helpers.mjs';
const iso=x=>new Date(x).toISOString();
const env={ GITHUB_REPOSITORY:HISTORY_REPOSITORY,GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:'a'.repeat(40),
  GITHUB_EVENT_NAME:'schedule',OFFLINE_VALIDATION_RESULT:'success',COLLECT_RESULT:'success',RECEIPT_RESULT:'success',
  INTEGRITY_RESULT:'success',DATA_QUALITY:'complete',GITHUB_TOKEN:'unit-test-only-not-a-real-token' };
function evidence() {
  const capture=syntheticCapture();
  Object.assign(capture,{capture_schema:'philly-ensemble-collector-v1',execution_location:'github_actions_once',started_at_utc:iso(NOW-5000)});
  for (const record of capture.records) {
    Object.assign(record,{status:'numerical_values_received_initialization_unverified',metadata_before:meta(),metadata_after:meta()});
  }
  const feed=makeFeed(capture,NOW);
  const files={'capture.json':JSON.stringify(capture),'validated.json':JSON.stringify(feed)};
  files['collection-receipt.json']=JSON.stringify(makeCollectionReceipt(files,env,iso(NOW+1000)));
  files['collection-finished.json']=JSON.stringify({schema:'collector-completion-v1',capture_saved_at_utc:capture.saved_at_utc,
    collection_completed_at_utc:iso(NOW+2000)});
  return {capture,feed,files};
}
const record=()=>makeHistoryRecord(evidence().files,env,iso(NOW+3000));
const response=(status,data)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
const stored=bytes=>({encoding:'base64',content:Buffer.from(bytes).toString('base64')});
const branch=()=>response(200,{object:{sha:'b'.repeat(40)}});

test('timing history preserves collection, provider and coverage clocks separately with verified hashes',()=>{
  const r=record();
  assert.equal(r.evidence_status,'verified'); assert.equal(r.quality.classification,'complete');
  assert.equal(r.timing.base_collection_started_at_utc,iso(NOW-5000));
  assert.equal(r.timing.base_collection_completed_at_utc,iso(NOW));
  assert.equal(r.timing.full_collection_completed_at_utc,iso(NOW+2000));
  assert.equal(r.models[0].timing.initialization_utc,iso(Math.floor(NOW/1000)*1000-12*3600000));
  assert.notEqual(r.models[0].timing.provider_available_utc,r.models[0].timing.downloaded_utc);
  assert.equal(r.models[0].validation.variables[0].missing_values,0);
  assert.equal(r.models[0].resolution_degrees,0.25);
  assert.equal(r.models[1].resolution_degrees,0.5);
  assert.equal(r.provenance.per_value_initialization_verified,false);
  assert.equal(r.provenance.report_consumption_verified,false);
  assert.ok(r.provenance.files.every(f=>/^[0-9a-f]{64}$/.test(f.sha256)));
});
test('failed tests create an explicit attempt record without invented acquisition or release times',()=>{
  const r=makeHistoryRecord({}, {...env,OFFLINE_VALIDATION_RESULT:'failure',COLLECT_RESULT:'skipped',RECEIPT_RESULT:'skipped',INTEGRITY_RESULT:'skipped'},iso(NOW));
  assert.equal(r.evidence_status,'missing'); assert.equal(r.workflow.offline_validation,'failure');
  assert.equal(r.quality.classification,'unverified');
  assert.equal(r.timing.base_collection_started_at_utc,null);
  assert.ok(r.models.every(m=>m.collection_status==='not_recorded' && m.timing.initialization_utc===null && m.timing.downloaded_utc===null));
});
test('history never promotes mismatched, test-only or receipt-tampered evidence',()=>{
  for (const change of [
    x=>{x.feed.test_only=true;},
    x=>{x.capture.test_only=true;},
    x=>{x.feed.summary.source_capture_saved_at_utc=iso(NOW-60000);},
    x=>{x.capture.records[0].metadata_after.raw_response.last_run_availability_time-=60;}
  ]) {
    const x=evidence();change(x);x.files['capture.json']=JSON.stringify(x.capture);x.files['validated.json']=JSON.stringify(x.feed);
    const r=makeHistoryRecord(x.files,env,iso(NOW+3000));
    assert.equal(r.evidence_status,'invalid');assert.equal(r.quality.classification,'unverified');
    assert.ok(r.models.every(m=>m.timing.initialization_utc===null));
  }
  assert.throws(()=>makeHistoryRecord({}, {...env,GITHUB_RUN_ID:''},iso(NOW)),/workflow identity/);
});
test('history records incomplete numerical data and unstable metadata without claiming a new cycle',()=>{
  const {capture}=evidence();
  capture.records[0].raw_response.hourly.precipitation[30]=null;
  capture.records[0].metadata_after.raw_response.last_run_modification_time+=20;
  const feed=makeFeed(capture,NOW);
  const r=makeHistoryRecord({'capture.json':JSON.stringify(capture),'validated.json':JSON.stringify(feed)},env,iso(NOW+3000));
  assert.equal(r.evidence_status,'captured_unverified');assert.equal(r.quality.classification,'unverified');
  assert.equal(r.models[0].metadata_status,'metadata_changed_during_fetch');
  assert.equal(r.models[0].cycle_comparison,'unverified');
  assert.equal(r.models[0].validation.variables.find(v=>v.variable==='precipitation').missing_values,1);
  const attempt=r.models[0].acquisition_attempts[0];
  assert.notEqual(attempt.metadata_before.reported_modification_utc,attempt.metadata_after.reported_modification_utc);
});
test('publication allowlist omits arbitrary upstream fields and rejects additions to artifact',()=>{
  const {capture,feed}=evidence();
  capture.records[0].error='secret-location-40.123456';
  capture.records[0].status='secret-location-40.123456';
  capture.secret='private report contents';feed.summary.models[0].problems=['private report contents'];
  const r=makeHistoryRecord({'capture.json':JSON.stringify(capture),'validated.json':JSON.stringify(feed)},env,iso(NOW+3000));
  const text=JSON.stringify(r);
  assert.ok(!text.includes('secret-location'));assert.ok(!text.includes('private report'));
  assert.ok(!/latitude|longitude|source_url|requested_coordinates|sampled_coordinates|raw_response/.test(text));
  assert.throws(()=>validateHistoryRecord({...r,location:'private'}),/allowlist/);
  r.models[0].metadata_status='arbitrary secret';assert.throws(()=>validateHistoryRecord(r),/allowlist/);
  assert.equal(utc('2026-02-30T00:00:00Z'),null);
});
test('history writer creates and reads back the exact immutable attempt record',async()=>{
  const r=record(),bytes=JSON.stringify(r),calls=[];
  const results=[branch(),response(404,{}),response(201,{}),response(200,stored(bytes))];
  const result=await persistHistory(bytes,env,{fetchImpl:async(url,options)=>{calls.push({url,options});return results.shift();}});
  assert.equal(result.status,'saved');assert.equal(result.path,'observations/2026/10/123-1.json');
  const put=calls.find(c=>c.options.method==='PUT');assert.equal(JSON.parse(put.options.body).branch,'model-history');
  assert.equal(Buffer.from(JSON.parse(put.options.body).content,'base64').toString(),bytes);
  assert.ok(calls.every(c=>c.url.startsWith('https://api.github.com/repos/'+HISTORY_REPOSITORY+'/')));
  assert.equal(historyPath(r),result.path);
});
test('history job reruns retain producer attempt and accept only identical saved bytes',async()=>{
  const bytes=JSON.stringify(record());let writes=0;
  const result=await persistHistory(bytes,{...env,GITHUB_RUN_ATTEMPT:'2'},{fetchImpl:async(url,options)=>{
    if(options.method==='PUT')writes++;return url.includes('/git/ref/')?branch():response(200,stored(bytes));}});
  assert.equal(result.status,'already_saved');assert.equal(result.path,'observations/2026/10/123-1.json');assert.equal(writes,0);
  await assert.rejects(()=>persistHistory(bytes,env,{fetchImpl:async url=>url.includes('/git/ref/')?branch():response(200,stored(bytes+' '))}),/collision/);
  await assert.rejects(()=>persistHistory(bytes,{...env,GITHUB_SHA:'c'.repeat(40)}),/identity/);
});
test('history writer bounds create conflicts and refuses unavailable branches or failed verification',async()=>{
  const bytes=JSON.stringify(record());let puts=0;
  await assert.rejects(()=>persistHistory(bytes,env,{fetchImpl:async(url,options)=>{
    if(url.includes('/git/ref/'))return branch();if(options.method==='PUT'){puts++;return response(409,{});}return response(404,{});
  }}),/retry budget/);assert.equal(puts,3);
  await assert.rejects(()=>persistHistory(bytes,env,{fetchImpl:async()=>response(404,{})}),/branch/);
  const results=[branch(),response(404,{}),response(201,{}),response(200,stored('{}'))];
  await assert.rejects(()=>persistHistory(bytes,env,{fetchImpl:async()=>results.shift()}),/could not be verified/);
});


test('artifact boundary rejects unsupported success and cycle claims',()=>{
  const r=makeHistoryRecord({}, {...env,INTEGRITY_RESULT:'skipped'},iso(NOW));
  const badQuality=structuredClone(r);badQuality.quality.classification='complete';
  assert.throws(()=>validateHistoryRecord(badQuality),/quality claim/);
  const badCycle=structuredClone(r);badCycle.models[0].cycle_comparison='newer_cycle_reported';
  assert.throws(()=>validateHistoryRecord(badCycle),/timing fields/);
});
