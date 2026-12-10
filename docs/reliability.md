# Collection deadlines and source use

A successful collection is not a successful report. A recently fetched source is not necessarily a current source. A dated forecast is not necessarily unusable.

## Active collection scheduling (December 10, 2026)

By owner request, the native GitHub cron is removed; the workflow remains enabled for external/manual dispatch and maintenance pushes. The external scheduler previously produced successful timed dispatches. Its deployed configuration and D1 logs are separate from the repository and must be verified; this repository change cannot prove that its proposed new clock times are active. Intended checkpoints, America/New_York: 06:30 (both models), 14:00 (both models), 23:00 (optional ECMWF only when new, with earlier GEPS evidence retained independently). Intended reports: 07:00 daily, 15:00 and 23:15 conditional. Do not imply a selective collection is active until the code and external clock support it. The existing external clock can continue its earlier timing until updated. Never disable workflow_dispatch itself. Check actual run and report receipt timestamps; no synthetic backfill of missed times.

Historical schedule record (not an active cron):


Effective with the November 6, 2026 schedule change on main, the native GitHub workflow uses `31 2 * * *`, `39 8 * * *`, `35 14 * * *` and `23 22 * * *`, each with `timezone: America/New_York`. The intended daily starts are 02:31, 08:39, 14:35 and 22:23 Eastern, replacing 00:36, 06:36, 12:36 and 18:36. The identical `WORKFLOW.yml` reference copy must stay aligned with `.github/workflows/weather.yml`.

| Collection | Intended start, Eastern |
| --- | --- |
| Overnight | 02:31 |
| Morning | 08:39 |
| Afternoon | 14:35 |
| Late evening | 22:23 |

For historical timing audits, apply the schedule actually in effect at each occurrence. October 19 began with 02:00, 09:00 and 16:00; the midday change set 00:35, 06:35 and 15:35. That evening the afternoon slot moved to 14:13, first upcoming on October 20. The October 27 change set 00:03, 05:35 and 13:26. The November 3 change set 00:36, 06:36, 12:36 and 18:36. The November 6 change applies only after its commit reaches main; it does not relabel earlier runs or replay elapsed slots. The completed October 19-25 audit is not restarted or extended.

This was a change to the existing collector's native schedule, not activation of another host or checker. This repository update does not change separate report/check schedules, delivery conditions, notification settings, permissions or privacy rules. A schedule entry is an intended start, not proof of actual execution, publication or report consumption. Inspect actual run history and artifact timestamps. Do not infer a missed collection solely because its acquisition age exceeds 90 minutes, and do not continue expecting superseded native starts.

Collection and report schedules are separate. A collection that starts on time can be acquisition-aged by a later report; a collection scheduled after a report cannot supply that earlier deadline. The 90-minute acquisition label is unchanged and is not the forecast's useful lifetime. Review covered forecast periods, source updates, completeness and newer evidence at report time; record accepted dated use and its reason. Freshly recheck alerts and current observations/air quality. Neither an early collection nor an earlier empty alert response establishes current conditions or an all-clear.

GitHub may delay or drop scheduled starts, especially near the start of an hour. The approved minutes do not guarantee punctuality; no specific minute is treated as a reliability fix. Extra lead time is a buffer and can leave older forecasts at report time if acquisition runs on time. Keep the IANA timezone rather than treating these hours as fixed UTC offsets. The 02:31 local start falls in the skipped hour during spring-forward transitions. GitHub documents that timezone-aware schedules in a skipped hour advance to the next valid time, so this occurrence advances to 03:00. Daylight-saving transitions still require interval-aware forecast review.

## Independent starter and checker, optional and not activated here

`ops/watchdog.py` is a bounded external starter/checker, not another weather-report task. It is inactive until deployed to a connected external host with a securely configured token. `ops/render-watchdog.yaml` is a deployment template, not a claim that an external service exists. Neither is required for the native schedule above. The earlier free Apps Script/cron setup package is also not evidence of an active external service. Review any optional recovery design against the active schedule before activation; do not create extra executions or notifications from a report.

