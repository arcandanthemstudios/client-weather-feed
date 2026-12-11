/** Acquisition occurs in this internet-capable Node service, never in the report writer. */
import { createHash } from 'node:crypto';
import { MODELS, TARGET, REQUIRED, iso, validateRecord, parseUTC, assessMetadata } from './core.mjs';
import { inspectNative, PRECIPITATION_POLICY } from './precipitation-quality.mjs';
import { obtainPrecisionProofs, MAX_PRECISION_INTERVALS } from './ecmwf-precision.mjs';
export const FORECAST_ORIGIN = 'https://ensemble-api.open-meteo.com';
export const META_ORIGIN = 'https://api.open-meteo.com';
export const CONNECTION_RETRY_DELAYS_MS=Object.freeze([15000,30000,60000,120000]);
const CONNECTION_FAILURE=/UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|Acquisition timeout|fetch failed/i;
export const COLLECTION_SCOPES=Object.freeze(['both','ecmwf_only']);
export const skippedGEPSRecord=()=>({requested_model:'cmc_gem_geps',status:'not_requested',http_status:null,received_at_utc:null});
export function forecastURL(model, { variables = REQUIRED, probe = false } = {}) {
  if (!MODELS[model]) throw new Error('Unknown named ensemble');
  const url = new URL('/v1/ensemble', FORECAST_ORIGIN);
  const query = { latitude: String(TARGET.latitude), longitude: String(TARGET.longitude),
    models: model, hourly: variables.join(','), timezone: 'UTC', temperature_unit: 'celsius',
    wind_speed_unit: 'ms', precipitation_unit: 'mm', cell_selection: 'nearest', elevation: 'nan' };
  Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
  if (probe) url.searchParams.set('forecast_hours', '6');
  else { url.searchParams.set('past_days', '1'); url.searchParams.set('forecast_days', '4'); }
  return url.toString();
}
// Keep the padded hourly range. Use calendar-day requests for the native
// three-hour companion: explicit end_hour returned 41 times and 40 values
// per member in both Dec 11 collections.
export function nativeECMWFURL({variables=['precipitation'],now=Date.now(),fixedDates=false}={}) {
  const midnight=Date.parse(new Date(now).toISOString().slice(0,10)+'T00:00:00Z'),H=3600000;
  const u=new URL(forecastURL('ecmwf_ifs025_ensemble',{variables}));
  if(fixedDates){
    u.searchParams.delete('past_days');u.searchParams.delete('forecast_days');
    u.searchParams.set('start_date',iso(midnight-24*H).slice(0,10));
    u.searchParams.set('end_date',iso(midnight+96*H).slice(0,10));
  }else u.searchParams.set('forecast_days','5');
  u.searchParams.set('temporal_resolution','hourly_3');
  return u.toString();
}
export function alignedECMWFURL({variables=REQUIRED,now=Date.now(),native=false}={}) {
  if(native)return nativeECMWFURL({variables,now});
  const midnight=Date.parse(new Date(now).toISOString().slice(0,10)+'T00:00:00Z'),H=3600000;
  const u=new URL(forecastURL('ecmwf_ifs025_ensemble',{variables}));
  u.searchParams.delete('past_days');u.searchParams.delete('forecast_days');
  u.searchParams.set('start_hour',iso(midnight-26*H).slice(0,16));
  u.searchParams.set('end_hour',iso(midnight+96*H).slice(0,16));
  return u.toString();
}
export const metadataURL = model => {
  if (!MODELS[model]) throw new Error('Unknown metadata model');
  return `${META_ORIGIN}/data/${model}/static/meta.json`;
};
export function retryDelay(headers, now, fallbackMs) {
  const raw = headers.get('retry-after');
  if (!raw) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - now) : fallbackMs;
}
export async function requestJSON(url, options = {}) {
  const { fetchImpl = globalThis.fetch, clock = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    timeoutMs = 20000, maxBytes = 8 * 1024 * 1024, attempts = 2, maxRetryWaitMs = 10000, connectionRecovery=false } = options;
  const maxAttempts=connectionRecovery?Math.max(attempts,5):attempts;
  const u = new URL(url);
  if (!['https:'].includes(u.protocol) || ![new URL(FORECAST_ORIGIN).hostname, new URL(META_ORIGIN).hostname].includes(u.hostname))
    throw new Error('Collector only calls the two fixed approved Open-Meteo hosts');
  const audits = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = clock(), audit = { attempt, requested_at_utc: iso(started), url };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Acquisition timeout')), timeoutMs);
    let retryMs = null,retryLimit=attempts,retryWaitLimit=maxRetryWaitMs;
    try {
      const res = await fetchImpl(url, { signal: controller.signal, redirect: 'error',
        headers: { Accept: 'application/json', 'User-Agent': 'Philly-Ensemble-Collector/1.0 (personal non-commercial weather reader)' } });
      audit.http_status = res.status;
      audit.response_headers = Object.fromEntries(['content-type', 'date', 'etag', 'last-modified', 'retry-after']
        .map(k => [k, res.headers.get(k)]));
      if (!res.ok) {
        audit.error = `HTTP ${res.status}`;
        if ([429, 500, 502, 503, 504].includes(res.status)) retryMs = retryDelay(res.headers, clock(), 1000 * attempt);
        // Do not retain arbitrary upstream error bodies or execute anything from them.
        try { await res.body?.cancel(); } catch {}
      } else {
        if (!/application\/(?:[\w.+-]*\+)?json/i.test(res.headers.get('content-type') ?? '')) throw new Error('Successful HTTP response is not JSON');
        const declared = Number(res.headers.get('content-length'));
        if (declared > maxBytes) throw new Error('Response exceeds download limit');
        const reader = res.body?.getReader();
        if (!reader) throw new Error('Empty response body');
        const chunks = []; let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read(); if (done) break;
            size += value.byteLength;
            if (size > maxBytes) { await reader.cancel(); throw new Error('Response exceeds download limit'); }
            chunks.push(Buffer.from(value));
          }
        } finally { reader.releaseLock(); }
        const bytes = Buffer.concat(chunks);
        let raw;
        try { raw = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Malformed JSON'); }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.error) throw new Error('API error or unexpected JSON payload');
        audit.received_at_utc = iso(clock());
        audit.byte_length = size;
        audit.response_sha256 = createHash('sha256').update(bytes).digest('hex');
        audit.status = 'json_received'; audits.push(audit);
        return { ...audit, raw_response: raw, attempts: audits };
      }
    } catch (error) {
      audit.error = String(error?.cause?.code ?? error?.code ?? error?.message ?? error).slice(0, 200);
      // Transport failures get a bounded retry, not an uncontrolled hostname sweep.
      if(connectionRecovery&&CONNECTION_FAILURE.test(audit.error)){
        retryMs=CONNECTION_RETRY_DELAYS_MS[attempt-1]??null;
        retryLimit=5;retryWaitLimit=120000;audit.failure_kind='connection_failure';
      }else if (!/JSON|download limit|unexpected|API error/i.test(audit.error)) retryMs = 1000 * attempt;
    } finally { clearTimeout(timer); }
    audit.received_at_utc = iso(clock()); audit.status = 'access_failed';
    if(retryMs!==null&&retryMs>retryWaitLimit) audit.do_not_retry_before_utc=iso(clock()+retryMs);
    const retrying=attempt<retryLimit&&retryMs!==null&&retryMs<=retryWaitLimit;
    if(retrying)audit.retry_wait_ms=retryMs;
    audits.push(audit);
    if(!retrying)break;
    await sleep(retryMs);
  }
  return { ...audits.at(-1), attempts: audits };
}
async function collectModelOnce(model, options = {}) {
  const variables = options.variables ?? REQUIRED;
  const precision=model==='ecmwf_ifs025_ensemble'&&variables.includes('precipitation')&&options.precisionChecks!==false;
  const rangeNow=options.rangeNow??(options.clock??Date.now)();
  const url=precision&&!options.probe?alignedECMWFURL({variables,now:rangeNow}):forecastURL(model,{variables,probe:options.probe});
  const metadata_before = await requestJSON(metadataURL(model), { ...options, attempts: 1, maxBytes: 128 * 1024 });
  const payload = await requestJSON(url,{...options,connectionRecovery:options.transportRecovery===true});
  // Skip another request after a forecast failure; it cannot establish value-level success.
  let native = null, nativeAttempts = [], nativeCheck = null;
  if (model === 'ecmwf_ifs025_ensemble' && variables.includes('precipitation') &&
      payload.raw_response && options.precisionChecks !== false) {
    try {
      const shape = validateRecord({ requested_model: model, ...payload }, ['precipitation']);
      if (shape.variables.precipitation.window_usable) {
        const clock=options.clock??Date.now;
        const sameDay=iso(clock()).slice(0,10)===iso(rangeNow).slice(0,10);
        const fetchNative=async fixedDates=>{
          const response=await requestJSON(nativeECMWFURL({now:rangeNow,fixedDates}),{...options,attempts:1,connectionRecovery:false,maxBytes:2*1024*1024});
          const checked=inspectNative({requested_model:model,raw_response:payload.raw_response,
            precipitation_quality:{native:response,require_complete_coverage:true}});
          nativeAttempts.push({request_mode:fixedDates?'fixed_dates':'relative_days',response,
            validation_status:checked.status,validation_reason:checked.reason??null,diagnostics:checked.diagnostics??null});
          return {response,checked};
        };
        let chosen=await fetchNative(!sameDay);
        // One alternative only for a malformed/incomplete successful response.
        // Do not retry an HTTP failure, bypass Retry-After or splice data.
        if(sameDay&&chosen.response.http_status===200&&chosen.response.raw_response&&chosen.checked.status!=='checked'&&
            !chosen.response.response_headers?.['retry-after']){
          const fallback=await fetchNative(true);
          if(fallback.checked.status==='checked')chosen=fallback;
        }
        native=chosen.response;nativeCheck=chosen.checked;
      }
    } catch { /* Structural failures remain failures; no corrective source request. */ }
  }
  const metadata_after = payload.raw_response ? await requestJSON(metadataURL(model), {
    ...options, attempts: 1, maxBytes: 128 * 1024 }) : { status: 'not_attempted_after_forecast_failure' };
  const result = { requested_model: model, requested_coordinates: [TARGET.latitude, TARGET.longitude],
    delivery_provider: 'Open-Meteo', model_initialization: null,
    ...payload, metadata_before, metadata_after };
  if (native) {
    result.precipitation_quality = { policy: PRECIPITATION_POLICY, native,
      require_complete_coverage:true,native_attempts:nativeAttempts,
      source_response_sha256: result.response_sha256, native_response_sha256: native.response_sha256,
      proofs: { status: 'not_needed', intervals: [] } };
    const q=result.precipitation_quality, check=nativeCheck??inspectNative(result);
    if(check.status!=='checked'){
      q.proofs={status:'blocked_native_response',reason:check.reason??'native_response_unavailable',intervals:[]};
    }else{
      const meta=assessMetadata(metadata_before,metadata_after,native.received_at_utc??result.received_at_utc);
      const H=3600000, hourlyTimes=result.raw_response.hourly.time.map(parseUTC);
      const overlapping=check.intervals.filter(x=>{
        const end=Date.parse(x.valid_utc);
        return end>=hourlyTimes[0]&&end-2*H<=hourlyTimes.at(-1);
      });
      if(overlapping.length){
        const run=Date.parse(meta.provider_reported_initialization_utc), now=Date.parse(result.received_at_utc);
        const eligible=overlapping.filter(x=>{
          const end=Date.parse(x.valid_utc),step=(end-run)/H;
          return end-2*H>=hourlyTimes[0]&&end<=hourlyTimes.at(-1)&&Number.isInteger(step)&&step>=6&&step<=144&&step%3===0;
        }).sort((a,b)=>Number(Date.parse(b.valid_utc)>=now)-Number(Date.parse(a.valid_utc)>=now)||
          Date.parse(a.valid_utc)-Date.parse(b.valid_utc)||a.member_id-b.member_id);
        const intervals=eligible.slice(0,MAX_PRECISION_INTERVALS);
        const audit={candidate_count:overlapping.length,eligible_count:eligible.length,requested_count:0,
          deferred_by_interval_limit:Math.max(0,eligible.length-MAX_PRECISION_INTERVALS),
          ineligible_count:overlapping.length-eligible.length,interval_limit:MAX_PRECISION_INTERVALS};
        if(meta.status!=='provider_metadata_stable_not_value_level_provenance'||meta.native_temporal_resolution_seconds!==10800){
          q.proofs={...audit,status:'blocked_metadata',reason:meta.status,intervals:[]};
        }else if(!intervals.length){
          q.proofs={...audit,status:'no_eligible_intervals',reason:'no_complete_supported_run_interval',intervals:[]};
        }else{
          audit.requested_count=intervals.length;
          try{
            const decoded=await (options.precisionProofsImpl??obtainPrecisionProofs)({
              initialization_utc:meta.provider_reported_initialization_utc,latitude:result.raw_response.latitude,
              longitude:result.raw_response.longitude,intervals});
            q.proofs={...decoded,...audit};
          }catch{
            q.proofs={...audit,status:'unavailable',reason:'decoder_failed',intervals:[]};
          }
        }
      }
    }
  }
  if (payload.raw_response) {
    try {
      const v = validateRecord(result, variables);
      result.numeric_validation = { validated_variables: Object.fromEntries(Object.entries(v.variables)
        .map(([k, x]) => [k, { usable: x.usable, window_usable: x.window_usable ?? false,
          missing_values: x.missing_values ?? null, invalid_value_count: x.invalid_value_count ?? 0,
          invalid_values: x.invalid_values ?? [],
          precision_adjustments: x.quality?.corrections ?? [], native_rejections: x.quality?.rejected ?? [],
          ...(x.quality ? {native_check_status:x.quality.native_check_status,native_check_reason:x.quality.native_check_reason,
            precision_proof_status:x.quality.precision_proof_status} : {}),
          problems: x.problems }])),
        member_series: v.expected_members, grid_distance_km: v.grid_distance_km,
        returned_coordinates: v.sampled_coordinates, problems: v.problems,
        model_initialization: null, same_run_comparison_permitted: false };
      result.status = v.problems.length ? 'partial_or_invalid_numerical_response' : 'numerical_values_received_initialization_unverified';
    } catch (error) { result.status = 'invalid_numerical_response'; result.validation_error = error.message; }
  }
  return result;
}
export const NUMERICAL_RETRY_WAIT_MS = 5000;
export const MAX_NUMERICAL_RETRIES = 1;
function hasNumericalDefect(record) {
  const v = record.numeric_validation;
  return Boolean(v && (v.problems.length || Object.values(v.validated_variables).some(x => x.missing_values > 0)));
}
function retryIsComplete(first, retry) {
  if (!retry.numeric_validation || hasNumericalDefect(retry)) return false;
  const meta = assessMetadata(retry.metadata_before, retry.metadata_after, retry.received_at_utc);
  if (['provider_metadata_stale', 'invalid_or_future_metadata', 'metadata_changed_during_fetch',
    'provider_update_still_propagating'].includes(meta.status)) return false;
  // A shorter response must not erase the original response's unaffected periods.
  const before = first.raw_response.hourly.time.map(parseUTC), after = retry.raw_response.hourly.time.map(parseUTC);
  return after[0] <= before[0] && after.at(-1) >= before.at(-1);
}
export async function collectModel(model, options = {}) {
  const clock = options.clock ?? Date.now, sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  // At most two transport attempts initially, then one numerical re-acquisition with one transport attempt.
  const bounded={...options,rangeNow:options.rangeNow??clock(),transportRecovery:options.transportRecovery!==false&&(options.attempts??2)>1,attempts:Math.max(1,Math.min(2,options.attempts??2))};
  const first = await collectModelOnce(model, bounded);
  const audit = { max_numerical_retries: MAX_NUMERICAL_RETRIES, performed: false, selected_attempt: 1,
    reason: 'no_numerical_retry_needed', response_splicing_permitted: false };
  if (!hasNumericalDefect(first)) return { ...first, numerical_retry: audit };
  const wait = retryDelay(new Headers(first.response_headers ?? {}), clock(), NUMERICAL_RETRY_WAIT_MS);
  const maxWait = Math.min(10000, options.maxRetryWaitMs ?? 10000);
  if (!Number.isFinite(wait) || wait > maxWait) return { ...first, numerical_retry: {
    ...audit, reason: 'provider_retry_after_exceeds_budget',
    do_not_retry_before_utc: Number.isFinite(wait) ? iso(clock() + wait) : null } };
  await sleep(wait);
  // This is a complete, independently bracketed acquisition of the SAME source. No member/field mixing.
  const retry = await collectModelOnce(model, {...bounded,attempts:1,transportRecovery:false});
  const useRetry = retryIsComplete(first, retry), selected = useRetry ? retry : first;
  return { ...selected,
    numerical_attempts: [{ acquisition_attempt: 1, record: first }, { acquisition_attempt: 2, record: retry }],
    numerical_retry: { ...audit, performed: true, wait_ms: wait, selected_attempt: useRetry ? 2 : 1,
      latest_attempt_status: retry.status, latest_attempt_received_at_utc: retry.received_at_utc,
      reason: useRetry ? 'selected_complete_retry_response' : 'retained_original_retry_failed_or_not_complete',
      original_response_sha256: first.response_sha256 ?? null, retry_response_sha256: retry.response_sha256 ?? null } };
}
export async function collect(options = {}) {
  const collectionScope=options.collectionScope??'both';
  if(!COLLECTION_SCOPES.includes(collectionScope))throw new Error('Invalid collection scope');
  const clock = options.clock ?? Date.now;
  const started = iso(clock()), records = [];
  // Serial model collection avoids bursty member requests. Neither upstream counts as a third provider vote.
  for(const model of Object.keys(MODELS))records.push(collectionScope==='ecmwf_only'&&model==='cmc_gem_geps'?skippedGEPSRecord():await collectModel(model,options));
  return { capture_schema: 'philly-ensemble-collector-v1', started_at_utc: started,
    saved_at_utc: iso(clock()), execution_location: 'standalone_node_service',collection_scope:collectionScope,
    scope: options.probe ? 'Six-hour connectivity probe, not a briefing' :
      'Three-day plus following-night temperature, water-equivalent precipitation and sustained wind; rolling-run provenance unverified',
    records };
}
