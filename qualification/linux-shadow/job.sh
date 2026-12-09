#!/usr/bin/env bash
set -euo pipefail
umask 077

check_id="${1:?missing check ID}"
trusted_root="${2:?missing protected source}"
trusted_revision="${3:?missing protected revision}"
[[ "$check_id" == typecheck || "$check_id" == test ]]
[[ "$trusted_revision" =~ ^[a-f0-9]{40}$ ]]
[[ "${BUILDKITE_COMMIT:?missing source}" =~ ^[a-f0-9]{40}$ ]]
[[ "${FORGE_SHADOW_BASE:?missing base}" =~ ^[a-f0-9]{40}$ ]]
[[ "${BUILDKITE_JOB_ID:?missing job}" =~ ^[a-f0-9-]{36}$ ]]
[[ "$(id -u)" == 0 && "$(uname -m)" == x86_64 && "$(uname -s)" == Linux ]]

# The agent skips checkout entirely. Only this reviewed bootstrap prepares source.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export BUN_INSTALL=/opt/bun
curl -fsSL https://bun.sh/install | bash -s "bun-v$(cat "$trusted_root/.bun-version")"
ln -sfT bun /opt/bun/bin/bunx
chmod -R a+rX,go-w /opt/bun
project_identity="${BUILDKITE_JOB_ID//-/}"
project_user="forge-${project_identity:0:24}"
project_home="$(mktemp -d /tmp/forge-shadow-home.XXXXXX)"
! id "$project_user" >/dev/null 2>&1
useradd --no-create-home --home-dir "$project_home" --shell /bin/bash "$project_user"
project_uid="$(id -u "$project_user")"
project_gid="$(id -g "$project_user")"
chown "$project_uid:$project_gid" "$project_home"
execution_root="$(mktemp -d /tmp/forge-shadow-execution.XXXXXX)"
project_root="$(mktemp -d /tmp/forge-shadow-project.XXXXXX)"
chmod -R a+rX,go-w "$trusted_root"
chmod 0755 "$execution_root"
chown "$project_uid:$project_gid" "$project_root"
# Ropes deliberately disables Git config. Its PATH lookup must still trust only
# this immutable checkout; the wrapper remains protected with the toolchain.
cat > /opt/bun/bin/git <<EOF
#!/bin/sh
exec /usr/bin/git -c safe.directory=$project_root "\$@"
EOF
chmod 0555 /opt/bun/bin/git

launcher="$execution_root/project-launcher"
cat > "$launcher" <<EOF
#!/bin/sh
umask 022
exec /usr/bin/setpriv --reuid=$project_uid --regid=$project_gid --clear-groups --no-new-privs /usr/bin/env -i PATH=/opt/bun/bin:/usr/bin:/bin GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "\$@"
EOF
chmod 0555 "$launcher"
[[ "$("$launcher" /opt/bun/bin/bun --version)" == "$(cat "$trusted_root/.bun-version")" ]]

"$launcher" /usr/bin/git -c core.hooksPath=/dev/null clone --no-checkout https://github.com/outfitter-dev/forge.git "$project_root"
"$launcher" /usr/bin/git -C "$project_root" -c core.hooksPath=/dev/null checkout --detach "$BUILDKITE_COMMIT"

# Install only the trusted lockfile's dependency set; no project lifecycle scripts.
dependency_root="$execution_root/dependencies"
mkdir -m 0755 "$dependency_root"
cp "$trusted_root/package.json" "$trusted_root/bun.lock" "$dependency_root/"
chmod 0444 "$dependency_root/package.json" "$dependency_root/bun.lock"
chown "$project_uid:$project_gid" "$dependency_root"
cd "$dependency_root"
"$launcher" /usr/bin/env HOME="$project_home" /opt/bun/bin/bun install --frozen-lockfile --ignore-scripts
cd "$trusted_root"
[[ ! -e "$project_root/node_modules" && ! -L "$project_root/node_modules" ]]
mv -T "$dependency_root/node_modules" "$project_root/node_modules"
ln -sT "$project_root/node_modules" "$dependency_root/node_modules"
ln -sT "$project_root/node_modules" "$trusted_root/node_modules"
/opt/bun/bin/bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig qualification/linux-shadow/execute.ts --outfile "$execution_root/supervisor"

# Project commands can read source and dependencies, and write temporary fixtures.
chown -R root:root "$trusted_root" "$project_root" "$execution_root"
chmod -R a+rX,go-w "$trusted_root" "$project_root" "$execution_root"
chmod 0755 "$project_root"
output_root="$execution_root/evidence"
mkdir -m 0700 "$output_root"

# Fail before executing product code if its account can inspect the parent or
# mutate any source, dependency, or evidence path relied on by the supervisor.
"$launcher" /bin/sh -c '
  test "$(id -u)" != 0 &&
  test -z "$BUILDKITE_AGENT_ACCESS_TOKEN$BUILDKITE_AGENT_TOKEN$BUILDKITE_JOB_ID$HOME" &&
  test ! -r "/proc/$1/environ" &&
  test ! -w "$2" && test ! -w "$2/.git" &&
  test ! -w "$3" && test ! -r "$4" &&
  test ! -x "$5" &&
  /usr/bin/awk '\''$1 == "NoNewPrivs:" { exit $2 != 1 }'\'' /proc/self/status
' -- "$$" "$project_root" "$dependency_root/node_modules" "$output_root" "${BUILDKITE_SOCKETS_PATH:-/root/.buildkite-agent/sockets}"

set +e
"$execution_root/supervisor" "$check_id" "$trusted_root" "$project_root" "$dependency_root" "$launcher" "$output_root" "$trusted_revision"
result=$?
set -e

# The project never receives the agent environment or writes the uploaded files.
cd "$output_root"
buildkite-agent artifact upload "$check_id/*.json"
exit "$result"
