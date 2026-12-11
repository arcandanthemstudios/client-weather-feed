/** Operational quality is NOT the strict complete-ensemble readiness gate. */
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';

const MEMBERS = { ecmwf_ifs025_ensemble: 51, cmc_gem_geps: 21 };
const FILES = ['capture.json', 'validated.json', 'supplement.json'];
const HOUR = 3600000;
const finite = x => typeof x === 'number' && Number.isFinite(x);
const stamp = x => typeof x === 'string' ? Date.parse(x) : NaN;
const digest = x => createHash('sha256').update(x).digest('hex');
const require = (condition, message) => { if (!condition) throw new Error(message); };
const identities = rows => Array.isArray(rows) && rows.length === 2 &&
  Object.keys(MEMBERS).every(id => rows.filter(r => r.model === id).length === 1);
const fresh = (received, now) => finite(stamp(received)) && now - stamp(received) >= -300000 &&
  now - stamp(received) <= 90 * 60000;
const completeStats = (s, n) => s?.complete === true && s.n === n && s.expected_n === n &&
  [s.p10, s.median, s.p90].every(finite) && s.p10 <= s.median && s.median <= s.p90;
const future = (time, now) => stamp(time) >= now && stamp(time) <= now + 84 * HOUR;

export function classifyCollection(feed, supplement, now) {
  const readiness = feed.readiness_at_generation;
  require(finite(now) && feed.test_only === false && identities(readiness?.models) &&
    identities(feed.summary?.models) && typeof readiness.ready === 'boolean' &&
    readiness.models.every(c => typeof c.usable === 'boolean') &&
    readiness.ready === readiness.models.every(c => c.usable) &&
    feed.ready_at_generation === readiness.ready, 'Inconsistent base readiness');
  if (readiness.ready) return { quality: 'complete', usable_sources: Object.keys(MEMBERS) };

  // An isolated bad value must never produce a reduced-member statistic.
  // Count only a validated, complete statistic in an actual future hour.
  const usable = [];
  for (const m of feed.summary.models) {
    const c = readiness.models.find(x => x.model === m.model);
    if (m.error || c.fresh_acquisition !== true || c.provider_metadata_guard_passed !== true ||
        !fresh(m.received_at_utc, now)) continue;
    if (m.hourly?.some(h => future(h.valid_utc, now) &&
        ['temperature_c','wind_speed_ms','precipitation_previous_hour_mm'].some(k =>
          completeStats(h[k], MEMBERS[m.model])))) usable.push(m.model);
  }
  // An independently validated forecast supplement may survive a failed base
  // collection. AQ, empty alerts, source metadata and stale forecasts alone
  // cannot turn a failed weather collection green.
  if (supplement?.schema === 'client-weather-supplement-v1' && supplement.test_only === false &&
      supplement.normalizer_version === 'source-checks-v1' &&
      supplement.base_capture_saved_at_utc === feed.summary.source_capture_saved_at_utc &&
      Array.isArray(supplement.sources)) {
    for (const s of supplement.sources) {
      if (s.http_status !== 200 || !fresh(s.received_at_utc, now)) continue;
      if (['nws-hourly', 'nws-forecast'].includes(s.id) && s.status === 'validated_forecast' &&
          s.data?.status === 'validated_forecast' && s.data.properties?.periods?.some(p =>
            finite(stamp(p.startTime)) && stamp(p.startTime) < stamp(p.endTime) &&
            stamp(p.endTime) > now && stamp(p.startTime) <= now + 84 * HOUR &&
            finite(p.temperature) && ['F','C'].includes(p.temperatureUnit))) usable.push(s.id);
      const [model, field] = s.id.split(':');
      if (Object.hasOwn(MEMBERS,model) && ['cloud_cover','sunshine_duration','wind_gusts_10m','rain'].includes(field) &&
          s.status === 'validated' && s.data?.complete_future_window === true && s.data.members === MEMBERS[model] &&
          s.data.hourly?.some(h => future(h.valid_utc,now) && completeStats(h,MEMBERS[model]))) usable.push(s.id);
    }
  }
  return { quality: usable.length ? 'degraded' : 'unavailable', usable_sources: usable };
}

