#!/bin/sh
exec node "$(dirname "$0")/omp-conductor.mjs" "$@"
