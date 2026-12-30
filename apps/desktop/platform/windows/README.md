# Replika Virtual Camera — Windows DirectShow / Media Foundation Bridge

Нативный источник виртуальной камеры для Windows (`ReplikaVirtualCamera.dll`), совместимый с Zoom, Google Meet, Microsoft Teams, Discord и Chromium WebRTC.

## Архитектура
- `apps/desktop/src/camera/windows.rs` публикует кадры `NV12` в именованную общую память `Local\ReplikaVirtualCameraNV12` с 40-байтным заголовком `RPKV` (`apps/desktop/src/camera/shm.rs`).
- `ReplikaVirtualCamera.dll` регистрируется в категории `CLSID_VideoInputDeviceCategory` под именем **«HD USB Camera»** и читает кадры из `Local\ReplikaVirtualCameraNV12`, отдавая `MEDIASUBTYPE_NV12` или `MEDIASUBTYPE_YUY2` (конвертация `NV12 -> YUY2` на лету).
- Если на ПК уже установлен **OBS Virtual Camera**, Replika также автоматически поддерживает запасной мост через `OBSVirtualCamVideo` (`apps/desktop/src/camera/obs_vcam.rs`) без установки отдельного драйвера.

## Сборка на Windows (MSVC / CMake)
```powershell
cmake -S apps/desktop/platform/windows -B build-vcam-win -A x64
cmake --build build-vcam-win --config Release
regsvr32 build-vcam-win\Release\ReplikaVirtualCamera.dll
```

## Удаление регистрации
```powershell
regsvr32 /u build-vcam-win\Release\ReplikaVirtualCamera.dll
```
