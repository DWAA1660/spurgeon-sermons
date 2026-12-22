#!/bin/sh
# Translate Spurgeon's sermons on this computer's processor, or with Google's free Gemma service.
#
#   curl -fsSL __SITE__/translate.sh | sh -s -- nw_...
#
# For an ordinary user it works in the open terminal until Ctrl+C. Run as root on a computer with systemd,
# it installs a service named spurgeon-translation that starts with the computer. The service runs as its own
# user with few rights, because the worker updates itself from the site.
#
#   anonymous           in place of the code; an administrator of the site reviews the translations
#   gemma               let Google's free servers do the work, with your own key from https://aistudio.google.com/apikey
#   languages=spa,por   only these languages
#   folder=/mnt/big     keep the model on another disk
#   remove              (as root) stop and delete the background worker and its files

# In a function, so that a download that breaks off runs nothing.
main() {
  set -eu
  site='__SITE__'
  name=spurgeon-translation
  unit=/etc/systemd/system/$name.service
  code='' languages='' folder='' mode='' gemma=''
  for word in "$@"; do
    case "$word" in
      nw_*) code=$word ;;
      # Made up here. It tells this computer's work apart from that of others and gives access to nothing else.
      anonymous) code=an_$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n') ;;
      gemma) gemma=--gemini ;;
      languages=*) languages=${word#languages=} ;;
      folder=*) folder=${word#folder=} ;;
      background | remove) mode=$word ;;
      *) stop "Unknown option: $word" ;;
    esac
  done
  [ "$(uname -s)" = Linux ] || stop 'This script is for Linux. On Windows, use the PowerShell command.'
  case "$languages" in *[!a-z,]*) stop 'Languages are codes such as spa,por.' ;; esac
  case "$folder" in *[!A-Za-z0-9/._-]*) stop 'Use a folder without spaces or special characters.' ;; esac
  user=$(id -u)
  if [ -n "$gemma" ] && [ "$mode" = background ]; then stop 'The Gemma worker runs in an open terminal only, because it does not store the Google key.'; fi
  if [ -z "$mode$gemma" ] && [ "$user" = 0 ] && [ -d /run/systemd/system ]; then mode=background; fi
  if [ -n "$mode" ]; then
    [ "$user" = 0 ] || stop 'Run this as root, for example with sudo.'
    [ -d /run/systemd/system ] || stop 'The background worker needs systemd.'
    base=${folder:-/var/lib}/$name
  else
    base=${folder:-$HOME}/$name
  fi

  if [ "$mode" = remove ]; then
    systemctl disable --now $name 2>/dev/null || true
    rm -f "$unit"
    systemctl daemon-reload
    if [ -f "$base/translate.py" ]; then rm -rf "$base"; fi
    userdel $name 2>/dev/null || true
    echo 'The background worker and its files are gone.'
    return
  fi

  if [ -n "$code" ]; then
    [ "${#code}" = 67 ] || stop 'That is not a worker code. Get yours from the Translations page.'
    curl -fsS -o /dev/null -H "Authorization: Bearer $code" "$site/api/translation/worker" ||
      stop 'The site did not accept the worker code. Get the current one from the Translations page.'
  elif [ "$mode" = background ]; then
    stop 'Give the worker code after the command.'
  fi

  if [ "$mode" = background ]; then
    if [ -e "$base" ] && [ "$(stat -c %u "$base")" != 0 ]; then stop "$base was not made by root. Look at what it holds, delete it and run this again."; fi
    systemctl stop $name 2>/dev/null || true
    id $name >/dev/null 2>&1 || useradd --system --no-create-home --home-dir "$base" --shell /usr/sbin/nologin $name
  fi
  mkdir -p "$base/work"
  find_python
  curl -fsSL -o "$base/translate.py" "$site/translate.py"

  if [ "$mode" != background ]; then
    export SPURGEON_CODE="$code"
    exec "$python" "$base/translate.py" "--languages=$languages" $gemma
  fi

  # The worker may write in its own folder only.
  chmod 755 "$base"
  chown -R $name: "$base/work"
  (umask 077 && echo "$code" >"$base/code.txt")
  chown root:$name "$base/code.txt"
  chmod 640 "$base/code.txt"
  cat >"$unit" <<END
[Unit]
Description=Translate Spurgeon's sermons for $site
Wants=network-online.target
After=network-online.target

[Service]
User=$name
WorkingDirectory=$base/work
ExecStart=$python $base/translate.py --background --languages=$languages
Restart=always
RestartSec=300
Nice=15
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$base/work
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
END
  systemctl daemon-reload
  systemctl enable $name
  systemctl restart $name
  echo "Installed. The service $name is running now and starts with the computer."
  echo "Log: $base/work/worker.log"
}

stop() {
  echo "$1" >&2
  exit 1
}

# Sets $python to Python 3.9 or later, installing a private one if the computer has none.
find_python() {
  python=$(command -v python3 || true)
  if [ -n "$python" ] && "$python" -c 'import sys; sys.exit(sys.version_info < (3, 9))' 2>/dev/null; then return; fi
  python=$(find "$base/python" -path '*/cpython-3.12.*/bin/python3.12' 2>/dev/null | head -n 1)
  if [ -n "$python" ]; then return; fi
  echo 'Installing Python for the worker.'
  case "$(uname -m)" in
    x86_64) kind=x86_64 hash=faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08 ;;
    aarch64) kind=aarch64 hash=b2e6fd5c9810c7a510850c23d53b673c46c38cbdf88c20c20a4e2f2fcc6c699c ;;
    *) stop 'This needs a 64-bit Intel, AMD or ARM processor.' ;;
  esac
  mkdir -p "$base/uv"
  curl -fsSL -o "$base/uv.tar.gz" "https://github.com/astral-sh/uv/releases/download/0.14.0/uv-$kind-unknown-linux-musl.tar.gz"
  echo "$hash  $base/uv.tar.gz" | sha256sum -c - >/dev/null || stop 'The Python installer arrived damaged. Run the command again.'
  tar -xzf "$base/uv.tar.gz" -C "$base/uv"
  rm "$base/uv.tar.gz"
  UV_PYTHON_INSTALL_DIR="$base/python" UV_CACHE_DIR="$base/uv/cache" UV_PYTHON_INSTALL_BIN=0 \
    "$(find "$base/uv" -name uv -type f | head -n 1)" python install 3.12 --quiet --no-config
  python=$(find "$base/python" -path '*/cpython-3.12.*/bin/python3.12' | head -n 1)
  [ -n "$python" ] || stop 'Python could not be installed.'
}

main "$@"
