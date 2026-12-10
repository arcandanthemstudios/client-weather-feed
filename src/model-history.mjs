/** Small public timing records. Raw forecast values, locations and error text never leave evidence. */
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assessMetadata } from './core.mjs';
import { describeCycle } from './cycle-timing.mjs';
import { verifyEvidence } from './collection-health.mjs';

export const HISTORY_REPOSITORY = 'arcandanthemstudios/client-weather-feed';
export const HISTORY_BRANCH = 'model-history';
export const HISTORY_SCHEMA = 'model-cycle-observation-v1';
export const MAX_HISTORY_BYTES = 64 * 1024;
const MAX_EVIDENCE_BYTES = 32 * 1024 * 1024;
const MODELS = { ecmwf_ifs025_ensemble: { resolution_degrees: 0.25, expected_members: 51 },
  cmc_gem_geps: { resolution_degrees: 0.5, expected_members: 21 } };
const VARIABLES = ['temperature_2m', 'precipitation', 'wind_speed_10m'];
const FILES = ['capture.json','validated.json','supplement.json','collection-receipt.json','collection-finished.json'];
const EVENTS = ['push','schedule','workflow_dispatch','repository_dispatch','workflow_run'];
const OUTCOMES = ['success','failure','cancelled','skipped','unknown'];
const METADATA = ['metadata_unavailable','invalid_or_future_metadata','metadata_changed_during_fetch',
  'provider_metadata_stale','provider_update_still_propagating','provider_metadata_stable_not_value_level_provenance'];
const COMPARISONS = ['unverified','no_verified_prior_publication','newer_cycle_reported','older_cycle_reported',
  'same_cycle_reported','same_cycle_metadata_changed'];
const STATES = ['metadata_unavailable','provider_update_detected_during_download','provider_update_settling',
  'provider_metadata_requires_review','provider_cycle_reported','not_requested'];
const COLLECTIONS = ['not_recorded','not_requested','access_failed','json_received','invalid_numerical_response',
  'partial_or_invalid_numerical_response','numerical_values_received_initialization_unverified','unknown'];
const VARIABLE_STATES = ['not_recorded','invalid_or_unavailable','partial_values','validated_with_documented_adjustments',
  'numerical_values_validated','unknown'];
const choose = (x, choices, fallback) => choices.includes(x) ? x : fallback;
const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 10000000 ? x : null;
const bool = x => typeof x === 'boolean' ? x : null;
const digest = x => createHash('sha256').update(x).digest('hex');
const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x) ? x : null;
export function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms >= Date.UTC(2000,0) && ms < Date.UTC(2100,0) &&
    new Date(ms).toISOString().slice(0,19)===value.slice(0,19) ? new Date(ms).toISOString() : null;
}
const fromSeconds = x => typeof x === 'number' && Number.isFinite(x) && x >= 946684800 && x < 4102444800
  ? new Date(x * 1000).toISOString() : null;
