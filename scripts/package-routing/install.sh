#!/bin/sh
set -eu
if [ "$(id -u)" -ne 0 ]; then echo "Run this installer as root." >&2; exit 1; fi
command -v python3 >/dev/null
command -v nginx >/dev/null
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
install -d -m 0755 /usr/local/libexec
install -o root -g root -m 0755 "$script_dir/manager.py" /usr/local/libexec/3x-ui-package-routing
/usr/local/libexec/3x-ui-package-routing --init
printf '%s\n' 'Helper configured. Add XUI_PACKAGE_ROUTING=1 to the x-ui systemd service environment, then restart that service.'
