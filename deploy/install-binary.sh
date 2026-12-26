#!/usr/bin/env bash
# Installs the compiled claude-rc-launcher binary onto the system PATH, optionally sets up the
# systemd service, and restarts the service if it is running.
#
#   sudo deploy/install-binary.sh [--service [--node | --hub-only] [--user <name> | --create-user <name>] [--no-sshd] [--interactive] [--trusted-network [--public-url <url>]]
#       [--authentik-url <url> --public-url <url> [--admin-user <name>]]
#       [--sudo [--sudo-user <name>]... [--sudo-approver <name>]...
#           [--sudo-issuer <url> --sudo-client-id <id> (--sudo-key-fingerprint <hex> | --sudo-key-file <path>)]
#           [--sudo-device-key <file> --sudo-device-fingerprint <hex> [--sudo-device-name <text>]]...
#           [--sudo-fix-sudoers]]]
#       [path/to/binary]
#
# The binary defaults to ./dist/claude-rc-launcher (from `./install.sh --build`); pass the path of
# a downloaded release binary instead if you used that.
#
#   --service   also install the systemd unit and /etc/claude-rc-launcher/config.toml (see below)
#   --node      with --service: set this host up as a NODE (managed by a hub) instead of a hub
#   --user <name>  with --service --node: a SINGLE-USER node that runs as the account <name>, not as root. The
#               binary goes to ~/.local/bin, the unit to ~/.config/systemd/user (a unit of the account's own systemd
#               manager), the config to ~/.config/claude-rc-launcher (scope = "user") and the node state to
#               ~/.local/state/claude-rc-launcher, all owned by <name>. It runs loginctl enable-linger <name>, so the
#               node starts at boot, and with --sudo it adds the sudoers line of the account (elevate install
#               --service-user). After this, the node needs no root. Sessions run as <name> only.
#               See docs/install.md#single-user-node
#   --hub-only  with --service: a hub WITHOUT sessions, in an account of its own. The files go to the home of the
#               account as with --user, and the config has local_node = "none". Without --user or --create-user, the
#               account is claude-rc-hub, and the script makes it if it does not exist. The sessions of this machine
#               run in a node with another account. See docs/install.md#hub-in-its-own-account
#   --create-user <name>  with --node or --hub-only: like --user, but the script makes the account first, and stops if
#               it exists. The new account has a home with mode 700, no password and no other group. The account of a
#               hub is a system account in /var/lib without a login shell, with a user number that no running process
#               has: a container without user namespaces can have processes with the user number of a host account
#   --no-sshd   with --service: do not install the sshd drop-in (see below)
#   --interactive  with --service: ask for the authentik and sudo values (needs a terminal)
#   --trusted-network  with --service, hub only: a quick start WITHOUT an identity provider. The new config has
#               user_auth.mode = "trusted-network": no login, and every request straight from this machine or the
#               Tailscale network acts as admin. public_url is --public-url, else http://<tailscale ip>:8080 when
#               tailscale is installed, else http://localhost:8080. No secret is needed, so the service starts
#               at once. See docs/authentication.md#trusted-network
#
# Authentik (hub only, with --service):
#   --authentik-url <url>   run "claude-rc-launcher authentik-setup --apply" against this authentik.
#                           The API token must be in the environment: AUTHENTIK_TOKEN (it is never an argument)
#   --public-url <url>      the address of this hub (needed with --authentik-url)
#   --admin-user <name>     the authentik user who becomes admin
#
# Sudo approval (with --service):
#   --sudo                  hub: also set up the sudo application in authentik (needs --authentik-url).
#                           node: set up the sudo files with "claude-rc-launcher elevate install"
#   --sudo-user <name>      a user whose sessions may use sudo on this host (repeatable). On a hub, without
#                           it the script prints the elevate command to run later
#   --sudo-approver <name>  an authentik user who can approve (repeatable; a hub defaults to --admin-user)
#   --sudo-issuer <url>, --sudo-client-id <id>, --sudo-key-fingerprint <hex> or --sudo-key-file <path>
#                           node only: the values that the authentik setup on the hub printed
#   --sudo-device-key <file>, --sudo-device-fingerprint <hex>, --sudo-device-name <text>
#                           pin the public key (a JWK file) of a phone or another device as a signer, next to
#                           authentik or instead of it (a node with no authentik value has devices only). Repeat
#                           the group for each device: the nth fingerprint and name belong to the nth key.
#                           Each key needs its full fingerprint. A name is given for every key or for none.
#   --sudo-fix-sudoers      if /etc/sudoers does not read /etc/sudoers.d, add the include line (a backup is kept).
#                           Without it, the elevate install stops on such a host. --interactive asks instead
#
# The binary is COPIED to $PREFIX/bin (never symlinked into a build tree: the service runs as
# root, so it must not execute a file somebody else can modify) and replaced atomically, so
# upgrading a running service is safe.
#
# With --service:
#   * the unit is installed to /etc/systemd/system/claude-rc-launcher.service; an existing, different
#     unit is left alone (you may have edited it) and a warning is printed
#   * /etc/claude-rc-launcher/config.toml is created from deploy/config.example.toml (mode 644, no
#     secrets) and session.secret is generated next to it (mode 600). Existing files are NEVER modified.
#     With --node the node example config is used and no session.secret is created.
#   * systemd is reloaded, but the service is only enabled and started once config.toml has no
#     placeholders left and oidc-client.secret exists and is non-empty (node: at least one
#     [[node_auth.hub_key]] or [[node_auth.secret]] row is present). Otherwise it prints what to fill in; run the same command
#     again afterwards.
#   * on Linux, the sshd drop-in /etc/ssh/sshd_config.d/49-claude-rc.conf is installed with
#     "claude-rc-launcher sshd-dropin install", for a hub and for a node: it makes sshd read the
#     dedicated key file ~/.ssh/authorized_keys.claude-rc of managed targets. If it fails, a warning
#     prints the command to run later and the install goes on. --no-sshd skips it.
#
# Environment (mainly for testing): PREFIX (default /usr/local), SYSTEMD_DIR (default
# /etc/systemd/system), CONFIG_DIR (default /etc/claude-rc-launcher), SKIP_SYSTEMCTL=1 (it also
# skips the sshd drop-in and prints the command instead), SSHD_DROPIN_TIMEOUT (seconds, default 20:
# the time limit of the sshd drop-in call; tests set it low), AUTHENTIK_SETUP_TIMEOUT (seconds, default 180)
# and ELEVATE_TIMEOUT (seconds, default 60): the time limits of the authentik setup and the elevate install.
# PROC_DIR (default /proc): where the user numbers of the running processes are read, also those of containers.
# USER_PASSWD_LINE: the passwd line of --user (tests; default: getent passwd <name>). With --user, PREFIX,
# SYSTEMD_DIR and CONFIG_DIR come from the account's home.
set -euo pipefail

NAME=claude-rc-launcher
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PREFIX=${PREFIX:-/usr/local}
SYSTEMD_DIR=${SYSTEMD_DIR:-/etc/systemd/system}
CONFIG_DIR=${CONFIG_DIR:-/etc/claude-rc-launcher}
DEST_DIR="$PREFIX/bin"
DEST="$DEST_DIR/$NAME"