const http = x => Number.isInteger(x) && x >= 100 && x <= 599 ? x : null;
function identity(env) {
  if (env.GITHUB_REPOSITORY !== HISTORY_REPOSITORY || !/^[1-9]\d{0,19}$/.test(env.GITHUB_RUN_ID ?? '') ||
      !/^[1-9]\d{0,5}$/.test(env.GITHUB_RUN_ATTEMPT ?? '') || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '') ||
      !EVENTS.includes(env.GITHUB_EVENT_NAME)) throw new Error('History requires a recognized real workflow identity');
  return { id:env.GITHUB_RUN_ID, attempt:env.GITHUB_RUN_ATTEMPT, head_sha:env.GITHUB_SHA, event:env.GITHUB_EVENT_NAME };
}
function parse(bytes) {
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > MAX_EVIDENCE_BYTES) return null;
  try { const x=JSON.parse(bytes); return x && typeof x==='object' && !Array.isArray(x) ? x : null; } catch { return null; }
}
function sameModels(rows, key) {
  return Array.isArray(rows) && rows.length === 2 && Object.keys(MODELS).every(id=>rows.filter(r=>r?.[key]===id).length===1);
}
function observation(value) {
  const raw=value?.raw_response;
  return { requested_at_utc:utc(value?.requested_at_utc), received_at_utc:utc(value?.received_at_utc),
    http_status:http(value?.http_status), response_sha256:sha(value?.response_sha256),
    reported_initialization_utc:fromSeconds(raw?.last_run_initialisation_time),
    reported_availability_utc:fromSeconds(raw?.last_run_availability_time),
    reported_modification_utc:fromSeconds(raw?.last_run_modification_time) };
}
function acquisition(value, number, selected) {
  return { attempt:number, selected, requested_at_utc:utc(value?.requested_at_utc), received_at_utc:utc(value?.received_at_utc),
    http_status:http(value?.http_status), response_sha256:sha(value?.response_sha256),
    collection_status:choose(value?.status,COLLECTIONS,'unknown'),
    metadata_before:observation(value?.metadata_before), metadata_after:observation(value?.metadata_after),
    transport_attempts:Array.isArray(value?.attempts)?value.attempts.slice(0,5).map(a=>({attempt:count(a.attempt),requested_at_utc:utc(a.requested_at_utc),received_at_utc:utc(a.received_at_utc),http_status:http(a.http_status),status:choose(a.status,['access_failed','json_received'],'unknown'),failure_kind:a.failure_kind==='connection_failure'?'connection_failure':a.http_status>=400?'provider_http_error':a.status==='access_failed'?'other_failure':null,retry_wait_ms:count(a.retry_wait_ms)})):[] };
}
function modelRecord(id, capture, feed) {
  const record=capture?.records.find(r=>r.requested_model===id), summary=feed?.summary.models.find(m=>m.model===id);
  const readiness=feed?.readiness_at_generation?.models?.find(m=>m.model===id);
  let metadata={status:'metadata_unavailable'};
  if (record) try { metadata=assessMetadata(record.metadata_before,record.metadata_after,record.received_at_utc); } catch {}
  let timing={};
  if (record && utc(feed.generated_at_utc)) try {
    timing=describeCycle({model:id,collection_status:record.status,received_at_utc:record.received_at_utc,metadata},capture.previous_published_cycle_snapshot,Date.parse(feed.generated_at_utc));
  } catch {}
  const attempts=record?.status==='not_requested'?[]:Array.isArray(record?.numerical_attempts) && record.numerical_attempts.length<=2 &&
    record.numerical_attempts.every((a,i)=>a.acquisition_attempt===i+1 && a.record && typeof a.record==='object')
    ? record.numerical_attempts.map(a=>acquisition(a.record,a.acquisition_attempt,record.numerical_retry?.selected_attempt===a.acquisition_attempt))
    : record ? [acquisition(record,1,true)] : [];
  return { model:id, ...MODELS[id], delivery_provider:'Open-Meteo',
    collection_status:record ? choose(record.status,COLLECTIONS,'unknown') : 'not_recorded',
    metadata_status:choose(metadata.status,METADATA,'metadata_unavailable'),
    cycle_state:choose(timing.state,STATES,'metadata_unavailable'),
    cycle_comparison:choose(timing.cycle_comparison,COMPARISONS,'unverified'),
    timing:{ initialization_utc:utc(timing.initialization_utc), provider_available_utc:utc(timing.provider_available_utc),
      provider_modification_utc:utc(timing.provider_modification_utc), downloaded_utc:utc(record?.received_at_utc),
      previous_initialization_utc:utc(timing.previous_initialization_utc), prior_published_build_utc:utc(timing.prior_published_build_utc),
      nominal_update_interval_seconds:count(metadata.nominal_update_interval_seconds) },
    validation:{ usable_at_collection:bool(readiness?.usable), returned_value_checks_passed:bool(summary?.returned_value_checks_passed),
      complete_future_required_variables:bool(summary?.complete_future_required_variables),
      member_series:count(summary?.member_series), coverage_start_utc:utc(summary?.coverage_start_utc),
      coverage_end_utc:utc(summary?.coverage_end_utc), expected_future_end_utc:utc(summary?.expected_future_end_utc),
      variables:VARIABLES.map(variable=>({ variable, status:choose(summary?.variables?.[variable]?.status,VARIABLE_STATES,'not_recorded'),
        missing_values:count(summary?.variables?.[variable]?.missing_values ?? record?.numeric_validation?.validated_variables?.[variable]?.missing_values),
        invalid_value_count:count(summary?.variables?.[variable]?.invalid_value_count ?? record?.numeric_validation?.validated_variables?.[variable]?.invalid_value_count) })) },
    acquisition_attempts:attempts };
}

