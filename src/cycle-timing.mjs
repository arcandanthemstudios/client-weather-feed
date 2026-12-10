/** Provider cycle timing is distinct from download age and numerical readiness. */
import { createHash } from 'node:crypto';
const MODELS = ['ecmwf_ifs025_ensemble','cmc_gem_geps'];
const PREVIOUS = 'https://arcandanthemstudios.github.io/client-weather-feed/latest.json';
const MAX_BYTES = 2 * 1024 * 1024;
const SETTLE = 10 * 60000;
const STABLE = 'provider_metadata_stable_not_value_level_provenance';
const stamp = x => typeof x === 'string' && /Z$/.test(x) ? Date.parse(x) : NaN;
const finite = Number.isFinite;
const iso = t => new Date(t).toISOString();
const elapsed = (end,start) => Math.round((end-start)/60000*10)/10;

function timingFields(m) {
  const md = m?.metadata;
  if (!MODELS.includes(m?.model) || !md) return null;
  const init = stamp(md.provider_reported_initialization_utc);
  const avail = stamp(md.provider_availability_utc);
  const modified = stamp(md.provider_modification_utc);
  const received = stamp(m.received_at_utc);
  if (![init,avail,modified,received].every(finite) || init > avail || init > modified ||
      init > received || avail > received + 300000 || modified > received + 300000) return null;
  return { model:m.model, status:md.status, initialization_utc:iso(init),
    available_utc:iso(avail), modified_utc:iso(modified), received_utc:iso(received),
    interval_seconds:Number.isSafeInteger(md.nominal_update_interval_seconds) && md.nominal_update_interval_seconds >= 60 && md.nominal_update_interval_seconds <= 7*86400
      ? md.nominal_update_interval_seconds : null };
}

export function extractPriorCycles(body, checkedAt) {
  const built = stamp(body?.generated_at_utc);
  const captured = stamp(body?.summary?.source_capture_saved_at_utc);
  if (body?.schema !== 'client-ensemble-pages-v1' || body.test_only !== false ||
      !finite(checkedAt) || !finite(built) || !finite(captured) ||
      built > checkedAt || captured > checkedAt || Math.abs(built-captured)>300000 ||
      !Array.isArray(body.summary?.models)) return null;
  const models = [];
  for (const id of MODELS) {
    const rows = body.summary.models.filter(m=>m.model===id);
    if (rows.length!==1) continue;
    const row=timingFields(rows[0]);
    if (row?.status===STABLE && stamp(row.received_utc)<=built+300000 &&
        stamp(row.available_utc)+SETTLE<=stamp(row.received_utc)) models.push(row);
  }
  return {source:'previous_publication',build_utc:iso(built),models};
}

