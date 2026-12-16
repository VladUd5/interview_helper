# Виртуальная камера Linux («Replika Camera»)

`apps/desktop` поддерживает полностью локальный видео-пайплайн поверх физической веб-камеры с выводом в системную виртуальную камеру Linux (`v4l2loopback`), видимую в Zoom, Google Meet, Microsoft Teams, Discord и Chromium.

## Приватность и архитектура

- **100% локально на ПК:** кадры не сохраняются на диск, не логируются и не отправляются на сервер.
- **Освобождение ресурсов:** при выключении тумблера, смене устройства или закрытии `apps/desktop` дескриптор `/dev/videoN`, поток захвата камеры (`MediaStreamTrack`), WebGL-контекст и worker Eye Contact немедленно закрываются.

## Быстрая настройка (текущая сессия)

1. Установите модуль ядра (Ubuntu / Debian):
   ```bash
   sudo apt update && sudo apt install -y v4l2loopback-dkms v4l2loopback-utils
   ```
2. Загрузите модуль:
   ```bash
   sudo modprobe v4l2loopback devices=1 video_nr=10 card_label="Replika Camera" exclusive_caps=1
   ```
3. Убедитесь, что пользователь входит в группу `video` (если `/dev/video10` недоступен для записи):
   ```bash
   sudo usermod -aG video "$USER"
   ```
   После добавления в группу перезайдите в сессию Linux.

## Персистентная настройка (после перезагрузки)

Выполните helper-скрипт из репозитория:
```bash
sudo bash apps/desktop/packaging/setup-v4l2loopback.sh --persist
```
Он создаст:
- `/etc/modules-load.d/replika-v4l2loopback.conf`
- `/etc/modprobe.d/replika-v4l2loopback.conf`

## Проверка

```bash
v4l2-ctl --list-devices
```
В списке устройств должна появиться `Replika Camera` (`/dev/video10`). После включения тумблера в разделе «Камера» настроек `apps/desktop` выберите `Replika Camera` в Zoom / Google Meet / Chrome.