export function makeHistoryRecord(files, env, now=new Date().toISOString()) {
  const run=identity(env), generated=utc(now);
  if (!generated) throw new Error('History recording timestamp is invalid');
  let capture=parse(files['capture.json']), feed=parse(files['validated.json']);
  const hasEvidence=Object.keys(files).some(name=>['capture.json','validated.json'].includes(name));
  let status=hasEvidence?'invalid':'missing';
  const match=capture?.capture_schema==='philly-ensemble-collector-v1' && capture.test_only!==true &&
    capture.execution_location==='github_actions_once' && feed?.schema==='philly-ensemble-pages-v1' && feed.test_only===false &&
    utc(capture.saved_at_utc) && utc(feed.generated_at_utc) &&
    feed.summary?.source_capture_saved_at_utc===capture.saved_at_utc &&
    Math.abs(Date.parse(capture.saved_at_utc)-Date.parse(feed.generated_at_utc))<=300000 &&
    sameModels(capture.records,'requested_model') && sameModels(feed.summary.models,'model');
  if (match) {
    status='captured_unverified';
    if (files['collection-receipt.json']) {
      const receipt=parse(files['collection-receipt.json']);
      const input=Object.fromEntries(['capture.json','validated.json','supplement.json'].filter(k=>files[k]).map(k=>[k,files[k]]));
      try { verifyEvidence(input,receipt,env); status=env.INTEGRITY_RESULT==='success'?'verified':'captured_unverified'; }
      catch { status='invalid'; }
    }
  }
  if (!match || status==='invalid') { capture=null; feed=null; }
  const completion=parse(files['collection-finished.json']);
  const ended=completion?.schema==='collector-completion-v1' && capture && completion.capture_saved_at_utc===capture.saved_at_utc
    ? utc(completion.collection_completed_at_utc) : null;
  const completed=ended && Date.parse(ended)>=Date.parse(capture.saved_at_utc) && Date.parse(ended)<=Date.parse(generated) ? ended : null;
  const began=utc(capture?.started_at_utc), baseEnd=utc(capture?.saved_at_utc);
  const result={ schema:HISTORY_SCHEMA, test_only:false, generated_at_utc:generated, run,
    timing:{ base_collection_started_at_utc:began && Date.parse(began)<=Date.parse(baseEnd) ? began:null,
      base_collection_completed_at_utc:baseEnd, full_collection_completed_at_utc:completed,
      build_at_utc:utc(feed?.generated_at_utc), intended_collection_slot_utc:utc(env.COLLECTOR_SLOT_UTC) },
    workflow:{ offline_validation:choose(env.OFFLINE_VALIDATION_RESULT,OUTCOMES,'unknown'),
      collection:choose(env.COLLECT_RESULT,OUTCOMES,'unknown'), receipt:choose(env.RECEIPT_RESULT,OUTCOMES,'unknown'),
      integrity:choose(env.INTEGRITY_RESULT,OUTCOMES,'unknown') },
    evidence_status:status,
    quality:{ classification:status==='verified'?choose(env.DATA_QUALITY,['complete','degraded','unavailable'],'unverified'):'unverified',
      strict_ready_at_generation:bool(feed?.ready_at_generation) },
    provenance:{ files:FILES.filter(name=>typeof files[name]==='string' && Buffer.byteLength(files[name])<=MAX_EVIDENCE_BYTES)
        .map(name=>({name,sha256:digest(files[name]),byte_length:Buffer.byteLength(files[name])})),
      report_consumption_verified:false, per_value_initialization_verified:false },
    models:Object.keys(MODELS).map(id=>modelRecord(id,capture,feed)) };
  validateHistoryRecord(result);
  return result;
}