export async function readPreviousPublishedCycles({fetchImpl=fetch,clock=Date.now}={}) {
  const checked=clock();
  const fail=reason=>({status:reason,checked_at_utc:iso(checked),models:[]});
  try {
    const url=new URL(PREVIOUS);
    url.searchParams.set('cycle_check',String(checked));
    const res=await fetchImpl(url.toString(),{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(5000)});
    if (!res.ok || !res.body) return fail('previous_publication_unavailable');
    const len=Number(res.headers.get('content-length'));
    if (finite(len)&&len>MAX_BYTES) return fail('previous_publication_over_budget');
    const reader=res.body.getReader(),chunks=[];let total=0;
    try {
      for (;;) {
        const {done,value}=await reader.read();
        if (done) break;
        total+=value.byteLength;
        if(total>MAX_BYTES){await reader.cancel();return fail('previous_publication_over_budget');}
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    const bytes=Buffer.concat(chunks);
    const prior=extractPriorCycles(JSON.parse(bytes.toString('utf8')),checked);
    return prior ? {status:'previous_publication_read',checked_at_utc:iso(checked),
      response_sha256:createHash('sha256').update(bytes).digest('hex'),...prior} :
      fail('previous_publication_not_verified');
  } catch { return fail('previous_publication_unavailable'); }
}

export function describeCycle(model, prior, builtAt) {
  const c=timingFields(model);
  const base={model:model.model,provider_metadata_status:model.metadata?.status??'metadata_unavailable',
    cycle_comparison:'unverified',prior_published_build_utc:null,previous_initialization_utc:null,
    initialization_utc:null,provider_available_utc:null,provider_modification_utc:null,
    downloaded_utc:model.received_at_utc??null,availability_delay_minutes:null,
    minutes_since_availability_at_download:null,cycle_age_minutes_at_download:null,
    earliest_recheck_utc:null,next_nominal_reference_utc:null,newer_nominal_reference_elapsed:null,
    per_value_initialization_verified:false,comparison_basis:'provider metadata, not value-level provenance'};
  if(model.collection_status==='not_requested')return {...base,state:'not_requested'};
  if(!c)return {...base,state:'metadata_unavailable'};
  const init=stamp(c.initialization_utc),avail=stamp(c.available_utc),received=stamp(c.received_utc);
  const next=c.interval_seconds?init+c.interval_seconds*1000:null;
  const fields={...base,initialization_utc:c.initialization_utc,provider_available_utc:c.available_utc,
    provider_modification_utc:c.modified_utc,downloaded_utc:c.received_utc,
    availability_delay_minutes:elapsed(avail,init),minutes_since_availability_at_download:elapsed(received,avail),
    cycle_age_minutes_at_download:elapsed(received,init),earliest_recheck_utc:iso(avail+SETTLE),
    next_nominal_reference_utc:next===null?null:iso(next),
    newer_nominal_reference_elapsed:next===null?null:received>=next};
  if(c.status==='metadata_changed_during_fetch')return {...fields,state:'provider_update_detected_during_download'};
  if(c.status==='provider_update_still_propagating'||received<avail+SETTLE)
    return {...fields,state:'provider_update_settling'};
  if(c.status!==STABLE)return {...fields,state:'provider_metadata_requires_review'};
  const old=prior?.models?.filter(x=>x.model===c.model);
  const oldBuild=stamp(prior?.build_utc);
  if(prior?.status!=='previous_publication_read'||!finite(oldBuild)||oldBuild>=builtAt||
      old?.length!==1||old[0].status!==STABLE||!finite(stamp(old[0].initialization_utc))||
      !finite(stamp(old[0].available_utc))||!finite(stamp(old[0].modified_utc))||
      !finite(stamp(old[0].received_utc))||stamp(old[0].received_utc)>received||
      stamp(old[0].available_utc)+SETTLE>stamp(old[0].received_utc))
    return {...fields,state:'provider_cycle_reported',cycle_comparison:'no_verified_prior_publication'};
  const prev=old[0],before=stamp(prev.initialization_utc);
  // Compare instants, not equivalent UTC spellings such as Z and .000Z.
  let comparison=init>before?'newer_cycle_reported':init<before?'older_cycle_reported':
    avail!==stamp(prev.available_utc)||stamp(c.modified_utc)!==stamp(prev.modified_utc)?'same_cycle_metadata_changed':'same_cycle_reported';
  return {...fields,state:comparison==='older_cycle_reported'?'provider_metadata_requires_review':'provider_cycle_reported',
    cycle_comparison:comparison,prior_published_build_utc:iso(oldBuild),previous_initialization_utc:prev.initialization_utc};
}

export function expectedCycleForSlot(model,slot){
  if(!MODELS.includes(model)||!finite(stamp(slot)))return null;
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(stamp(slot))).map(x=>[x.type,x.value]));
  const time=p.hour+':'+p.minute,date=p.year+'-'+p.month+'-'+p.day;
  const hour=time==='06:30'?0:time==='14:00'?(model==='cmc_gem_geps'?12:6):time==='23:00'&&model==='ecmwf_ifs025_ensemble'?18:null;
  return hour===null?null:date+'T'+String(hour).padStart(2,'0')+':00:00.000Z';
}
export function compareExpectedCycle(t,slot){
  const expected=expectedCycleForSlot(t.model,slot),actual=stamp(t.initialization_utc);
  return {...t,expected_reference_utc:expected,expected_cycle_status:!expected?'not_applicable':t.state==='provider_update_settling'?'update_settling':t.state!=='provider_cycle_reported'||!finite(actual)?'unverified':actual<stamp(expected)?'expected_cycle_not_yet_reported':'expected_or_newer_cycle_reported'};
}
export function cycleMessage(c) {
  const label=c.model==='ecmwf_ifs025_ensemble'?'ECMWF':'Canadian GEPS';
  if(c.state==='not_requested')return label+': Not downloaded in this update. Earlier verified data retain their original time.';
  const message={
    metadata_unavailable:'Model update time unavailable; a recent download does not establish a newer forecast.',
    provider_update_detected_during_download:'Model update changed during download. Do not treat the data as a settled new edition.',
    provider_update_settling:'A model update was reported recently. Allow ten minutes for the provider to finish copying it.',
    provider_metadata_requires_review:'Model update information needs review. Do not claim the latest forecast.'
  }[c.state]??({
    newer_cycle_reported:'Provider reports a newer model cycle than the previous published snapshot.',
    same_cycle_reported:'Same reported model cycle as the previous published snapshot. Newly downloaded, not a new model cycle.',
    same_cycle_metadata_changed:'Same reported model cycle; its update metadata changed. No new model cycle established.',
    no_verified_prior_publication:'Model cycle reported; no verified earlier publication to compare.'
  }[c.cycle_comparison]??'Model cycle comparison unavailable.');
  return label+': '+message+(c.initialization_utc?' Reference time: '+c.initialization_utc+
    '; provider availability: '+c.provider_available_utc+'; download: '+c.downloaded_utc+
    '; release delay: '+c.availability_delay_minutes+' minutes.':'');
}