SERVICE=0
NODE=0
TRUSTED=0
NO_SSHD=0
SRC=""
INTERACTIVE=0
SUDO=0
AK_URL=""
PUBLIC_URL=""
ADMIN_USER=""
SUDO_ISSUER=""
SUDO_CLIENT_ID=""
SUDO_FP=""
SUDO_KEY_FILE=""
SUDO_FIX=0
SUDO_USERS=()
SUDO_APPROVERS=()
# The device signers. The nth fingerprint and name belong to the nth key.
SUDO_DEV_KEYS=()
SUDO_DEV_FPS=()
SUDO_DEV_NAMES=()
# The account of a single-user node or of a hub without sessions. Empty: the service runs as root.
RUN_USER=""
# Set when the script makes the account itself.
CREATE_USER=""
HUB_ONLY=0
# The flags that need --service. The first one given is named in the error.
NEEDS_SERVICE=""
while [ "$#" -gt 0 ]; do
  arg=$1
  case "$arg" in
    -h|--help) sed -n '2,/^set -euo/{/^#/p;}' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --service) SERVICE=1 ;;
    --node) NODE=1 ;;
    --no-sshd) NO_SSHD=1 ;;
    --hub-only) HUB_ONLY=1; NEEDS_SERVICE=${NEEDS_SERVICE:-$arg} ;;
    --trusted-network) TRUSTED=1; NEEDS_SERVICE=${NEEDS_SERVICE:-$arg} ;;
    --interactive) INTERACTIVE=1; NEEDS_SERVICE=${NEEDS_SERVICE:-$arg} ;;
    --sudo) SUDO=1; NEEDS_SERVICE=${NEEDS_SERVICE:-$arg} ;;
    --sudo-fix-sudoers) SUDO_FIX=1; NEEDS_SERVICE=${NEEDS_SERVICE:-$arg} ;;
    --user|--create-user|--authentik-url|--public-url|--admin-user|--sudo-issuer|--sudo-client-id|--sudo-key-fingerprint|--sudo-key-file|--sudo-user|--sudo-approver|--sudo-device-key|--sudo-device-fingerprint|--sudo-device-name)
      { [ "$#" -ge 2 ] && [ "${2#--}" = "$2" ]; } || { echo "error: $arg needs a value" >&2; exit 2; }
      NEEDS_SERVICE=${NEEDS_SERVICE:-$arg}
      case "$arg" in
        --user) RUN_USER=$2 ;;
        --create-user) CREATE_USER=$2 ;;
        --authentik-url) AK_URL=$2 ;;
        --public-url) PUBLIC_URL=$2 ;;
        --admin-user) ADMIN_USER=$2 ;;
        --sudo-issuer) SUDO_ISSUER=$2 ;;
        --sudo-client-id) SUDO_CLIENT_ID=$2 ;;
        --sudo-key-fingerprint) SUDO_FP=$2 ;;
        --sudo-key-file) SUDO_KEY_FILE=$2 ;;
        --sudo-user) SUDO_USERS+=("$2") ;;
        --sudo-approver) SUDO_APPROVERS+=("$2") ;;
        --sudo-device-key) SUDO_DEV_KEYS+=("$2") ;;
        --sudo-device-fingerprint) SUDO_DEV_FPS+=("$2") ;;
        --sudo-device-name) SUDO_DEV_NAMES+=("$2") ;;
      esac
      shift ;;
    -*) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
    *) [ -z "$SRC" ] || { echo "error: more than one binary path given" >&2; exit 2; }; SRC=$arg ;;
  esac
  shift
done
SRC=${SRC:-"$HERE/../dist/claude-rc-launcher"}
[ "$NODE" -eq 0 ] || [ "$SERVICE" -eq 1 ] || { echo "error: --node requires --service" >&2; exit 2; }
[ "$NO_SSHD" -eq 0 ] || [ "$SERVICE" -eq 1 ] || { echo "error: --no-sshd requires --service" >&2; exit 2; }
[ -z "$NEEDS_SERVICE" ] || [ "$SERVICE" -eq 1 ] || { echo "error: $NEEDS_SERVICE requires --service" >&2; exit 2; }
[ "$HUB_ONLY" -eq 0 ] || [ "$NODE" -eq 0 ] || { echo "error: --hub-only and --node cannot be used together: install the hub and the node one after the other, each in its own account" >&2; exit 2; }
[ -z "$RUN_USER" ] || [ -z "$CREATE_USER" ] || { echo "error: use --user (an existing account) or --create-user (a new one), not both" >&2; exit 2; }
ACCOUNT_FLAG=--user
[ -z "$CREATE_USER" ] || { ACCOUNT_FLAG=--create-user; RUN_USER=$CREATE_USER; }
[ -z "$RUN_USER" ] || [ "$NODE" -eq 1 ] || [ "$HUB_ONLY" -eq 1 ] || { echo "error: $ACCOUNT_FLAG works with --node or --hub-only: a hub must not run as the account of its sessions" >&2; exit 2; }
[ -z "$RUN_USER" ] && [ "$HUB_ONLY" -eq 0 ] || [ "$INTERACTIVE" -eq 0 ] || { echo "error: $ACCOUNT_FLAG and --hub-only cannot be used with --interactive: give the flags" >&2; exit 2; }
if [ "$HUB_ONLY" -eq 1 ] && [ -z "$RUN_USER" ]; then
  # Without an account flag, the hub gets its usual account. An earlier run may have made it.
  RUN_USER=claude-rc-hub
  getent passwd "$RUN_USER" >/dev/null || CREATE_USER=$RUN_USER
fi