// Human-facing text only. All machine status codes and readiness checks are unchanged.
// Describe detected defects, not a guessed upstream root cause. Only fixed phrases
// and approved model labels can enter annotations, outputs or summaries.
export function collectionMessage(result, feed, capture) {
  if (result.quality === 'complete') return 'Success. Both weather models passed validation.';
  if (!['degraded', 'unavailable'].includes(result.quality)) return 'Validation failure. Data quality could not be determined.';
  if(capture.collection_scope==='ecmwf_only'&&feed.readiness_at_generation.models.find(c=>c.model==='ecmwf_ifs025_ensemble')?.usable===true)return 'Success. ECMWF update passed validation. Canadian GEPS was intentionally not requested.';
  const reasons = [];
  for (const c of feed.readiness_at_generation.models) {
    if (c.usable === true) continue;
    const model = c.model === 'ecmwf_ifs025_ensemble' ? 'ECMWF' : 'Canadian GEPS';
    const m = feed.summary.models.find(x => x.model === c.model);
    const r = capture.records.find(x => x.requested_model === c.model);
    if(capture.collection_scope==='ecmwf_only'&&r?.status==='not_requested'){reasons.push(model+': intentionally not downloaded');continue;}
    const causes = [];
    const vars = r?.numeric_validation?.validated_variables ?? {};
    const bad = (field, reason) => vars[field]?.invalid_values?.some(v => v.reason === reason);
    const problems = field => m?.variables?.[field]?.problems ?? [];
    if (r?.http_status !== 200) {
      const error = typeof r?.error === 'string' ? r.error : '';
      if (/timed?\s*out|timeout/i.test(error)) causes.push('the request timed out');
      else if (Number.isInteger(r?.http_status) && r.http_status >= 400 && r.http_status <= 599)
        causes.push('the provider returned HTTP ' + r.http_status);
      else causes.push('weather data could not be retrieved');
    } else {
      if (bad('precipitation', 'negative') || bad('precipitation', 'unverified_native_negative') ||
          problems('precipitation').some(p => /^Negative (native precipitation|precipitation;)/.test(p)))
        causes.push('negative precipitation values');
      if (causes.includes('negative precipitation values') && r?.precipitation_quality?.proofs) {
        const proof=r.precipitation_quality.proofs;
        const explanation={
          native_array_length_mismatch:'the three-hour verification data had different numbers of timestamps and values',
          native_coverage_incomplete:'the three-hour verification data did not cover the complete forecast',
        };
        if(proof.status==='blocked_native_response')causes.push(explanation[proof.reason]??'the three-hour verification data could not be validated');
        else if(proof.status==='blocked_metadata')causes.push('the model update could not be confirmed for a correction');
        else if(proof.status==='no_eligible_intervals')causes.push('no supported complete interval could be checked against the original model');
        else if(proof.status==='unavailable')causes.push('original-model verification was unavailable');
        else if(proof.status==='checked')causes.push('some precipitation values could not be verified against the original model');
        if(proof.deferred_by_interval_limit>0)causes.push('some intervals exceeded the verification budget');
      }
      if (bad('wind_speed_10m', 'negative') || problems('wind_speed_10m').some(p => /^Negative wind_speed_10m;/.test(p)))
        causes.push('negative wind speeds');
      if (Object.keys(vars).some(k => bad(k, 'non_numeric'))) causes.push('invalid numerical values');
      if (Object.values(vars).some(v => v.missing_values > 0)) causes.push('missing forecast values');
      if (Object.values(vars).some(v => v.window_usable === false)) causes.push('incorrect forecast format or incomplete model data');
      if (!causes.length && m?.error) causes.push('the response did not pass validation');
      if (!causes.length && c.complete_future_required_variables === false) causes.push('incomplete future forecasts');
      if (c.provider_metadata_guard_passed === false) {
        const known = {
          provider_metadata_stale: 'model update information is out of date',
          invalid_or_future_metadata: 'invalid model update information',
          metadata_changed_during_fetch: 'model update changed during collection',
          provider_update_still_propagating: 'model update was still in progress'
        };
        causes.push(known[c.provider_metadata_status] ?? 'model update information could not be verified');
      }
      if (c.fresh_acquisition === false) causes.push('the collection is out of date');
    }
    if (!causes.length) causes.push('data checks failed; exact cause not established');
    reasons.push(model + ': ' + [...new Set(causes)].join(', '));
  }
  const prefix = result.quality === 'degraded'
    ? 'Success. Partial data, usable forecasts retained.'
    : 'Collection failure. No usable weather data.';
  return prefix + (reasons.length ? ' Cause: ' + reasons.join('; ') + '.' : '');
}

