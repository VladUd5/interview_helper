#!/usr/bin/env bash
set -euo pipefail

# One-step and persistent setup for Replika Camera (v4l2loopback) on Linux.
# Usage:
#   sudo bash apps/desktop/packaging/setup-v4l2loopback.sh          # load for current session
#   sudo bash apps/desktop/packaging/setup-v4l2loopback.sh --persist # load now + persist across reboots

VIDEO_NR="${REPLIKA_VIDEO_NR:-10}"
CARD_LABEL="${REPLIKA_CARD_LABEL:-Replika Camera}"
PERSIST=0

if [[ ! "$VIDEO_NR" =~ ^[0-9]{1,3}$ ]]; then
  echo "Некорректный номер устройства REPLIKA_VIDEO_NR (допустимы цифры 0-999)." >&2
  exit 1
fi
if [[ ! "$CARD_LABEL" =~ ^[A-Za-z0-9\ _.-]{1,31}$ ]]; then
  echo "Некорректное имя камеры REPLIKA_CARD_LABEL (допустимы ASCII буквы, цифры, пробел, _ . - до 31 символа)." >&2
  exit 1
fi

if [[ "${1:-}" == "--persist" ]]; then
  PERSIST=1
fi

if [[ $EUID -ne 0 ]]; then
  echo "Запустите скрипт с правами root (через sudo)." >&2
  exit 1
fi

if ! modinfo v4l2loopback >/dev/null 2>&1; then
  echo "Модуль ядра v4l2loopback не установлен. Установите пакеты:" >&2
  echo "  sudo apt update && sudo apt install -y v4l2loopback-dkms v4l2loopback-utils" >&2
  exit 1
fi

if lsmod | grep -q '^v4l2loopback\b'; then
  if ! modprobe -r v4l2loopback; then
    echo "Не удалось выгрузить v4l2loopback: устройство /dev/video* сейчас занято другой программой." >&2
    echo "Закройте Zoom / браузер / Replika и повторите команду." >&2
    exit 1
  fi
fi

modprobe v4l2loopback \
  devices=1 \
  video_nr="${VIDEO_NR}" \
  card_label="${CARD_LABEL}" \
  exclusive_caps=1

if [[ "$PERSIST" -eq 1 ]]; then
  install -d -m 0755 /etc/modules-load.d /etc/modprobe.d
  printf '%s\n' "v4l2loopback" > /etc/modules-load.d/replika-v4l2loopback.conf
  printf '%s\n' "options v4l2loopback devices=1 video_nr=${VIDEO_NR} card_label=\"${CARD_LABEL}\" exclusive_caps=1" \
    > /etc/modprobe.d/replika-v4l2loopback.conf
  echo "Персистентная конфигурация записана в /etc/modules-load.d/replika-v4l2loopback.conf и /etc/modprobe.d/replika-v4l2loopback.conf."
fi

echo "Виртуальная камера '${CARD_LABEL}' готова на /dev/video${VIDEO_NR}."
if command -v v4l2-ctl >/dev/null 2>&1; then
  v4l2-ctl --list-devices || true
fi
