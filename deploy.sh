#!/bin/bash
set -e
exec bash "$(dirname "$0")/update-synology.sh" --bridge "$@"
