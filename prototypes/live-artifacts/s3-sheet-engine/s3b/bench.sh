#!/usr/bin/env bash
set -euo pipefail
engines=(iron formualizer xlcalc univer)
for round in 0 1 2 3 4 5; do
  for offset in 0 1 2 3; do
    engine=${engines[$(( (round + offset) % ${#engines[@]} ))]}
    S3B_ROUND=$round node s3b/node.mjs "$engine"
  done
done
