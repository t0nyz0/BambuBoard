#!/bin/bash
# Standalone install/update for a Synology NAS. deploy.sh uses the same
# updater with bridge networking for new installs.
set -eo pipefail

if [ "$#" -eq 0 ]; then
  if [ "$(id -u)" -ne 0 ]; then exec sudo "$0"; fi
  fresh_network=host
  fresh_data="$HOME/bambuboard-data"
elif [ "${1:-}" = --bridge ] && [ "$#" -eq 1 ]; then
  fresh_network=bridge
  fresh_data="$PWD/data"
else
  printf 'Usage: %s [--bridge]\n' "$0" >&2
  exit 2
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required. See https://docs.docker.com/get-docker/" >&2
  exit 1
fi

image=ghcr.io/t0nyz0/bambuboard:latest
name=bambuboard
default_target=/usr/src/app/data
target="$default_target"
previous=
replacement=
lock=
stopped_previous=false
renamed_previous=false
healthy=false
was_running=false
network="$fresh_network"
restart=unless-stopped
mount_args=()
user_args=()
env_args=()
port_args=()
extra_host_args=()
primary_network_args=()
secondary_network_plan=()
legacy_mac=

fail() { printf 'BambuBoard update: %s\n' "$1" >&2; exit 1; }
inspect() { docker container inspect --format "$1" "$2"; }
mount_identity() {
  local mounts destination identity
  mounts="$(inspect '{{range .Mounts}}{{if .RW}}{{printf "%s|%s|%s|%s\n" .Destination .Type .Name .Source}}{{end}}{{end}}' "$1")" || return
  while IFS='|' read -r destination identity; do
    if [ "$destination" = "$target" ]; then
      printf '%s\n' "$identity"
      return
    fi
  done <<< "$mounts"
}

extra_hosts() { inspect '{{range .HostConfig.ExtraHosts}}{{println .}}{{end}}' "$1"; }
network_snapshot() { inspect '{{json .NetworkSettings.Networks}}' "$1"; }

# Use the image's Node to read Docker's JSON. The standalone installer does
# not require jq and can use the single-network syntax of older Docker CLIs.
network_plan() {
  docker run --rm -i --network none "$image_id" node -e '
    const fs = require("node:fs");
    const [mode, phase, legacyMac] = process.argv.slice(1);
    const networkMode = !mode || mode === "default" ? "bridge" : mode;
    const isPrimary = ([name, endpoint]) => name === networkMode || endpoint.NetworkID === networkMode;
    const normalizeIPv6 = ip => ip ? new URL("http://[" + ip + "]").hostname : "";
    const snapshots = fs.readFileSync(0, "utf8").trimEnd().split("\n").map(JSON.parse);
    const endpoints = snapshot => Object.entries(snapshot || {}).sort(([a], [b]) => a.localeCompare(b));
    const requested = endpoint => {
      const ipam = endpoint.IPAMConfig || {};
      return {
        ip: ipam.IPv4Address || "",
        ip6: ipam.IPv6Address || "",
        linkLocal: [...(ipam.LinkLocalIPs || [])].sort(),
        aliases: [...(endpoint.Aliases || [])].sort(),
        links: [...(endpoint.Links || [])].sort(),
        driverOptions: Object.entries(endpoint.DriverOpts || {}).sort(),
        gatewayPriority: endpoint.GwPriority || 0
      };
    };
    if (phase === "verify") {
      const original = endpoints(snapshots[0]);
      const replacement = endpoints(snapshots[1]);
      if (original.length !== replacement.length || original.some((entry, index) => {
        const [name, originalEndpoint] = entry;
        const [newName, endpoint] = replacement[index];
        const options = requested(originalEndpoint);
        return name !== newName || (originalEndpoint.NetworkID && originalEndpoint.NetworkID !== endpoint.NetworkID) ||
          JSON.stringify(options) !== JSON.stringify(requested(endpoint)) ||
          (options.ip && options.ip !== endpoint.IPAddress) ||
          (options.ip6 && normalizeIPv6(options.ip6) !== normalizeIPv6(endpoint.GlobalIPv6Address)) ||
          (legacyMac && isPrimary(entry) && legacyMac.toLowerCase() !== endpoint.MacAddress?.toLowerCase());
      })) {
        console.error("The replacement did not retain the original Docker network settings.");
        process.exitCode = 1;
      }
    } else {
      const emit = (kind, value) => process.stdout.write(kind + "\0" + value + "\0");
      const attached = endpoints(snapshots[0]);
      if (attached.length && !attached.some(isPrimary)) {
        throw new Error("The original primary Docker network is detached. Use its existing deployment definition.");
      }
      for (const entry of attached) {
        const [name, endpoint] = entry;
        const primary = isPrimary(entry);
        const options = requested(endpoint);
        const kind = primary ? "primary" : "secondary";
        const add = (flag, value) => { emit(kind, flag); emit(kind, value); };
        if (primary && (options.driverOptions.length || options.gatewayPriority)) {
          throw new Error("The primary Docker network has driver options or a gateway priority that this installer cannot replay.");
        }
        if (options.ip) add("--ip", options.ip);
        if (options.ip6) add("--ip6", options.ip6);
        for (const ip of options.linkLocal) add("--link-local-ip", ip);
        for (const alias of options.aliases) add(primary ? "--network-alias" : "--alias", alias);
        for (const link of options.links) add("--link", link);
        for (const [key, value] of options.driverOptions) add("--driver-opt", key + "=" + value);
        if (options.gatewayPriority) add("--gw-priority", String(options.gatewayPriority));
        if (!primary) emit("connect", endpoint.NetworkID || name);
      }
      emit("end", "");
    }
  ' "$network" "$1" "$legacy_mac"
}

