/** Append one allowlisted metadata record. This job alone needs contents:write. */
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HISTORY_REPOSITORY, HISTORY_BRANCH, MAX_HISTORY_BYTES, validateHistoryRecord } from './model-history.mjs';

export function historyPath(record) {
  validateHistoryRecord(record);
  return `observations/${record.generated_at_utc.slice(0,4)}/${record.generated_at_utc.slice(5,7)}/${record.run.id}-${record.run.attempt}.json`;
}
export async function persistHistory(bytes,env,{fetchImpl=fetch}={}) {
  if (typeof bytes!=='string' || Buffer.byteLength(bytes)>MAX_HISTORY_BYTES) throw new Error('History artifact exceeds size limit');
  let record;
  try { record=validateHistoryRecord(JSON.parse(bytes)); } catch { throw new Error('History artifact is invalid'); }
  if (env.GITHUB_REPOSITORY!==HISTORY_REPOSITORY || record.run.id!==env.GITHUB_RUN_ID || record.run.head_sha!==env.GITHUB_SHA || record.run.event!==env.GITHUB_EVENT_NAME ||
      !/^[1-9]\d{0,5}$/.test(env.GITHUB_RUN_ATTEMPT??'') || Number(record.run.attempt)>Number(env.GITHUB_RUN_ATTEMPT) ||
      typeof env.GITHUB_TOKEN!=='string' || !env.GITHUB_TOKEN) throw new Error('History writer requires matching workflow identity and token');
  const path=historyPath(record), base=`https://api.github.com/repos/${HISTORY_REPOSITORY}`;
  async function request(route,options={}) {
    const response=await fetchImpl(base+route,{...options,redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${env.GITHUB_TOKEN}`,
        'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'}});
    const reader=response.body?.getReader(), chunks=[]; let size=0;
    if (reader) try {
      for (;;) {
        const part=await reader.read(); if (part.done) break;
        size+=part.value.byteLength;
        if (size>MAX_HISTORY_BYTES*3) { await reader.cancel(); throw new Error('History API response exceeds size limit'); }
        chunks.push(Buffer.from(part.value));
      }
    } finally { reader.releaseLock(); }
    const text=Buffer.concat(chunks).toString('utf8');
    let data=null; try { data=JSON.parse(text); } catch {}
    return {status:response.status,data};
  }
  const branch=await request(`/git/ref/heads/${HISTORY_BRANCH}`);
  if (branch.status!==200 || !/^[a-f0-9]{40}$/.test(branch.data?.object?.sha??''))
    throw new Error('Dedicated model-history branch is missing or inaccessible');
  for (let attempt=0;attempt<3;attempt++) {
    const existing=await request(`/contents/${path}?ref=${HISTORY_BRANCH}`);
    if (existing.status===200) {
      if (existing.data?.encoding!=='base64' || typeof existing.data.content!=='string') throw new Error('Existing history record could not be verified');
      const previous=Buffer.from(existing.data.content.replace(/\s/g,''),'base64').toString('utf8');
      if (previous!==bytes) throw new Error('History collision: refusing to overwrite a different record');
      return {status:'already_saved',branch:HISTORY_BRANCH,path};
    }
    if (existing.status!==404) throw new Error('History lookup failed');
    const created=await request(`/contents/${path}`,{method:'PUT',body:JSON.stringify({
      message:`Record model timing for run ${record.run.id} attempt ${record.run.attempt}`,branch:HISTORY_BRANCH,
      content:Buffer.from(bytes).toString('base64')})});
    if (created.status===201) {
      const verified=await request(`/contents/${path}?ref=${HISTORY_BRANCH}`);
      if (verified.status!==200 || verified.data?.encoding!=='base64' || typeof verified.data.content!=='string' ||
          Buffer.from(verified.data.content.replace(/\s/g,''),'base64').toString('utf8')!==bytes)
        throw new Error('History write could not be verified');
      return {status:'saved',branch:HISTORY_BRANCH,path};
    }
    if (![409,422].includes(created.status)) throw new Error('History write failed');
    // A racing writer may have created the same file. Reread and compare exact bytes.
  }
  throw new Error('History write conflicts exceeded retry budget');
}
async function main() {
  const path=process.argv[2]??'_history/model-timing.json';
  const stat=await fs.lstat(path);
  if (!stat.isFile() || stat.size>MAX_HISTORY_BYTES) throw new Error('History artifact exceeds file limits');
  const result=await persistHistory(await fs.readFile(path,'utf8'),process.env);
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
    `\nModel timing history ${result.status==='saved'?'saved':'already saved and verified'}: ${result.path}\n`);
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) await main();
