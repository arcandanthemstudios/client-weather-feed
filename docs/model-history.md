# Durable model timing history

Each collection attempt produces a small JSON timing record when the runner can
reach the recording step, including attempts that fail their tests before any
weather can be fetched. Cancellation, runner loss or a saving failure can still
leave a gap. A separate Actions job writes that
record to the `model-history` branch. This branch stores metadata without an
artifact expiration date. It does not replace the short-lived raw evidence archive.

The permanent path is
`observations/YYYY/MM/<collection-run-id>-<collection-attempt>.json`. The month comes
from the record's generation time in UTC. A repeated download of a forecast creates
a separate observation. It does not count as a new model cycle. Consumers can group
observations by model and reported initialization time while retaining revisions to
availability and modification times.

## What is retained

| Record | Meaning |
| --- | --- |
| Model and delivery grid | ECMWF IFS ensemble at 0.25 degrees; GEPS delivery grid at 0.5 degrees |
| Expected members | 51 for ECMWF; 21 for GEPS. Missing values never reduce this denominator. |
| Provider initialization | The latest model reference time reported in provider metadata |
| Provider availability and modification | The provider's reported publication clocks, kept separate from the download clock |
| Before and after metadata | Both metadata snapshots around each bounded acquisition attempt, so changed metadata and retries remain inspectable |
| Request and receive times | When the collector requested and received each response |
| Base collection start and completion | The actual acquisition start and capture save times |
| Full collection completion | End of base and supplemental collection, only from a matching completion record |
| Validation and coverage | Strict readiness, missing and invalid value counts for each required variable, actual coverage and expected future end |
| Workflow identity and outcomes | Run, original collection attempt, code commit, trigger, validation/collection/receipt/integrity outcomes |
| Evidence fingerprints | SHA-256 and byte counts for the files that were actually present |

The resolution field describes the provider delivery grid, not a claim about the
model's native dynamical mesh. GEPS's 0.5-degree grid and 21 members are defined in
[Open-Meteo's GEM source adapter](https://github.com/open-meteo/open-meteo/blob/main/Sources/App/Gem/GemDomain.swift).

A missing value is `null`, never an invented time or zero. The history records
provider assertions; they do not prove which model initialization produced each
value in a rolling API response. `per_value_initialization_verified` and
`report_consumption_verified` remain false. A producer cannot prove that a report
used or delivered its data.

## Failure behavior and verification

The builder uses a fixed allowlist of models, fields, status codes and data types.
It excludes raw forecast values, coordinates, request URLs, source error text,
secrets and private report contents. The writer validates the same allowlist again
before publication. It also rejects unsupported quality and cycle claims.

Evidence is labeled `verified`, `captured_unverified`, `invalid` or `missing`.
Capture and summary must be non-test and refer to the same acquisition. If a
producer receipt exists, its run identity and file hashes must match. A verified
quality classification additionally requires a successful integrity step. Missing
or invalid evidence cannot create model timing observations. A test failure can
still create an attempt record showing that collection was skipped.

The metadata handoff artifact is identified by its immutable artifact ID, not just
its name. Retrying only the history job preserves the original producer attempt.
A saved record is immutable: identical bytes are accepted as an idempotent replay;
different bytes at the same path cause a visible failure. The writer checks the
saved bytes after a create, limits conflict retries, and never overwrites a record.

Only the history job receives `contents: write`. The collection and Pages jobs keep
their existing permissions. A history failure does not prevent a valid weather
snapshot from being published, but it leaves the history job failed so it can be
retried. The dedicated history branch must be initialized before use; the script
never copies the application source tree or creates arbitrary branches.

This is a public repository. The history branch is public metadata, not private
storage. Historical raw evidence and report consumption receipts belong in their
existing private recovery destination. This change does not modify collection
schedules, report schedules, alerts or numerical quality rules.

## Local checks

```sh
node --test test/model-history.test.mjs
npm test
```

`node src/model-history.mjs` reads evidence and step outcomes and writes
`_history/model-timing.json`. The upload step transfers only that file.
`node src/persist-model-history.mjs _history/model-timing.json` verifies the artifact
and saves it to the fixed repository and branch using the history job's token.