# A rollback uses original container IDs. A failed or interrupted second
# updater must never remove a container it did not create.
cleanup() {
  local status=$?
  trap - EXIT HUP INT TERM
  if [ "$healthy" = false ]; then
    if [ -n "$replacement" ]; then
      docker rm -f "$replacement" >/dev/null || echo "Could not remove failed replacement $replacement." >&2
    fi
    if [ "$renamed_previous" = true ]; then
      docker rename "$previous" "$name" || echo "Previous container $previous could not be renamed." >&2
    fi
    if [ "$stopped_previous" = true ] && [ "$was_running" = true ]; then
      docker start "$previous" >/dev/null && echo 'Previous BambuBoard container restarted.' >&2 ||
        echo "Previous container $previous could not be restarted." >&2
    fi
  fi
  if [ -n "$lock" ]; then
    docker rm "$lock" >/dev/null || echo "Could not release update lock $lock." >&2
  fi
  exit "$status"
}

echo 'Pulling BambuBoard…'
docker pull "$image"
image_id="$(docker image inspect --format '{{.Id}}' "$image")"
image_user="$(docker image inspect --format '{{.Config.User}}' "$image_id")"
# Keep a Docker-side lock across the staging name change and rollback, even
# when two invocations come from different accounts or working directories.
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
lock="$(docker create --name "$name-upgrade-lock" --network none "$image_id" true)" ||
  fail "Could not reserve the update. Check whether $name-upgrade-lock belongs to an update already in progress."
# Listing with an exact name lets daemon errors abort instead of being
# confused with a fresh installation.
previous="$(docker ps -aq --no-trunc --filter "name=^/${name}$")"

