# Replika Virtual Camera — macOS CoreMediaIO Camera Extension (`CMIOExtension`)

Нативное расширение виртуальной камеры для macOS 12.3+ (совместимо с Zoom, Google Meet, Microsoft Teams, Discord, FaceTime и Safari/Chrome WebRTC).

## Архитектура
- `apps/desktop/src/camera/macos.rs` пишет `NV12`-кадры с 40-байтным заголовком `RPKV` (`apps/desktop/src/camera/shm.rs`) и чётным/нечётным seqlock в общий контейнер App Group `~/Library/Group Containers/group.local.replika.desktop/replika-vcam-nv12.shm` (или путь из `REPLIKA_MACOS_SHM_PATH`, с fallback на `$TMPDIR/replika-vcam-nv12.shm` для локальной отладки без песочницы).
- `ReplikaCameraExtension` (`bundleIdentifier: local.replika.desktop.camera`) реализует `CMIOExtensionProviderSource` / `CMIOExtensionDeviceSource` / `CMIOExtensionStreamSource`, читает tear-free `RPKV`-кадры из `ShmReader.swift` (через `containerURL(forSecurityApplicationGroupIdentifier: "group.local.replika.desktop")`) и публикует виртуальное устройство **«HD USB Camera»** (`1280×720 @ 30 fps`, `420v` NV12).

## Сборка и подписание на macOS (Xcode 14+)
1. Создайте target **Camera Extension** (`local.replika.desktop.camera`) внутри хост-приложения Replika (`local.replika.desktop`) и подключите файлы `Info.plist`, `ShmReader.swift`, `StreamSource.swift`, `DeviceSource.swift`, `ProviderSource.swift`, `main.swift`.
2. Включите entitlements `com.apple.developer.system-extension.install` и общий App Group `com.apple.security.application-groups = ["group.local.replika.desktop"]` на обоих target (хост-приложении и Camera Extension), затем подпишите сертификатом Developer ID Application.
3. После установки активируйте расширение через `OSSystemExtensionManager` и подтвердите в **Системных настройках → Общие → Объекты входа и расширения → Расширения камеры**.
4. Проверить статус активации:
   ```bash
   systemextensionsctl list
   ```