// The artifact-to-Git writer rechecks the complete allowlist before publishing.
const enumeration=xs=>x=>xs.includes(x), nullable=check=>x=>x===null || check(x);
const isTime=x=>typeof x==='string' && utc(x)===x, isCount=x=>count(x)===x && x!==null;
const isBool=x=>typeof x==='boolean', isHash=x=>sha(x)===x && x!==null;
const T=nullable(isTime), N=nullable(isCount), B=nullable(isBool), H=nullable(isHash);
const responseShape={requested_at_utc:T,received_at_utc:T,http_status:nullable(x=>http(x)===x),response_sha256:H,
  reported_initialization_utc:T,reported_availability_utc:T,reported_modification_utc:T};
const acquisitionShape={attempt:enumeration([1,2]),selected:isBool,requested_at_utc:T,received_at_utc:T,
  http_status:nullable(x=>http(x)===x),response_sha256:H,collection_status:enumeration(COLLECTIONS),
  metadata_before:responseShape,metadata_after:responseShape,
  transport_attempts:[{attempt:enumeration([1,2,3,4,5]),requested_at_utc:T,received_at_utc:T,http_status:nullable(x=>http(x)===x),status:enumeration(['access_failed','json_received','unknown']),failure_kind:nullable(enumeration(['connection_failure','provider_http_error','other_failure'])),retry_wait_ms:N},5]};
const modelShape={model:enumeration(Object.keys(MODELS)),resolution_degrees:enumeration([0.25,0.5]),
  expected_members:enumeration([21,51]),delivery_provider:x=>x==='Open-Meteo',collection_status:enumeration(COLLECTIONS),
  metadata_status:enumeration(METADATA),cycle_state:enumeration(STATES),cycle_comparison:enumeration(COMPARISONS),
  timing:{initialization_utc:T,provider_available_utc:T,provider_modification_utc:T,downloaded_utc:T,
    previous_initialization_utc:T,prior_published_build_utc:T,nominal_update_interval_seconds:N},
  validation:{usable_at_collection:B,returned_value_checks_passed:B,complete_future_required_variables:B,member_series:N,
    coverage_start_utc:T,coverage_end_utc:T,expected_future_end_utc:T,
    variables:[{variable:enumeration(VARIABLES),status:enumeration(VARIABLE_STATES),missing_values:N,invalid_value_count:N},3]},
  acquisition_attempts:[acquisitionShape,2]};
const recordShape={schema:x=>x===HISTORY_SCHEMA,test_only:x=>x===false,generated_at_utc:isTime,
  run:{id:x=>typeof x==='string'&&/^[1-9]\d{0,19}$/.test(x),attempt:x=>typeof x==='string'&&/^[1-9]\d{0,5}$/.test(x),
    head_sha:x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x),event:enumeration(EVENTS)},
  timing:{base_collection_started_at_utc:T,base_collection_completed_at_utc:T,full_collection_completed_at_utc:T,
    build_at_utc:T,intended_collection_slot_utc:T},
  workflow:{offline_validation:enumeration(OUTCOMES),collection:enumeration(OUTCOMES),receipt:enumeration(OUTCOMES),integrity:enumeration(OUTCOMES)},
  evidence_status:enumeration(['missing','invalid','captured_unverified','verified']),
  quality:{classification:enumeration(['complete','degraded','unavailable','unverified']),strict_ready_at_generation:B},
  provenance:{files:[{name:enumeration(FILES),sha256:isHash,byte_length:x=>Number.isSafeInteger(x)&&x>=0&&x<=MAX_EVIDENCE_BYTES},FILES.length],
    report_consumption_verified:x=>x===false,per_value_initialization_verified:x=>x===false},models:[modelShape,2]};
