#!/usr/bin/env bash
set -euo pipefail

# One-step and persistent setup for Replika Camera (v4l2loopback) on Linux.
# Usage:
#   sudo bash apps/desktop/packaging/setup-v4l2loopback.sh          # load for current session
#   sudo bash apps/desktop/packaging/setup-v4l2loopback.sh --persist # load now + persist across reboots

VIDEO_NR="${REPLIKA_VIDEO_NR:-10}"
CARD_LABEL="${REPLIKA_CARD_LABEL:-HD USB Camera}"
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
  echo "Запустите скрипт с правами root (через sudo или pkexec)." >&2
  exit 1
fi

is_secure_boot_enabled() {
  local efivar
  for efivar in /sys/firmware/efi/efivars/SecureBoot-*; do
    if [[ -r "$efivar" ]]; then
      local last_byte
      last_byte=$(od -An -tx1 -j4 -N1 "$efivar" 2>/dev/null | tr -d ' \n' || true)
      if [[ "$last_byte" == "01" ]]; then
        return 0
      elif [[ "$last_byte" == "00" ]]; then
        return 1
      fi
    fi
  done
  if command -v mokutil >/dev/null 2>&1; then
    if mokutil --sb-state 2>/dev/null | grep -qi "SecureBoot enabled"; then
      return 0
    fi
  fi
  return 1
}

if ! modinfo v4l2loopback >/dev/null 2>&1; then
  echo "Модуль ядра v4l2loopback не установлен (v4l2loopback-dkms). Установите пакеты для вашего дистрибутива:" >&2
  if command -v dnf >/dev/null 2>&1; then
    echo "  Fedora/RHEL: sudo dnf install -y v4l2loopback akmod-v4l2loopback v4l-utils" >&2
  elif command -v pacman >/dev/null 2>&1; then
    echo "  Arch/Manjaro: sudo pacman -S --needed v4l2loopback-dkms v4l2loopback-utils v4l-utils" >&2
  else
    echo "  Ubuntu/Debian: sudo apt update && sudo apt install -y v4l2loopback-dkms v4l2loopback-utils" >&2
  fi
  exit 1
fi

if lsmod | grep -q '^v4l2loopback\b'; then
  if ! modprobe -r v4l2loopback; then
    echo "Не удалось выгрузить v4l2loopback: устройство /dev/video* сейчас занято другой программой." >&2
    echo "Закройте Zoom / браузер / Replika и повторите команду." >&2
    exit 1
  fi
fi

# If /dev/video${VIDEO_NR} is already occupied by another camera or capture card,
# automatically select the first free device number in 10..29.
if [[ -e "/dev/video${VIDEO_NR}" ]]; then
  existing_name=""
  if [[ -r "/sys/class/video4linux/video${VIDEO_NR}/name" ]]; then
    existing_name=$(cat "/sys/class/video4linux/video${VIDEO_NR}/name" 2>/dev/null || true)
  fi
  if [[ "$existing_name" != "$CARD_LABEL" ]]; then
    found_free=0
    for candidate in $(seq 10 29); do
      if [[ ! -e "/dev/video${candidate}" ]]; then
        VIDEO_NR="$candidate"
        found_free=1
        break
      fi
    done
    if [[ "$found_free" -ne 1 ]]; then
      echo "Не удалось подобрать свободный номер устройства /dev/video10..29 для '${CARD_LABEL}'." >&2
      exit 1
    fi
  fi
fi

if ! modprobe v4l2loopback \
  devices=1 \
  video_nr="${VIDEO_NR}" \
  card_label="${CARD_LABEL}" \
  exclusive_caps=1; then
  if is_secure_boot_enabled; then
    echo "Ошибка загрузки v4l2loopback: на этом ПК включён Secure Boot." >&2
    echo "Подпишите модуль ядра через MOK (mokutil) или отключите Secure Boot в BIOS/UEFI." >&2
  else
    echo "Не удалось загрузить модуль ядра v4l2loopback (video_nr=${VIDEO_NR})." >&2
  fi
  exit 1
fi

# Grant non-root desktop session access immediately via udev uaccess rule (< 73-seat-late.rules).
install -d -m 0755 /etc/udev/rules.d
rm -f /etc/udev/rules.d/99-replika-camera.rules
printf 'SUBSYSTEM=="video4linux", ATTR{name}=="%s", TAG+="uaccess", MODE="0660"\n' "$CARD_LABEL" \
  > /etc/udev/rules.d/70-replika-camera.rules

if command -v udevadm >/dev/null 2>&1; then
  udevadm control --reload-rules || true
  udevadm trigger --subsystem-match=video4linux || true
  udevadm settle --timeout=3 || true
fi

DEV_PATH="/dev/video${VIDEO_NR}"
TARGET_UID="${PKEXEC_UID:-${SUDO_UID:-}}"
if [[ -e "$DEV_PATH" && -n "$TARGET_UID" && "$TARGET_UID" =~ ^[0-9]+$ && "$TARGET_UID" -ne 0 ]]; then
  if command -v setfacl >/dev/null 2>&1; then
    setfacl -m "u:${TARGET_UID}:rw" "$DEV_PATH" || chmod 0666 "$DEV_PATH" || true
  else
    chmod 0666 "$DEV_PATH" || true
  fi
fi

if [[ "$PERSIST" -eq 1 ]]; then
  install -d -m 0755 /etc/modules-load.d /etc/modprobe.d
  printf '%s\n' "v4l2loopback" > /etc/modules-load.d/replika-v4l2loopback.conf
  printf '%s\n' "options v4l2loopback devices=1 video_nr=${VIDEO_NR} card_label=\"${CARD_LABEL}\" exclusive_caps=1" \
    > /etc/modprobe.d/replika-v4l2loopback.conf
  echo "Персистентная конфигурация записана в /etc/modules-load.d/replika-v4l2loopback.conf и /etc/modprobe.d/replika-v4l2loopback.conf."
fi

echo "Виртуальная камера '${CARD_LABEL}' готова на ${DEV_PATH} (exclusive_caps=1, YU12/NV12/YUYV)."
if [[ -r /sys/module/v4l2loopback/parameters/exclusive_caps ]]; then
  echo "v4l2loopback exclusive_caps=$(tr -d '\n' < /sys/module/v4l2loopback/parameters/exclusive_caps)"
fi
if command -v v4l2-ctl >/dev/null 2>&1; then
  v4l2-ctl --list-devices || true
fi