The existing optional design uses local 05:15, 11:15 and 17:15 America/New_York to inspect the existing collection and start the configured workflow on main only when necessary. At :35, it recovers a missed/failed start once, without duplicating a visible active run. At :50, it verifies actual artifacts and records missing/partial results without another start. These are prepared checker windows, not the active native collector starts. The template's original deadlines are 06:00, 12:00 and 18:00, not evidence of current report schedules. If this separate path is later activated, its automatic runs may overlap native runs; workflow concurrency serializes execution, not exactly-once delivery.

The Render template lists both possible UTC offsets. The script uses zoneinfo to execute only the relevant Eastern local-time window, and performs no API calls in the other offset's window. It never replays an elapsed window. The external service remains dependent on GitHub runners and upstream weather services. Neither schedule nor dispatch acceptance guarantees a deadline.

Use one external cron service only if separately activated. Configure GITHUB_ACTIONS_TOKEN in the hosting secret interface, never chat, repository files, generated artifacts, or logs. A fine-grained token should select only this repository with Actions write and Contents read (for the main ref); do not grant account-wide administration. Renew an expiring token through the secret interface. The existing ChatGPT connection's credentials are not exportable by this program.

The checker verifies run path, branch, head, artifact identity/digest, bounded ZIP paths/size, actual 51/21 member arrays, units, UTC coverage, target/grid support and receipts. Green CI and an accepted dispatch are insufficient. It records optional-source status separately. NWS source freshness, live alerts, observations and final claim-specific use still belong to the report consumer. Producer-ready is never all-sources-ready.

No user notifications are sent by the checker. Structured JSON state in each external execution log is the result; process exit success alone is not readiness. No calendar, report body, private addresses, credentials or personal history enter those logs. Do not configure extra email or webhook notifications while activating it. The :50 result is a checkpoint, not proof of the final :00 outcome.

## Two decisions, not one expiry

`acquisition_fresh_until_utc` is 90 minutes after the oldest relevant model receipt. `expires_at_utc` is retained as a compatibility alias with `expiry_semantics=acquisition_age_only_not_forecast_validity`. The limit is unchanged; its meaning is explicit. `eligibleNow` answers only eligibility as a fresh complete collection.

`src/freshness-policy.mjs` provides claim-specific decisions from actually validated inputs. It does not itself replace the raw-data validator. After the collection window closes, review actual source issue/observation and valid times, exact requested-period completeness, newer evidence and material changes. Record a specific reason and evidence for accepting dated fallback. Do not silently relabel it fresh, pool unequal models, or assert same-initialization provenance. Unknown per-value initialization does not forbid a labeled same-valid-period comparison.

Old observations cannot become current readings. Cached empty alerts cannot become an all-clear; a successful live official alert check and applicable geography/validity are required. A daily air forecast cannot become an hourly measured AQI. A future outlook may support only its actual future valid interval, not a present warning. Invalid, test-only, materially superseded or out-of-window evidence stays unusable for that claim. A missing optional field does not erase other valid evidence.

## Collection versus report receipts

`collection-receipt.json` joins the three evidence files in the workflow artifact. It records the actual run/attempt/commit, build, file hashes and collection/validation states. GitHub assigns artifact IDs after upload; consumers join actual artifact metadata. Producer receipts deliberately leave report use unknown and scheduled consumption unverified.

Every actual report must keep a private consumption receipt with run/attempt/commit/artifact ID and archive hash, source issue/valid/observation/receipt times, and per-source collected/validated/used flags. Used sources must identify the actual claim or table they supported. Rejected sources need a specific reason. Record the intended report slot separately from actual execution and completion. Execution start does not establish delivery time. Never upload these report receipts, calendars or personal context into this repository or its public artifacts.

## Acceptance evidence

Run `npm test` and `python3 -m unittest discover -s ops -p 'test_*.py' -v`.