function checkShape(value,shape) {
  if (typeof shape==='function') return shape(value);
  if (Array.isArray(shape)) return Array.isArray(value) && value.length<=shape[1] && value.every(v=>checkShape(v,shape[0]));
  return value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(key=>Object.hasOwn(shape,key)) && Object.entries(shape).every(([key,child])=>key==='transport_attempts'&&!Object.hasOwn(value,key)||Object.hasOwn(value,key)&&checkShape(value[key],child));
}
export function validateHistoryRecord(record) {
  if (!checkShape(record,recordShape) || !sameModels(record.models,'model') ||
      record.models.some(m=>m.resolution_degrees!==MODELS[m.model].resolution_degrees || m.expected_members!==MODELS[m.model].expected_members ||
        m.validation.variables.length!==3 || VARIABLES.some(v=>m.validation.variables.filter(x=>x.variable===v).length!==1)) ||
      Buffer.byteLength(JSON.stringify(record))>MAX_HISTORY_BYTES) throw new Error('History record failed its publication allowlist');
  const claimedQuality=record.quality.classification!=='unverified';
  if (claimedQuality && (record.evidence_status!=='verified' || record.workflow.integrity!=='success') ||
      record.quality.classification==='complete' && record.quality.strict_ready_at_generation!==true ||
      record.evidence_status==='verified' && record.workflow.integrity!=='success')
    throw new Error('History quality claim is not supported by verified evidence');
  for (const model of record.models) {
    const comparison=model.cycle_comparison, t=model.timing;
    if (['newer_cycle_reported','older_cycle_reported','same_cycle_reported','same_cycle_metadata_changed'].includes(comparison)) {
      if (model.metadata_status!=='provider_metadata_stable_not_value_level_provenance' ||
          ![t.initialization_utc,t.provider_available_utc,t.provider_modification_utc,t.downloaded_utc,
            t.previous_initialization_utc,t.prior_published_build_utc,record.timing.build_at_utc].every(isTime) ||
          Date.parse(t.prior_published_build_utc)>=Date.parse(record.timing.build_at_utc))
        throw new Error('History cycle comparison lacks verified timing fields');
      const order=Math.sign(Date.parse(t.initialization_utc)-Date.parse(t.previous_initialization_utc));
      if (comparison==='newer_cycle_reported' && order!==1 || comparison==='older_cycle_reported' && order!==-1 ||
          comparison.startsWith('same_cycle_') && order!==0)
        throw new Error('History cycle comparison disagrees with its timestamps');
    }
  }
  return record;
}
async function main() {
  const files={};
  for (const name of FILES) {
    try {
      const path=join('_evidence',name), stat=await fs.lstat(path);
      if (!stat.isFile() || stat.size>MAX_EVIDENCE_BYTES) throw new Error('History evidence exceeds file limits');
      files[name]=await fs.readFile(path,'utf8');
    } catch (error) { if (error.code!=='ENOENT') throw new Error('History could not safely read evidence'); }
  }
  const record=makeHistoryRecord(files,process.env);
  await fs.mkdir('_history',{recursive:true});
  await fs.writeFile('_history/model-timing.json',JSON.stringify(record,null,2)+'\n');
  console.log(JSON.stringify({schema:record.schema,run_id:record.run.id,run_attempt:record.run.attempt,
    evidence_status:record.evidence_status,model_count:record.models.length}));
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await main();
