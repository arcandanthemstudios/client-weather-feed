#!/usr/bin/env bash
# Ephemeral runner: prefer the installed system binding. Keep apt's entire
# network/install path within 95 s (plus a small bounded import check).
set -eu
probe() {
  timeout --kill-after=2s 5s /usr/bin/python3 -c 'import eccodes; print("ecCodes:", eccodes.codes_get_api_version())'
}
if probe; then
  echo 'Reusing working system decoder.'
  exit 0
fi
# apt verifies signed repository metadata and package integrity. No untrusted
# cached system packages, privilege-bearing cache restore, or pip ABI mixing.
if ! sudo timeout --signal=TERM --kill-after=5s 35s apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 update -qq; then
  echo '::warning::Decoder package index unavailable or timed out. Precision corrections remain unavailable; continue independent collection.'
  exit 0
fi
if ! sudo timeout --signal=TERM --kill-after=5s 45s apt-get -o Acquire::Retries=0 -o Acquire::http::Timeout=10 -o Acquire::https::Timeout=10 install -y --no-install-recommends python3-eccodes; then
  echo '::warning::Decoder installation failed or timed out. Continue independent collection.'
  exit 0
fi
if ! probe; then
  echo '::warning::Decoder import/ABI check failed. Continue without unverified precision corrections.'
fi
