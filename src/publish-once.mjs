/** One bounded live acquisition, then static export. GitHub schedules it; no daemon. */
import { promises as fs } from 'node:fs';
import { collect, COLLECTION_SCOPES, skippedGEPSRecord } from './collect.mjs';
import { MODELS, TARGET, iso } from './core.mjs';
import { makeFeed, writeSite, renderText } from './static-feed.mjs';
import { readPreviousPublishedCycles } from './cycle-timing.mjs';
const out = process.argv[2] ?? '_site';
const collectionScope=process.env.COLLECTION_SCOPE||'both';
if(!COLLECTION_SCOPES.includes(collectionScope))throw new Error('Invalid collection scope');
let capture;
const collectionStarted = iso(Date.now());
// Read the prior publication alongside acquisition; failure never blocks weather data.
const priorCycles = readPreviousPublishedCycles();
try { capture = await collect({collectionScope}); }
catch (error) {
  const now = iso(Date.now());
  capture = { capture_schema: 'philly-ensemble-collector-v1', started_at_utc: collectionStarted, saved_at_utc: now,
    collection_scope:collectionScope,
    records: Object.keys(MODELS).map(model => collectionScope==='ecmwf_only'&&model==='cmc_gem_geps'?skippedGEPSRecord():({ requested_model: model,
      requested_coordinates: [TARGET.latitude, TARGET.longitude], status: 'access_failed',
      error: String(error?.message ?? error).slice(0,200), http_status: null })) };
}
capture.execution_location = 'github_actions_once';
capture.intended_collection_slot_utc=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(process.env.COLLECTOR_SLOT_UTC??'')&&Number.isFinite(Date.parse(process.env.COLLECTOR_SLOT_UTC))?iso(Date.parse(process.env.COLLECTOR_SLOT_UTC)):null;
capture.previous_published_cycle_snapshot = await priorCycles;
const feed = makeFeed(capture);
await writeSite(out, capture, feed);
// Keep full provenance OUTSIDE the directory published by Pages.
// Workflow artifacts are access-controlled by GitHub but are not private in a public repo.
await fs.mkdir('_evidence', { recursive: true });
await fs.writeFile('_evidence/capture.json', JSON.stringify(capture));
await fs.writeFile('_evidence/validated.json', JSON.stringify(feed));
const status = { generated_at_utc: feed.generated_at_utc, ready_at_generation: feed.ready_at_generation,
  status_at_generation: feed.status_at_generation, expires_at_utc: feed.expires_at_utc,
  models: feed.readiness_at_generation.models, provider_cycle_timing: feed.provider_cycle_timing };
console.log(JSON.stringify(status, null, 2));
if (process.env.GITHUB_OUTPUT) await fs.appendFile(process.env.GITHUB_OUTPUT, `ready=${feed.ready_at_generation}\ngenerated_at_utc=${feed.generated_at_utc}\n`);
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
  '## Weather collection result\n\n```text\n'+renderText(feed)+'```\n');
// Enrichment is independent: an unsupported field cannot erase a good base snapshot.
try {
  await (await import('./supplement.mjs')).main();
  await (await import('./source-checks.mjs')).main();
} catch (error) { console.error('Supplement unavailable: '+String(error.message).slice(0,180)); }
// Base acquisition and completion of the additional sources are different events.
await fs.writeFile('_evidence/collection-finished.json', JSON.stringify({
  schema: 'collector-completion-v1', capture_saved_at_utc: capture.saved_at_utc,
  collection_completed_at_utc: iso(Date.now()) }));
// The independent operational quality job distinguishes degraded data from unavailable data.
// Deployment checks publication only; strict ensemble readiness remains unchanged.