if [ -n "$previous" ]; then
  if [ -n "$(inspect '{{with .Config.Labels}}{{index . "com.docker.compose.project"}}{{end}}' "$previous")" ]; then
    fail 'This container is managed by Docker Compose. Update it with its existing Compose project and data volume.'
  fi
  if [ "$(inspect '{{.HostConfig.AutoRemove}}' "$previous")" != false ]; then
    fail 'This container uses Docker --rm. Stopping it would remove the rollback container. Recreate it without --rm using its existing data mount before running this updater.'
  fi
  was_running="$(inspect '{{.State.Running}}' "$previous")"
  network="$(inspect '{{.HostConfig.NetworkMode}}' "$previous")"
  restart="$(inspect '{{with .HostConfig.RestartPolicy}}{{.Name}}{{if and (eq .Name "on-failure") (gt .MaximumRetryCount 0)}}:{{.MaximumRetryCount}}{{end}}{{end}}' "$previous")"
  restart="${restart:-no}"
  previous_user="$(inspect '{{.Config.User}}' "$previous")"
  case "${previous_user%%:*}" in
    ''|root|0) ;;
    *) user_args=(--user "$previous_user") ;;
  esac
  bindings="$(inspect '{{range $port, $bindings := .HostConfig.PortBindings}}{{range $bindings}}{{printf "%s|%s|%s\n" .HostIp .HostPort $port}}{{end}}{{end}}' "$previous")"
  while IFS='|' read -r bind_ip host_port container_port; do
    [ -n "$container_port" ] || continue
    case "$bind_ip" in *:*) bind_ip="[$bind_ip]" ;; esac
    port_args+=(--publish "${bind_ip:+$bind_ip:}$host_port:$container_port")
  done <<< "$bindings"
  # Docker can preserve an application's environment without printing its
  # credentials. NUL delimiters preserve multiline values.
  original_extra_hosts="$(extra_hosts "$previous")"
  while IFS= read -r mapping; do
    if [ -n "$mapping" ]; then extra_host_args+=(--add-host "$mapping"); fi
  done <<< "$original_extra_hosts"
  unset BAMBUBOARD_DATA_DIR
  found_env_end=false
  while IFS= read -r -d '' setting; do
    case "$setting" in
      end-of-container-env) found_env_end=true ;;
      BAMBUBOARD_CONTAINER=*|BAMBUBOARD_CHROMIUM_BIN=/usr/bin/chromium) ;;
      BAMBUBOARD_*=*|PORT=*|FFMPEG_BIN=*)
        export "$setting"
        env_args+=(--env "${setting%%=*}")
        ;;
    esac
  done < <(inspect '{{range .Config.Env}}{{printf "%s%c" . 0}}{{end}}{{printf "end-of-container-env%c" 0}}' "$previous")
  [ "$found_env_end" = true ] || fail 'Could not read the existing container environment.'
  target="${BAMBUBOARD_DATA_DIR:-$default_target}"
  original_mount="$(mount_identity "$previous")"
  case "$original_mount" in
    bind\|*|volume\|*) mount_args=(--volumes-from "$previous") ;;
    *) fail "Container $name has no writable bind mount or volume at its data path ($target). Back up its data before changing the installation." ;;
  esac
  original_networks="$(network_snapshot "$previous")"
  # The legacy inspect field holds the configured primary MAC only. Current
  # Docker exposes it through API 1.44, even for a container created by a
  # newer client. Endpoint MACs also include dynamically allocated addresses.
  mac_format='{{with (index .Config "MacAddress")}}{{.}}{{end}}'
  legacy_mac="$(inspect "$mac_format" "$previous")"
  if [ -z "$legacy_mac" ]; then
    legacy_mac="$(DOCKER_API_VERSION=1.44 inspect "$mac_format" "$previous" 2>/dev/null || true)"
  fi
  if [[ "$legacy_mac" =~ ^([[:xdigit:]][[:xdigit:]]:){5}[[:xdigit:]][[:xdigit:]]$ ]]; then
    primary_network_args+=(--mac-address "$legacy_mac")
  else
    legacy_mac=
  fi
  found_network_end=false
  while IFS= read -r -d '' record && IFS= read -r -d '' setting; do
    case "$record" in
      primary) primary_network_args+=("$setting") ;;
      secondary|connect) secondary_network_plan+=("$record" "$setting") ;;
      end) found_network_end=true ;;
    esac
  done < <(printf '%s\n' "$original_networks" | network_plan stage)
  [ "$found_network_end" = true ] || fail 'Could not plan the existing Docker networks. The original container is unchanged.'