# The account (--user, --create-user, --hub-only), its home and the paths in it. Every file of the service belongs to
# the account.
USER_UID=""; USER_GID=""; USER_HOME=""; USER_STATE=""
use_account() {
  local line
  line=${USER_PASSWD_LINE:-$(getent passwd "$RUN_USER" || true)}
  [ -n "$line" ] || { echo "error: there is no account $RUN_USER. To make it, use --create-user $RUN_USER" >&2; exit 1; }
  USER_UID=$(cut -d: -f3 <<< "$line")
  USER_GID=$(cut -d: -f4 <<< "$line")
  USER_HOME=$(cut -d: -f6 <<< "$line")
  [ "$USER_UID" != "0" ] || { echo "error: --user must not be root: leave --user out for a root node" >&2; exit 2; }
  [[ "$USER_HOME" == /* ]] && [ -d "$USER_HOME" ] || { echo "error: the home of $RUN_USER ($USER_HOME) is not a folder" >&2; exit 1; }
  PREFIX="$USER_HOME/.local"
  DEST_DIR="$PREFIX/bin"
  DEST="$DEST_DIR/$NAME"
  SYSTEMD_DIR="$USER_HOME/.config/systemd/user"
  CONFIG_DIR="$USER_HOME/.config/$NAME"
  USER_STATE="$USER_HOME/.local/state/$NAME"
  refuse_other_role
}
# One account has one service. A hub in the account of a node would share it with the sessions of the node, and they
# could read the hub key.
refuse_other_role() {
  local conf="$CONFIG_DIR/config.toml" is_node=0
  [ -e "$conf" ] || return 0
  if grep -qE '^[[:space:]]*mode[[:space:]]*=[[:space:]]*"node"' "$conf"; then is_node=1; fi
  [ "$is_node" -ne "$NODE" ] || return 0
  echo "error: $conf belongs to a $([ "$is_node" -eq 1 ] && echo node || echo hub). A hub and a node need two accounts: a session of the node could read the keys of the hub" >&2
  exit 1
}
# The user and group numbers of all running processes, one on each line. The processes of a container are in it too.
process_ids() { cat "${PROC_DIR:-/proc}"/[0-9]*/status 2>/dev/null | awk '/^[UG]id:/ { for (field = 2; field <= 5; field++) print $field }' | sort -u; }
# A free number for the account of the hub. A container without user namespaces shares the numbers of the machine: its
# process with the same number could read the files of the hub. Images take their numbers from 999 down, as useradd does,
# so the search starts lower. That also helps with a container that does not run now.
free_system_id() {
  local number used
  used=$(process_ids || true)
  for ((number = 899; number >= 500; number--)); do
    if grep -qx "$number" <<< "$used"; then continue; fi
    if getent passwd "$number" >/dev/null || getent group "$number" >/dev/null; then continue; fi
    echo "$number"
    return 0
  done
  return 1
}
# Makes the account of --create-user: a group and a home of its own (mode 700), no password and no other group. The
# hub gets a system account without a login shell. A node gets a login shell, because its sessions run commands.
create_account() {
  local args=(--create-home --user-group --groups "") number
  command -v useradd >/dev/null 2>&1 || { echo "error: useradd was not found. Make the account $RUN_USER yourself, then use --user $RUN_USER" >&2; exit 1; }
  if [ "$HUB_ONLY" -eq 1 ]; then
    args+=(--system --home-dir "/var/lib/$RUN_USER" --shell "$(command -v nologin || echo /usr/sbin/nologin)")
    number=$(free_system_id) || { echo "error: no user number from 500 to 899 is free. Make the account $RUN_USER yourself, then use --user $RUN_USER" >&2; exit 1; }
    args+=(--uid "$number")
  else
    args+=(--shell /bin/bash)
  fi
  useradd "${args[@]}" "$RUN_USER" || { echo "error: the account $RUN_USER was not made" >&2; exit 1; }
}
# Names each way to root that an existing account has. The script does not change them.
warn_root_paths() {
  local group what="the hub"
  [ "$HUB_ONLY" -eq 1 ] || what="a session"
  for group in $(id -nG "$RUN_USER" 2>/dev/null || true); do
    case "$group" in
      root|sudo|wheel|admin|docker|lxd|incus-admin) echo "warning: $RUN_USER is in the group $group: through it, $what can become root" >&2 ;;
    esac
  done
  if grep -q NOPASSWD <<< "$(sudo -n -l -U "$RUN_USER" 2>/dev/null || true)"; then
    echo "warning: $RUN_USER has sudo rules without a password (NOPASSWD): through them, $what may become root. See: sudo -l -U $RUN_USER" >&2
  fi
}
# An account of the hub that exists may share its user number with a container. The processes of a container are in
# another PID namespace than this script.
warn_shared_number() {
  local proc=${PROC_DIR:-/proc} own status folder
  own=$(readlink "$proc/self/ns/pid" 2>/dev/null || true)
  [ "$HUB_ONLY" -eq 1 ] && [ -n "$own" ] || return 0
  for status in "$proc"/[0-9]*/status; do
    folder=${status%/status}
    grep -qE "^Uid:[[:space:]]+${USER_UID}[[:space:]]" "$status" 2>/dev/null || continue
    [ "$(readlink "$folder/ns/pid" 2>/dev/null || echo "$own")" != "$own" ] || continue
    echo "warning: a process in a container has the user number of $RUN_USER ($USER_UID), so it could read the keys of the hub if it gets out of the container. Use an account with another number: --create-user <name>" >&2
    return 0
  done
}
if [ -n "$RUN_USER" ]; then
  [[ "$RUN_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "error: $ACCOUNT_FLAG $RUN_USER is not a valid account name" >&2; exit 2; }
  # A typing error must not take over the account of somebody else.
  if [ -z "$CREATE_USER" ]; then use_account
  elif getent passwd "$RUN_USER" >/dev/null; then
    echo "error: the account $RUN_USER exists already. To use it, give --user $RUN_USER" >&2
    exit 1
  fi
fi
# Makes each missing folder of a path below the account's home, owned by the account (mode 700). Existing folders stay
# as they are.
make_owned_dir() {
  local target=$1 part current=$USER_HOME
  local rest=${target#"$USER_HOME"/}
  local parts=()
  IFS=/ read -r -a parts <<< "$rest"
  for part in "${parts[@]}"; do
    current="$current/$part"
    [ -d "$current" ] || install -d -m 700 -o "$USER_UID" -g "$USER_GID" "$current"
  done
}
# Gives a file to the account of --user. Without --user, nothing. It never follows a link: the account owns the folder.
give_to_user() { [ -z "$RUN_USER" ] || chown -h "$USER_UID:$USER_GID" "$@"; }
# systemctl for the service: the account's own manager with --user, else the system manager.
service_systemctl() {
  if [ -n "$RUN_USER" ]; then systemctl --user --machine="$RUN_USER@" "$@"; else systemctl "$@"; fi
}

# The API token of authentik. The script keeps it in a variable and hands it to the authentik-setup call only.
# It never goes into an argument list. Tracing (set -x) is off while the token is handled.
TRACE_WAS_ON=0
trace_off() { case $- in *x*) TRACE_WAS_ON=1 ;; *) TRACE_WAS_ON=0 ;; esac; set +x; }
trace_restore() { [ "$TRACE_WAS_ON" -eq 0 ] || set -x; }
AK_TOKEN=""
trace_off
AK_TOKEN=${AUTHENTIK_TOKEN:-}
HAVE_TOKEN=0
[ -z "$AK_TOKEN" ] || HAVE_TOKEN=1
unset AUTHENTIK_TOKEN
trace_restore

# --interactive: ask for the values that the flags did not give.
confirm() {
  local reply=""
  read -r -p "$1 [y/N] " reply || true
  case "$reply" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}
ask() { # ask <variable> <question>
  local reply=""
  read -r -p "$2 " reply || true
  printf -v "$1" '%s' "$reply"
}
ask_list() { # ask_list <array variable> <question>: names separated by spaces
  local reply=""
  read -r -p "$2 " reply || true
  # An empty answer gives an empty array. The words are split on purpose.
  # shellcheck disable=SC2229,SC2086
  read -r -a "$1" <<< "$reply" || true
}
read_token() {
  trace_off
  local reply=""
  read -rs -p "API token of authentik (hidden): " reply || true
  echo >&2
  AK_TOKEN=$reply
  HAVE_TOKEN=0
  [ -z "$AK_TOKEN" ] || HAVE_TOKEN=1
  trace_restore
}
# True when /etc/sudoers reads /etc/sudoers.d. An unreadable file counts as not read, so --interactive asks.
sudoers_reads_dir() {
  local file=${SUDOERS_FILE:-/etc/sudoers}
  [ -r "$file" ] && grep -Eq '^[[:space:]]*[#@]includedir[[:space:]]+/etc/sudoers\.d/?[[:space:]]*$' "$file"
}
# True when a node was given any value of the authentik signer. A node with a device key and none of them has devices only.
node_authentik_given() {
  [ -n "$SUDO_ISSUER$SUDO_CLIENT_ID$SUDO_FP$SUDO_KEY_FILE" ] || [ "${#SUDO_APPROVERS[@]}" -gt 0 ]
}
ask_fix_sudoers() {
  [ "$SUDO_FIX" -eq 0 ] || return 0
  sudoers_reads_dir && return 0
  if confirm "/etc/sudoers does not read /etc/sudoers.d. Add the include line to it (a backup is kept)?"; then SUDO_FIX=1; fi
}
if [ "$INTERACTIVE" -eq 1 ]; then
  [ -t 0 ] || { echo "error: --interactive needs a terminal" >&2; exit 1; }
  if [ "$NODE" -eq 0 ]; then
    if [ "$TRUSTED" -eq 0 ] && [ -z "$AK_URL" ] && confirm "Set up authentik now?"; then ask AK_URL "Address of authentik (for example https://auth.example.com):"; fi
    if [ -n "$AK_URL" ]; then
      [ -n "$PUBLIC_URL" ] || ask PUBLIC_URL "Address of this hub (for example https://rc.example.com):"
      [ -n "$ADMIN_USER" ] || ask ADMIN_USER "authentik user who becomes admin (empty for none):"
      [ "$HAVE_TOKEN" -eq 1 ] || read_token
      if [ "$SUDO" -eq 0 ] && confirm "Set up sudo approval for sessions?"; then SUDO=1; fi
      if [ "$SUDO" -eq 1 ]; then
        [ "${#SUDO_USERS[@]}" -gt 0 ] || ask_list SUDO_USERS "Session users on this host that may use sudo (names separated by spaces, empty for none):"
        if [ "${#SUDO_USERS[@]}" -gt 0 ] && [ "${#SUDO_APPROVERS[@]}" -eq 0 ] && [ -z "$ADMIN_USER" ]; then
          ask_list SUDO_APPROVERS "authentik users who can approve (names separated by spaces):"
        fi
        [ "${#SUDO_USERS[@]}" -eq 0 ] || ask_fix_sudoers
      fi
    fi
  else
    if [ "$SUDO" -eq 0 ] && confirm "Set up sudo approval on this node?"; then SUDO=1; fi
    if [ "$SUDO" -eq 1 ]; then
      # A device key without any authentik value means devices only: the authentik questions are skipped.
      if [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ] || node_authentik_given; then
        [ -n "$SUDO_ISSUER" ] || ask SUDO_ISSUER "Issuer address of the sudo application:"
        [ -n "$SUDO_CLIENT_ID" ] || ask SUDO_CLIENT_ID "Client id of the sudo application:"
        if [ -z "$SUDO_FP" ] && [ -z "$SUDO_KEY_FILE" ]; then
          ask SUDO_FP "Key fingerprint that the authentik setup printed (empty to give a key file):"
          [ -n "$SUDO_FP" ] || ask SUDO_KEY_FILE "Path of the key file:"
        fi
      fi
      [ "${#SUDO_USERS[@]}" -gt 0 ] || ask_list SUDO_USERS "Session users on this node that may use sudo (names separated by spaces):"
      if [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ] || node_authentik_given; then
        [ "${#SUDO_APPROVERS[@]}" -gt 0 ] || ask_list SUDO_APPROVERS "authentik users who can approve (names separated by spaces):"
      fi
      ask_fix_sudoers
    fi
  fi
fi

# Check the authentik and sudo flags before anything is installed.
usage_error() { echo "error: $1" >&2; exit 2; }
if [ "$SUDO" -eq 0 ]; then
  [ "${#SUDO_USERS[@]}" -eq 0 ] || usage_error "--sudo-user needs --sudo"
  [ "${#SUDO_APPROVERS[@]}" -eq 0 ] || usage_error "--sudo-approver needs --sudo"
  [ -z "$SUDO_ISSUER" ] || usage_error "--sudo-issuer needs --sudo"
  [ -z "$SUDO_CLIENT_ID" ] || usage_error "--sudo-client-id needs --sudo"
  [ -z "$SUDO_FP" ] || usage_error "--sudo-key-fingerprint needs --sudo"
  [ -z "$SUDO_KEY_FILE" ] || usage_error "--sudo-key-file needs --sudo"
  [ "$SUDO_FIX" -eq 0 ] || usage_error "--sudo-fix-sudoers needs --sudo"
  [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ] || usage_error "--sudo-device-key needs --sudo"
  [ "${#SUDO_DEV_FPS[@]}" -eq 0 ] || usage_error "--sudo-device-fingerprint needs --sudo"
  [ "${#SUDO_DEV_NAMES[@]}" -eq 0 ] || usage_error "--sudo-device-name needs --sudo"
fi
# The nth fingerprint and name belong to the nth key. Each key needs its full fingerprint: elevate install runs
# without a question here.
if [ "${#SUDO_DEV_FPS[@]}" -gt 0 ] && [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ]; then
  usage_error "--sudo-device-fingerprint needs --sudo-device-key"
fi
if [ "${#SUDO_DEV_NAMES[@]}" -gt 0 ] && [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ]; then
  usage_error "--sudo-device-name needs --sudo-device-key"
fi
if [ "${#SUDO_DEV_KEYS[@]}" -gt 0 ]; then
  [ "${#SUDO_DEV_FPS[@]}" -eq "${#SUDO_DEV_KEYS[@]}" ] ||
    usage_error "--sudo-device-key needs --sudo-device-fingerprint for each key: the full fingerprint of the device"
  [ "${#SUDO_DEV_NAMES[@]}" -eq 0 ] || [ "${#SUDO_DEV_NAMES[@]}" -eq "${#SUDO_DEV_KEYS[@]}" ] ||
    usage_error "--sudo-device-name must be given once for each --sudo-device-key, or not at all"
fi
if [ "$NODE" -eq 1 ]; then
  [ -z "$AK_URL" ] || usage_error "--authentik-url works on a hub only"
  [ -z "$PUBLIC_URL" ] || usage_error "--public-url works on a hub only"
  [ -z "$ADMIN_USER" ] || usage_error "--admin-user works on a hub only"
  [ "$TRUSTED" -eq 0 ] || usage_error "--trusted-network works on a hub only"
  if [ "$SUDO" -eq 1 ]; then
    # With a device and none of the authentik values, the node has devices only. Otherwise authentik is a signer.
    if [ "${#SUDO_DEV_KEYS[@]}" -eq 0 ] || node_authentik_given; then
      [ -n "$SUDO_ISSUER" ] || usage_error "--sudo needs --sudo-issuer: the issuer address of the sudo application (or --sudo-device-key: a device signer)"
      [ -n "$SUDO_CLIENT_ID" ] || usage_error "--sudo needs --sudo-client-id: the client id of the sudo application"
    fi
    [ "${#SUDO_USERS[@]}" -gt 0 ] || usage_error "--sudo needs --sudo-user: a user whose sessions may use sudo"
    if [ -n "$SUDO_ISSUER" ]; then
      [ "${#SUDO_APPROVERS[@]}" -gt 0 ] || usage_error "--sudo needs --sudo-approver: an authentik user who can approve"
      [ -n "$SUDO_FP" ] || [ -n "$SUDO_KEY_FILE" ] || usage_error "--sudo needs --sudo-key-fingerprint or --sudo-key-file"
      [ -z "$SUDO_FP" ] || [ -z "$SUDO_KEY_FILE" ] || usage_error "use --sudo-key-fingerprint or --sudo-key-file, not both"
    fi
  fi
else
  if [ "$TRUSTED" -eq 1 ]; then
    [ -z "$AK_URL" ] || usage_error "--trusted-network has no login: it cannot be used with --authentik-url"
    [ -z "$ADMIN_USER" ] || usage_error "--admin-user needs --authentik-url"
    [ "$SUDO" -eq 0 ] || usage_error "--sudo needs --authentik-url, which --trusted-network does not use"
    url_re='^https?://[][A-Za-z0-9.:_-]+$'
    [ -z "$PUBLIC_URL" ] || [[ "$PUBLIC_URL" =~ $url_re ]] ||
      usage_error "--public-url must be http:// or https:// with a host and an optional port, and no path"
  elif [ -z "$AK_URL" ]; then
    [ -z "$PUBLIC_URL" ] || usage_error "--public-url needs --authentik-url or --trusted-network"
    [ -z "$ADMIN_USER" ] || usage_error "--admin-user needs --authentik-url"
    [ "$SUDO" -eq 0 ] || usage_error "--sudo on a hub needs --authentik-url (on a node, use --node --sudo)"
  else
    [ -n "$PUBLIC_URL" ] || usage_error "--authentik-url needs --public-url"
  fi
  [ "$HUB_ONLY" -eq 0 ] || [ "${#SUDO_USERS[@]}" -eq 0 ] ||
    usage_error "--sudo-user does not work with --hub-only: the hub runs no sessions. Set up sudo on the node of this machine"
  [ -z "$SUDO_ISSUER" ] || usage_error "--sudo-issuer works on a node only: a hub takes it from the authentik setup"
  [ -z "$SUDO_CLIENT_ID" ] || usage_error "--sudo-client-id works on a node only: a hub takes it from the authentik setup"
  [ -z "$SUDO_FP" ] || usage_error "--sudo-key-fingerprint works on a node only: a hub takes it from the authentik setup"
  [ -z "$SUDO_KEY_FILE" ] || usage_error "--sudo-key-file works on a node only: a hub takes it from the authentik setup"
  # The approver of a hub defaults to the admin user.
  if [ "${#SUDO_USERS[@]}" -gt 0 ] && [ "${#SUDO_APPROVERS[@]}" -eq 0 ]; then
    [ -n "$ADMIN_USER" ] || usage_error "--sudo-user needs --sudo-approver or --admin-user: someone must approve"
    SUDO_APPROVERS=("$ADMIN_USER")
  fi
  if [ -n "$AK_URL" ] && [ "$HAVE_TOKEN" -eq 0 ]; then
    echo "error: set AUTHENTIK_TOKEN in the environment (an API token of an authentik admin)" >&2
    exit 1
  fi
fi

[ -f "$SRC" ] || { echo "error: binary not found: $SRC (build it with ./install.sh --build, or pass a path)" >&2; exit 1; }

# On Linux, make sure we are installing a native executable and not, say, an HTML error page that
# a failed download saved to disk.
if [ "$(uname -s)" = "Linux" ] && [ "$(head -c4 "$SRC" | od -An -c | tr -d ' ')" != '177ELF' ]; then
  echo "error: $SRC is not a Linux executable (ELF)." >&2
  exit 1
fi

# Every flag and the binary are checked, so a refused command leaves no account behind.
if [ -n "$CREATE_USER" ]; then
  create_account
  use_account
  chmod 700 "$USER_HOME"
  echo "Created the account $RUN_USER (home $USER_HOME, no password)"
elif [ -n "$RUN_USER" ]; then
  warn_root_paths
  warn_shared_number
fi

[ -z "$RUN_USER" ] || make_owned_dir "$DEST_DIR"
if ! mkdir -p "$DEST_DIR" 2>/dev/null || [ ! -w "$DEST_DIR" ]; then
  echo "error: cannot write to $DEST_DIR; run with sudo." >&2
  exit 1
fi

# Write next to the destination, then rename over it: atomic, and safe while the old one runs.
TMP=$(mktemp "$DEST_DIR/.$NAME.XXXXXX")
trap 'rm -f "$TMP"' EXIT
install -m 755 "$SRC" "$TMP"
give_to_user "$TMP"
mv -f "$TMP" "$DEST"
trap - EXIT
echo "Installed $DEST"

HAVE_SYSTEMCTL=0
[ -z "${SKIP_SYSTEMCTL:-}" ] && command -v systemctl >/dev/null 2>&1 && HAVE_SYSTEMCTL=1

# --------------------------------------------------------------------------------------------
if [ "$SERVICE" -eq 0 ]; then
  if [ "$DEST" != "/usr/local/bin/$NAME" ]; then
    echo "note: $NAME.service expects /usr/local/bin/$NAME; edit its ExecStart= to use $DEST." >&2
  fi
  if [ "$HAVE_SYSTEMCTL" -eq 1 ] && systemctl is-active --quiet "$NAME" 2>/dev/null; then
    echo "Restarting $NAME to pick up the new binary"
    systemctl restart "$NAME"
  fi
  exit 0
fi

# ---- --service ------------------------------------------------------------------------------
UNIT_SRC="$HERE/$NAME.service"
[ -z "$RUN_USER" ] || UNIT_SRC="$HERE/$NAME.user.service"
[ "$HUB_ONLY" -eq 0 ] || UNIT_SRC="$HERE/$NAME.hub.user.service"
if [ "$NODE" -eq 1 ]; then CONF_SRC="$HERE/node.config.example.toml"
elif [ "$TRUSTED" -eq 1 ]; then CONF_SRC="$HERE/config.trusted-network.example.toml"
else CONF_SRC="$HERE/config.example.toml"; fi
[ -f "$UNIT_SRC" ] && [ -f "$CONF_SRC" ] || { echo "error: $UNIT_SRC or $CONF_SRC missing (run from a full checkout)" >&2; exit 1; }

# Unit: render with the real binary path, never clobber a different existing unit.
UNIT_DEST="$SYSTEMD_DIR/$NAME.service"
[ -z "$RUN_USER" ] || make_owned_dir "$SYSTEMD_DIR"
mkdir -p "$SYSTEMD_DIR"
RENDERED=$(mktemp)
trap 'rm -f "$RENDERED"' EXIT
sed "s|^ExecStart=.*|ExecStart=$DEST --config $CONFIG_DIR/config.toml|" "$UNIT_SRC" > "$RENDERED"
if [ ! -e "$UNIT_DEST" ]; then
  install -m 644 "$RENDERED" "$UNIT_DEST"
  give_to_user "$UNIT_DEST"
  echo "Installed $UNIT_DEST"
elif cmp -s "$RENDERED" "$UNIT_DEST"; then
  echo "Unit already up to date: $UNIT_DEST"
else
  echo "warning: $UNIT_DEST exists and differs from the shipped unit; leaving it unchanged." >&2
  echo "         Compare with: diff $UNIT_DEST $UNIT_SRC" >&2
fi

# --trusted-network: the address of the hub in the new config. --public-url wins. Else the Tailscale address of this
# machine, so that a phone on the tailnet can open it. Else localhost. TAILSCALE_BIN is for tests.
set_trusted_public_url() {
  local url=$PUBLIC_URL address="" tailscale=${TAILSCALE_BIN:-tailscale}
  if [ -z "$url" ] && command -v "$tailscale" >/dev/null 2>&1; then
    address=$("$tailscale" ip -4 2>/dev/null | head -n1 || true)
    case "$address" in 100.*) url="http://$address:8080" ;; esac
  fi
  [ -n "$url" ] || url="http://localhost:8080"
  local escaped=${url//|/\\|}
  sed -i "s|^public_url = .*|public_url = \"$escaped\"|" "$CONF"
  echo "Set public_url = \"$url\" in $CONF"
  # No proxy can stand in front of such a hub, so the port of the address is the port that the hub listens on.
  if [[ "$url" =~ :([0-9]+)$ ]]; then sed -i "s|^port = [0-9]*|port = ${BASH_REMATCH[1]}|" "$CONF"; fi
}

# Config: create once; never touch existing files.
CONF="$CONFIG_DIR/config.toml"
SESSION_SECRET_FILE="$CONFIG_DIR/session.secret"
[ -z "$RUN_USER" ] || make_owned_dir "$CONFIG_DIR"
mkdir -p "$CONFIG_DIR"
# --hub-only: the new hub config has no local node and no [instance] table, and its state is in the account's home.
set_hub_only() {
  sed -i \
    -e '/^\[instance\]/,/^$/d' \
    -e '/^# state_dir = /d' \
    -e "s|^mode = \"hub\".*|&\nlocal_node = \"none\"                       # the hub runs no sessions: a node in another account does\nstate_dir = \"$USER_STATE\"|" \
    "$CONF"
  chmod 600 "$CONF"
  give_to_user "$CONF"
  make_owned_dir "$USER_STATE"
  echo "Set local_node = \"none\" and state_dir = \"$USER_STATE\" in $CONF (mode 600)"
}
# --user: the new node config runs in user scope as the account, with its state in the account's home.
set_user_scope() {
  sed -i \
    -e "s|^# scope = \"system\".*|scope = \"user\"|" \
    -e "s|^# service_user = \"root\".*|service_user = \"$RUN_USER\"|" \
    -e "s|^# service_home = \"/root\".*|service_home = \"$USER_HOME\"|" \
    -e "s|^state_dir = .*|state_dir = \"$USER_STATE\"|" \
    "$CONF"
  chmod 600 "$CONF"
  give_to_user "$CONF"
  make_owned_dir "$USER_STATE"
  echo "Set scope = \"user\", service_user = \"$RUN_USER\" and state_dir = \"$USER_STATE\" in $CONF (mode 600)"
}
if [ ! -e "$CONF" ]; then
  install -m 644 "$CONF_SRC" "$CONF"
  echo "Created $CONF (mode 644, contains no secrets)"
  [ "$TRUSTED" -eq 0 ] || set_trusted_public_url
  if [ "$HUB_ONLY" -eq 1 ]; then set_hub_only
  elif [ -n "$RUN_USER" ]; then set_user_scope; fi
else
  echo "Keeping existing $CONF"
  [ "$HUB_ONLY" -eq 0 ] || grep -qE '^[[:space:]]*local_node[[:space:]]*=[[:space:]]*"none"' "$CONF" ||
    { echo "error: $CONF has no local_node = \"none\", so this hub would run sessions as $RUN_USER. Set it at the top of the file and remove the [instance] table" >&2; exit 1; }
  [ "$TRUSTED" -eq 0 ] || [ -z "$PUBLIC_URL" ] || echo "note: --public-url is not written into an existing $CONF. Set public_url there yourself."
fi
# A config without login (written by --trusted-network, or switched by hand) needs no secret.
IS_TRUSTED=0
if grep -qE '^[[:space:]]*mode[[:space:]]*=[[:space:]]*"trusted-network"' "$CONF"; then IS_TRUSTED=1; fi
if [ "$NODE" -eq 0 ] && [ "$IS_TRUSTED" -eq 0 ]; then
  if [ ! -e "$SESSION_SECRET_FILE" ]; then
    if command -v openssl >/dev/null 2>&1; then
      SECRET=$(openssl rand -hex 32)
    else
      SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
    fi
    # Written next to the destination and renamed over it, so the write never follows a link of the account.
    SECRET_TMP=$(mktemp "$CONFIG_DIR/.session.XXXXXX")
    printf '%s\n' "$SECRET" > "$SECRET_TMP"
    chmod 600 "$SECRET_TMP"
    give_to_user "$SECRET_TMP"
    mv -f "$SECRET_TMP" "$SESSION_SECRET_FILE"
    echo "Created $SESSION_SECRET_FILE (mode 600)"
  else
    echo "Keeping existing $SESSION_SECRET_FILE"
  fi
fi

# An account: linger starts its systemd manager at boot, so the service runs without a login.
if [ -n "$RUN_USER" ]; then
  if [ "$HAVE_SYSTEMCTL" -eq 1 ]; then
    loginctl enable-linger "$RUN_USER"
    echo "Enabled linger for $RUN_USER"
  else
    echo "Would run: loginctl enable-linger $RUN_USER"
  fi
fi

if [ "$HAVE_SYSTEMCTL" -eq 1 ]; then service_systemctl daemon-reload; fi

# The binary of the root steps below (sshd drop-in, elevate install). With --user, the installed binary belongs to the
# account, and root must not run a file that somebody else can change: root runs its own copy in a private folder.
ROOT_BIN=$DEST
if [ -n "$RUN_USER" ]; then
  ROOT_TMP_DIR=$(mktemp -d)
  trap 'rm -f "$RENDERED"; rm -rf "$ROOT_TMP_DIR"' EXIT
  ROOT_BIN="$ROOT_TMP_DIR/$NAME"
  install -m 700 "$SRC" "$ROOT_BIN"
fi

# sshd drop-in: a hub with sessions serves managed targets of `local` too, so both roles get it. A failure only warns.
if [ "$(uname -s)" = "Linux" ]; then
  if [ "$HUB_ONLY" -eq 1 ]; then
    echo "Skipped the sshd drop-in: a hub without sessions has no managed target"
  elif [ "$NO_SSHD" -eq 1 ]; then
    echo "Skipped the sshd drop-in (--no-sshd)"
  elif [ -n "${SKIP_SYSTEMCTL:-}" ]; then
    echo "Would install the sshd drop-in: $DEST sshd-dropin install"
  elif ! command -v timeout >/dev/null 2>&1; then
    echo "warning: the sshd drop-in was not installed: the timeout command was not found. Run later: sudo $DEST sshd-dropin install" >&2
  else
    # An older launcher has no sshd-dropin command and starts the server instead, so the call has a time limit.
    SSHD_LIMIT=${SSHD_DROPIN_TIMEOUT:-20}
    SSHD_CODE=0
    timeout -k 5 "$SSHD_LIMIT" "$ROOT_BIN" sshd-dropin install || SSHD_CODE=$?
    if [ "$SSHD_CODE" -eq 124 ] || [ "$SSHD_CODE" -eq 137 ]; then
      echo "warning: the sshd drop-in step did not end within $SSHD_LIMIT s (an older claude-rc-launcher has no sshd-dropin command and starts the server instead). Run later: sudo $DEST sshd-dropin install" >&2
    elif [ "$SSHD_CODE" -ne 0 ]; then
      echo "warning: the sshd drop-in was not installed. Run later: sudo $DEST sshd-dropin install" >&2
    fi
  fi
fi

# Authentik and sudo approval. An older launcher has no authentik-setup and no elevate command and starts the server
# instead, so both calls have a time limit. These steps are not skipped under SKIP_SYSTEMCTL: tests use a fake binary.
AK_DONE=0
# The state of the install when the authentik setup stops it.
AK_STOP_STATE="The binary and the unit are installed. The service was not restarted. authentik was not fully set up. Run the same command again: it is safe to repeat."
# The arguments as one line that can be pasted into a shell.
quote_args() { local text; text=$(printf '%q ' "$@"); printf '%s' "${text% }"; }

# Runs "elevate install" for the sessions on this host. Arguments: issuer, client id, then the key flag and its value.
# The three are empty for a node with devices only. The device flags come from --sudo-device-*.
# A failure is a warning: the install goes on, and the warning names the command to run later.
run_elevate() {
  local args=(install)
  local item index code=0 done_note=""
  [ -z "$1" ] || args+=(--issuer "$1" --client-id "$2")
  for item in "${SUDO_USERS[@]}"; do args+=(--user "$item"); done
  if [ -n "$1" ]; then
    for item in "${SUDO_APPROVERS[@]}"; do args+=(--approver "$item"); done
    args+=("$3" "$4")
  fi
  if [ "${#SUDO_DEV_KEYS[@]}" -gt 0 ]; then
    for index in "${!SUDO_DEV_KEYS[@]}"; do
      args+=(--device-key "${SUDO_DEV_KEYS[$index]}" --device-fingerprint "${SUDO_DEV_FPS[$index]}")
      [ "${#SUDO_DEV_NAMES[@]}" -eq 0 ] || args+=(--device-name "${SUDO_DEV_NAMES[$index]}")
    done
  fi
  [ "$SUDO_FIX" -eq 0 ] || args+=(--fix-sudoers)
  [ -z "$RUN_USER" ] || args+=(--service-user "$RUN_USER")
  [ "$AK_DONE" -eq 0 ] || done_note=" authentik is already set up."
  if ! command -v timeout >/dev/null 2>&1; then
    echo "warning: sudo approval was not set up: the timeout command was not found.$done_note Run later: sudo $(quote_args "$DEST" elevate "${args[@]}")" >&2
    return 0
  fi
  timeout -k 5 "${ELEVATE_TIMEOUT:-60}" "$ROOT_BIN" elevate "${args[@]}" || code=$?
  if [ "$code" -ne 0 ]; then
    echo "warning: sudo approval was not set up (exit code $code; 124 or 137 means it did not end in time, and an older claude-rc-launcher has no elevate command).$done_note Run later: sudo $(quote_args "$DEST" elevate "${args[@]}")" >&2
  fi
}

# Runs "authentik-setup --apply" and keeps the three sudo lines it prints. The token goes to this child only.
run_authentik_setup() {
  local args=(authentik-setup --public-url "$PUBLIC_URL") out_file line code=0
  [ -z "$ADMIN_USER" ] || args+=(--admin-user "$ADMIN_USER")
  [ "$SUDO" -eq 0 ] || args+=(--sudo)
  args+=(--apply --write-hub-config "$CONFIG_DIR")
  command -v timeout >/dev/null 2>&1 || { echo "error: the authentik setup needs the timeout command, which was not found. $AK_STOP_STATE" >&2; exit 1; }
  # Root writes into a folder of the account here, so a link in it could lead the write to any file.
  if [ -n "$RUN_USER" ] && [ -n "$(find "$CONFIG_DIR" -type l -print -quit)" ]; then
    echo "error: $CONFIG_DIR has a symbolic link. Replace it with a file first. $AK_STOP_STATE" >&2
    exit 1
  fi
  out_file=$(mktemp)
  trace_off
  AUTHENTIK_URL="$AK_URL" AUTHENTIK_TOKEN="$AK_TOKEN" \
    timeout -k 5 "${AUTHENTIK_SETUP_TIMEOUT:-180}" "$ROOT_BIN" "${args[@]}" > "$out_file" || code=$?
  trace_restore
  # The setup wrote the config and the secrets as root. The hub reads them as its account.
  [ -z "$RUN_USER" ] || find "$CONFIG_DIR" -maxdepth 1 -type f -exec chown -h "$USER_UID:$USER_GID" {} +
  cat "$out_file"
  if [ "$code" -ne 0 ]; then
    rm -f "$out_file"
    echo "error: the authentik setup failed (exit code $code; 124 or 137 means it did not end in time, and an older claude-rc-launcher has no authentik-setup command). $AK_STOP_STATE" >&2
    exit 1
  fi
  AK_DONE=1
  SUDO_ISSUER=""; SUDO_CLIENT_ID=""; SUDO_FP=""
  # The last line counts even without a newline.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "sudo issuer: "*) SUDO_ISSUER=${line#"sudo issuer: "} ;;
      "sudo client id: "*) SUDO_CLIENT_ID=${line#"sudo client id: "} ;;
      "sudo key fingerprint: "*) SUDO_FP=${line#"sudo key fingerprint: "} ;;
    esac
  done < "$out_file"
  rm -f "$out_file"
  if [ "$SUDO" -eq 1 ] && { [ -z "$SUDO_ISSUER" ] || [ -z "$SUDO_CLIENT_ID" ] || [ -z "$SUDO_FP" ]; }; then
    echo "error: the authentik setup did not print the three sudo lines (sudo issuer, sudo client id, sudo key fingerprint). The binary and the unit are installed. The service was not restarted. authentik may be set up already. Run the same command again: it is safe to repeat." >&2
    exit 1
  fi
}

if [ -n "$AK_URL" ]; then
  run_authentik_setup
  AK_TOKEN=""
fi
if [ "$SUDO" -eq 1 ]; then
  if [ "$NODE" -eq 1 ]; then
    if [ -z "$SUDO_ISSUER" ]; then run_elevate "" "" "" ""
    elif [ -n "$SUDO_FP" ]; then run_elevate "$SUDO_ISSUER" "$SUDO_CLIENT_ID" --key-fingerprint "$SUDO_FP"
    else run_elevate "$SUDO_ISSUER" "$SUDO_CLIENT_ID" --key-file "$SUDO_KEY_FILE"; fi
  elif [ "${#SUDO_USERS[@]}" -gt 0 ]; then
    run_elevate "$SUDO_ISSUER" "$SUDO_CLIENT_ID" --key-fingerprint "$SUDO_FP"
  elif [ "$HUB_ONLY" -eq 1 ]; then
    echo "note: the hub runs no sessions. Set up sudo on each node, also on the one of this machine, with the values above:"
    echo "      --sudo $(quote_args --sudo-issuer "$SUDO_ISSUER" --sudo-client-id "$SUDO_CLIENT_ID" --sudo-key-fingerprint "$SUDO_FP") --sudo-user <name> --sudo-approver <name>"
  else
    echo "note: no --sudo-user was given, so no session user on this host may use sudo yet."
    echo "      To set it up later, run: sudo $(quote_args "$DEST" elevate install --issuer "$SUDO_ISSUER" --client-id "$SUDO_CLIENT_ID") --user <name> --approver <name> --key-fingerprint $(quote_args "$SUDO_FP")"
  fi
fi

# Readiness: no placeholders left in config.toml, plus the auth material the role needs.
MISSING=()
# The lines of the config that still hold a placeholder, each as an indented "line <number>: <text>". Comments are cut off first,
# also those after a value. A # inside quotes is not a comment.
placeholder_lines() {
  sed -E "s/^(([^\"'#]|\"[^\"]*\"|'[^']*')*)#.*$/\1/; s/[[:space:]]+$//" "$CONF" |
    { grep -nE 'example\.com|replace-with' || true; } |
    sed -E 's/^([0-9]+):[[:space:]]*/      line \1: /'
}
PLACEHOLDERS=$(placeholder_lines)
if [ -n "$PLACEHOLDERS" ]; then
  MISSING+=("placeholder values in $CONF:"$'\n'"$PLACEHOLDERS")
fi
if [ "$NODE" -eq 1 ]; then
  if ! grep -qE '^\[\[node_auth\.(hub_key|secret)\]\]' "$CONF"; then
    MISSING+=("a node_auth method in $CONF ([[node_auth.hub_key]] with the hub public key from 'claude-rc node config', or [[node_auth.secret]] with the sha256 from 'claude-rc-launcher gen-secret')")
  fi
elif [ "$IS_TRUSTED" -eq 0 ] && [ ! -s "$CONFIG_DIR/oidc-client.secret" ]; then
  MISSING+=("$CONFIG_DIR/oidc-client.secret (mode 600${RUN_USER:+, owned by $RUN_USER})")
fi
# A root hub on this machine holds the port, and two hubs must not act on the same nodes. Moving its data is a step of
# the owner.
OLD_HUB_CONF=/etc/claude-rc-launcher/config.toml
if [ "$HUB_ONLY" -eq 1 ] && [ "$HAVE_SYSTEMCTL" -eq 1 ] && systemctl is-active --quiet "$NAME" 2>/dev/null &&
  ! grep -qE '^[[:space:]]*mode[[:space:]]*=[[:space:]]*"node"' "$OLD_HUB_CONF" 2>/dev/null; then
  MISSING+=("the hub that runs as the system service $NAME on this machine: stop it first (systemctl disable --now $NAME). Its data is not moved")
fi

if [ "$NODE" -eq 1 ]; then
  STATE_DIR=$(grep -E '^[[:space:]]*state_dir[[:space:]]*=' "$CONF" | tail -n1 | sed 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*#.*$//; s/"//g' || true)
  STATE_DIR=${STATE_DIR:-/var/lib/claude-rc-launcher}
  echo
  echo "Node setup: on first start the node generates its TLS certificate in $STATE_DIR."
  echo "  * certificate to pin on the hub: $STATE_DIR/node-cert.pem (copy it to the hub as the host's ca_file)"
  echo "  * compare the SHA-256 fingerprint with the one logged at start:"
  if [ -n "$RUN_USER" ]; then
    echo "      journalctl _UID=$USER_UID _SYSTEMD_USER_UNIT=$NAME.service | grep 'node certificate fingerprint'"
  else
    echo "      journalctl -u $NAME | grep 'node certificate fingerprint'"
  fi
fi

if [ "$IS_TRUSTED" -eq 1 ]; then
  echo
  echo "No login: every request that comes straight from user_auth.trusted_peers acts as admin."
  echo "  * open $(grep -E '^public_url[[:space:]]*=' "$CONF" | tail -n1 | sed 's/^[^=]*=[[:space:]]*//; s/"//g') in the browser (the hub refuses any other address)"
  echo "  * requests through a proxy or a tunnel are refused. Read docs/authentication.md#trusted-network"
  [ "$HUB_ONLY" -eq 0 ] || echo "  * this includes the sessions of a node on this machine: with no login, the account of the hub does not keep them out"
fi

FLAGS="--service"; [ "$NODE" -eq 0 ] || FLAGS="--service --node"
[ "$HUB_ONLY" -eq 0 ] || FLAGS="--service --hub-only"
[ -z "$RUN_USER" ] || FLAGS="$FLAGS --user $RUN_USER"
[ "$NO_SSHD" -eq 0 ] || FLAGS="$FLAGS --no-sshd"
FLAGS="$FLAGS $(quote_args "$SRC")"
if [ "${#MISSING[@]}" -gt 0 ]; then
  echo
  echo "Not enabling the service yet. Fill in:"
  for m in "${MISSING[@]}"; do echo "  - $m"; done
  echo "(see docs/authentication.md, 'Authentik setup script'), then run again:  sudo $0 $FLAGS"
  exit 0
fi

if [ "$HAVE_SYSTEMCTL" -eq 0 ]; then
  echo "systemctl not found; start $DEST --config $CONF yourself."
  exit 0
fi
service_systemctl enable "$NAME"
# enable --now does not restart a running service, so restart explicitly to pick up the new binary.
service_systemctl restart "$NAME"

# Tell the user where to check, using the port/host actually configured (defaults: 8080, all
# interfaces -> use loopback).
get() { grep -E "^$1[[:space:]]*=" "$CONF" | tail -n1 | sed 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*#.*$//; s/"//g' || true; }
PORT=$(get port); if [ "$NODE" -eq 1 ]; then PORT=${PORT:-8443}; else PORT=${PORT:-8080}; fi
HOST=$(get host)
case "$HOST" in ""|0.0.0.0|::|"[::]") HOST=127.0.0.1 ;; esac
if [ "$NODE" -eq 1 ]; then
  echo "Enabled and started $NAME (node). Check: curl --cacert $STATE_DIR/node-cert.pem https://<tls name>:$PORT/healthz"
else
  echo "Enabled and started $NAME. Check: curl http://$HOST:$PORT/healthz"
fi