The added tests simulate a missed start, partial base failure, optional failure, duplicate active run, exhausted retry budget, elapsed windows, DST, unsafe archives and false readiness. They do not skip production safety checks or overwrite live data with fixtures. A captured real artifact may additionally be checked locally with an explicitly historical as-of time; this proves decoding of that artifact, not current weather or an unattended schedule. Schedule regression tests check the four daily native starts, Eastern timezone, identical reference copy and retention of validation/receipt steps; they do not establish future punctuality.

Acceptance of the new native timing requires actual scheduled run and artifact timestamps, then a real report recording the exact artifact and fields it used. The optional external-recovery milestones remain separate: deployed service execution and controlled missed-start/partial-source recovery through that path. A manual success, changed prompt, passing test, uploaded artifact or green build alone does not establish scheduled delivery or external activation. Until those events are observed, label the corresponding acceptance checks pending.

Primary platform documentation:
- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
- https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule
- https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event
- https://render.com/docs/cronjobs
- https://render.com/docs/blueprint-spec

## Operational completion versus weather-data quality

Publication success now means Pages deployed and served the exact expected build.
The separate data_quality job reports complete (strict base readiness true),
degraded (at least one independently validated forecast field in a usable
future window), or unavailable (no qualifying forecast). Degraded data produce
a visible warning, not a failed deployment or a false ready flag. An unavailable
collection fails the data_quality job while still allowing a diagnostic Pages
publication. Actual collection/build, evidence integrity, and Pages failures
remain hard failures. A supplemental AQ reading or an empty alert list alone
does not count as a usable weather forecast. The producer receipt no longer
confuses complete future coverage with full numerical validation.

The external watchdog still decodes both ensembles and checks actual coverage
and acquisition age; it does not accept an operationally green run as complete
weather. No checker activation, schedules, or report notification changes are
implied. The system ecCodes binding is reused if working; otherwise signed apt
index/install operations are bounded individually (35 and 45 seconds, plus
kill grace) and the workflow step has a two-minute limit. Decoder failure is
visible and does not authorize corrections or block independent collection.
Caching installed system packages across ephemeral runner versions is avoided
until measured benefit and ABI compatibility justify it.

Human-facing annotations and job summaries use short sentences stating the
result and detected cause, when supported by the evidence. Incomplete data do
not imply publication failed. A successful deployment is stated only after
retrieval verification. The machine values complete/degraded/unavailable,
strict readiness and watchdog criteria remain unchanged. GitHub's own native
email subject and job result labels are separate from these messages.

The official artifact and Pages actions have been updated to Node 24 versions
(upload-artifact 7.0.2, upload-pages-artifact 5.0.0, configure-pages 6.0.0,
deploy-pages 5.0.1). Both setup-node steps select Node 24. Genuine integrity
failures stop publication and may retain a separate one-day
collector-diagnostics archive, never the normal collector-evidence name.
No native schedule or external-service activation changes are made.

## Model cycle timing versus download freshness

Open-Meteo reports model reference, conversion completion and API availability
timestamps. These describe provider metadata, not the initialization of every
value in the rolling forecast series. The 10-minute replication guard remains
unchanged. For each model, the feed and producer receipt now expose release
delay, download age relative to the reported reference and availability, the
earliest provider-recommended recheck, and the next nominal reference time
(not a release prediction). An elapsed reference time does not prove a model
is processing or late. A same-cycle download is explicitly distinguished from
a newer reported cycle, changed metadata on the same cycle and a reported
regression. Regressions require review; they do not establish latest data.

The collector makes one optional, fixed-origin, five-second, 2 MiB maximum
read of the previous public snapshot alongside acquisition. Only a compact
non-test, timestamp-checked model metadata observation is retained, with its
response hash and retrieval/build times in capture evidence; no previous raw
forecast, calendar information or coordinates are added. It is a comparison
to the previous visible publication, not proof that no intervening collection
exists. Unavailable comparison evidence stays unknown and never changes the
numerical or operational readiness rules. No automatic rescheduling or retry
is authorized by these labels. The report must still review actual source
availability, precise valid times and newer evidence.
