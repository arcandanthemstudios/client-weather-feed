# Model timing history

This branch retains compact, location-free collection records without an automatic expiry date.

Each immutable observations/YYYY/MM/<run>-<attempt>.json file describes one collection attempt. Repeated downloads and metadata revisions remain separate observations. Provider-reported cycle times do not establish the initialization of every forecast value.

Records exclude coordinates, request URLs, raw forecast values, credentials and private report-consumption records. Full raw archives retain their separate, short retention period. Missing records remain gaps, not evidence of a successful collection.

The main branch documents and implements the recording policy in docs/model-history.md and src/model-history.mjs.