export function verifyEvidence(files, receipt, env) {
  const names = Object.keys(files).sort();
  require(receipt.schema === 'collector-producer-receipt-v1' && receipt.test_only === false &&
    receipt.report_consumption_verified === false && receipt.scheduled_report_verified === false &&
    receipt.run_id === env.GITHUB_RUN_ID && receipt.run_attempt === env.GITHUB_RUN_ATTEMPT &&
    receipt.head_sha === env.GITHUB_SHA && receipt.event === env.GITHUB_EVENT_NAME &&
    finite(stamp(receipt.generated_at_utc)), 'Producer receipt identity mismatch');
  require(Array.isArray(receipt.files) && receipt.files.length === names.length &&
    names.every(name => receipt.files.filter(f => f.name === name && f.sha256 === digest(files[name]) &&
      f.byte_length === Buffer.byteLength(files[name])).length === 1), 'Evidence file hash/length mismatch');
  const capture = JSON.parse(files['capture.json']), feed = JSON.parse(files['validated.json']);
  require(capture.capture_schema === 'philly-ensemble-collector-v1' && capture.test_only !== true &&
    capture.execution_location === 'github_actions_once' && feed.schema === 'philly-ensemble-pages-v1' &&
    feed.test_only === false && finite(stamp(capture.saved_at_utc)) && finite(stamp(feed.generated_at_utc)) &&
    receipt.capture_saved_at_utc === capture.saved_at_utc && receipt.build_at_utc === feed.generated_at_utc &&
    feed.summary?.source_capture_saved_at_utc === capture.saved_at_utc &&
    Math.abs(stamp(capture.saved_at_utc) - stamp(feed.generated_at_utc)) <= 300000 &&
    Array.isArray(capture.records) && capture.records.length === 2 &&
    Object.keys(MEMBERS).every(id => capture.records.filter(r => r.requested_model === id).length === 1),
    'Capture/build identity mismatch');
  require(['both','ecmwf_only'].includes(capture.collection_scope??'both')&&capture.records.every(r=>r.status!=='not_requested'||capture.collection_scope==='ecmwf_only'&&r.requested_model==='cmc_gem_geps'&&r.http_status===null&&r.received_at_utc===null&&!r.raw_response)&&(capture.collection_scope!=='ecmwf_only'||capture.records.some(r=>r.requested_model==='cmc_gem_geps'&&r.status==='not_requested')),'Invalid intentional model skip');
  let supplement = null;
  // Missing/invalid optional content stays independent. A byte/hash mismatch
  // above, by contrast, is a hard evidence-integrity failure.
  if (receipt.supplement_status === 'matching_capture') {
    supplement = JSON.parse(files['supplement.json']);
    require(supplement.schema === 'client-weather-supplement-v1' && supplement.test_only === false &&
      supplement.base_capture_saved_at_utc === capture.saved_at_utc, 'Claimed matching supplement does not match');
  }
  return { capture, feed, supplement };
}

export async function verifyRetainedPrecision(capture, directory) {
  const hashes = new Set();
  for (const record of capture.records) {
    for (const r of [record, ...(record.numerical_attempts ?? []).map(a => a.record)]) {
      for (const proof of r?.precipitation_quality?.proofs?.intervals ?? []) {
        require(proof && typeof proof === 'object' && !Array.isArray(proof), 'Invalid precision evidence record');
        const failed = Object.hasOwn(proof, 'error');
        if (failed) require(typeof proof.error === 'string' && proof.error.trim().length > 0,
          'Invalid precision failure evidence');
        // A failed decoder may have no sample, or may have saved the earlier
        // sample before the later request failed. Missing proof is not a bad
        // file hash. Every sample actually claimed must still be checked.
        for (const part of ['previous', 'current']) {
          if (!Object.hasOwn(proof, part)) {
            require(failed, 'Missing claimed precision source sample');
            continue;
          }
          const sample = proof[part];
          require(/^[a-f0-9]{64}$/.test(sample?.sha256 ?? ''), 'Invalid precision source digest');
          hashes.add(sample.sha256);
        }
      }
    }
  }
  // 24 intervals x two source samples x two acquisitions.
  require(hashes.size <= 96, 'Precision evidence count exceeds budget');
  for (const hash of hashes) {
    const path = join(directory, 'ecmwf-precision', hash + '.grib2');
    const st = await fs.lstat(path);
    require(st.isFile() && st.size <= 4 * 1024 * 1024, 'Invalid retained precision file');
    require(digest(await fs.readFile(path)) === hash, 'Retained precision source hash mismatch');
  }
}
async function main() {
  const files = {};
  for (const name of FILES) {
    try { files[name] = await fs.readFile(join('_evidence',name),'utf8'); }
    catch (error) { if (name !== 'supplement.json' || error.code !== 'ENOENT') throw error; }
  }
  const receipt = JSON.parse(await fs.readFile('_evidence/collection-receipt.json','utf8'));
  const { capture, feed, supplement } = verifyEvidence(files,receipt,process.env);
  await verifyRetainedPrecision(capture,'_evidence');
  const result = classifyCollection(feed,supplement,stamp(receipt.generated_at_utc));
  console.log(JSON.stringify({ data_quality: result.quality, strict_ready: feed.ready_at_generation,
    usable_forecast_source_ids: result.usable_sources, evidence_integrity: 'passed' }));
  const message = collectionMessage(result,feed,capture);
  console.log(message);
  if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT,
    'data_quality='+result.quality+'\nquality_message='+message+'\n');
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
    '\n## Collection result\n\n'+message+'\n\nEvidence integrity checks passed. Publication is checked separately.\n'+
    '\nTechnical details: strict ensemble readiness = '+feed.ready_at_generation+'.\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
