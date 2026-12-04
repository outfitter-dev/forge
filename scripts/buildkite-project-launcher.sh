#!/bin/sh
# Fixed FOR-73 project launcher. Install root-owned, mode 0555, and name it as
# `launcher` in the protected project dispatch config. The capture operation
# runs it as root with an empty environment and the admitted checkout as its
# working directory, passing exactly: runner repository head base toolBin.
#
# It enters private mount and PID namespaces, makes the staged toolchain visible
# only inside them as a read-only overlay on /usr, then drops to forge-exec with
# no groups, no capabilities, no-new-privileges and an empty environment before
# replacing itself with the runner. Ending the launcher kills every descendant.
set -eu

toolchain=/opt/forge/for-73-trial/toolchain/usr

[ "$(/usr/bin/id -u)" = 0 ] || exit 64
[ "$#" -eq 5 ] || exit 64
case "$1" in /opt/forge/for-73-trial/*) ;; *) exit 64 ;; esac
[ -d "$toolchain" ] || exit 64

exec /usr/bin/unshare --mount --pid --fork --kill-child --mount-proc \
  --propagation private /bin/sh -ec '
    /usr/bin/mount -t overlay forge-toolchain -o "lowerdir=$1:/usr" /usr
    shift
    exec /usr/bin/setpriv --reuid=forge-exec --regid=forge-exec --clear-groups \
      --no-new-privs --inh-caps=-all --bounding-set=-all \
      /usr/bin/env -i "$@"
  ' forge-project-launch "$toolchain" "$@"