else
  mkdir -p "$fresh_data"
  mount_args=(-v "$fresh_data:$target")
  if [ "$network" = bridge ]; then port_args=(--publish 8080:8080); fi
  while IFS= read -r setting; do
    case "$setting" in
      BAMBUBOARD_DATA_DIR|BAMBUBOARD_CONTAINER|BAMBUBOARD_HTTP_PORT) ;;
      BAMBUBOARD_*) env_args+=(--env "$setting") ;;
    esac
  done < <(compgen -e)
fi

replacement="$(docker create --name "$name-upgrade" --network "${network:-default}" --restart "$restart" \
  "${primary_network_args[@]}" "${extra_host_args[@]}" "${port_args[@]}" "${env_args[@]}" "${user_args[@]}" "${mount_args[@]}" "$image_id")"

if [ -n "$previous" ]; then
  replacement_mount="$(mount_identity "$replacement")"
  [ "$original_mount" = "$replacement_mount" ] || fail 'Replacement did not inherit the existing data mount.'
  replacement_extra_hosts="$(extra_hosts "$replacement")"
  [ "$original_extra_hosts" = "$replacement_extra_hosts" ] || fail 'Replacement did not inherit the existing Docker hostname mappings.'
  connect_args=()
  for ((index = 0; index < ${#secondary_network_plan[@]}; index += 2)); do
    setting="${secondary_network_plan[index+1]}"
    if [ "${secondary_network_plan[index]}" = connect ]; then
      docker network connect "${connect_args[@]}" "$setting" "$replacement" ||
        fail 'Could not restore a secondary Docker network. The original container is unchanged.'
      connect_args=()
    else
      connect_args+=("$setting")
    fi
  done
  if [ "$was_running" = true ]; then
    stopped_previous=true
    docker stop "$previous" >/dev/null
  fi
fi

if [ "$image_user" = node ]; then
  data_check='try {
    require("./src/lib/containerData").checkContainerData(process.argv[1]);
  } catch (error) {
    console.error("BambuBoard data check: " + error.message);
    process.exitCode = 1;
  }'
  probe_mount=(--volumes-from "$replacement")
  if ! docker run --rm --network none "${probe_mount[@]}" "${user_args[@]}" "$image_id" node -e "$data_check" "$target"; then
    if [ "$target" != "$default_target" ]; then
      fail 'Existing custom data path is not writable by the replacement. Back up its data and adjust its permissions before updating.'
    fi
    if [ "${#user_args[@]}" -ne 0 ]; then
      fail 'Existing custom user cannot write its data mount. Check permissions without changing ownership.'
    fi
    docker run --rm --network none --user 0:0 "${probe_mount[@]}" "$image_id" node scripts/docker-migrate-data.js
    docker run --rm --network none "${probe_mount[@]}" "$image_id" node -e "$data_check" "$target"
  fi
fi

if [ -n "$previous" ]; then
  docker rename "$previous" "$name-before-upgrade" >/dev/null
  renamed_previous=true
fi
docker start "$replacement" >/dev/null

SECONDS=0
while [ "$SECONDS" -lt 120 ]; do
  state="$(inspect '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$replacement")"
  case "$state" in
    'running healthy')
      if [ -n "$previous" ]; then
        replacement_networks="$(network_snapshot "$replacement")"
        printf '%s\n%s\n' "$original_networks" "$replacement_networks" | network_plan verify ||
          fail 'Network verification failed. Rolling back.'
      fi
      docker rename "$replacement" "$name" >/dev/null
      healthy=true
      break
      ;;
    'exited '*|'dead '*|'running unhealthy') break ;;
  esac
  sleep 2
done
[ "$healthy" = true ] || fail 'Replacement did not report healthy. Rolling back.'

if [ -n "$previous" ]; then
  docker rm "$previous" >/dev/null || echo "Previous container $previous is stopped and can be removed manually." >&2
fi
echo "BambuBoard is running and healthy. Its data is mounted at $target."
