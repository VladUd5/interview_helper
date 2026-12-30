from __future__ import annotations

import math
import sys
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

VIRTUAL_CAMERA_KEYWORDS: tuple[str, ...] = (
    "hd usb camera",
    "replika camera",
    "v4l2loopback",
    "obs virtual camera",
    "obs-camera",
)


def is_virtual_loopback_input(device_spec: str | int, device_label: str = "") -> bool:
    label_lower = device_label.strip().lower()
    if any(keyword in label_lower for keyword in VIRTUAL_CAMERA_KEYWORDS):
        return True

    if isinstance(device_spec, str):
        spec = device_spec.strip()
        if spec:
            candidate = Path(spec)
            try:
                resolved = candidate.resolve(strict=False)
            except OSError:
                resolved = candidate
            resolved_str = str(resolved)
            if resolved_str.startswith("/dev/video") or spec.startswith("/dev/video"):
                dev_name = resolved.name if resolved_str.startswith("/dev/video") else candidate.name
                sys_name = Path("/sys/class/video4linux") / dev_name / "name"
                try:
                    if sys_name.is_file():
                        kernel_label = sys_name.read_text(encoding="utf-8", errors="ignore").strip().lower()
                        if any(keyword in kernel_label for keyword in VIRTUAL_CAMERA_KEYWORDS):
                            return True
                except OSError:
                    pass
    elif isinstance(device_spec, int) and sys.platform.startswith("linux"):
        sys_name = Path(f"/sys/class/video4linux/video{device_spec}/name")
        try:
            if sys_name.is_file():
                kernel_label = sys_name.read_text(encoding="utf-8", errors="ignore").strip().lower()
                if any(keyword in kernel_label for keyword in VIRTUAL_CAMERA_KEYWORDS):
                    return True
        except OSError:
            pass
    return False


def preferred_cv_backends(platform_name: str | None = None) -> list[int]:
    plat = (platform_name or sys.platform).lower()
    backends: list[int] = []
    if plat.startswith("linux"):
        if hasattr(cv2, "CAP_V4L2"):
            backends.append(int(cv2.CAP_V4L2))
    elif plat.startswith("win"):
        if hasattr(cv2, "CAP_MSMF"):
            backends.append(int(cv2.CAP_MSMF))
        if hasattr(cv2, "CAP_DSHOW"):
            backends.append(int(cv2.CAP_DSHOW))
    elif plat == "darwin":
        if hasattr(cv2, "CAP_AVFOUNDATION"):
            backends.append(int(cv2.CAP_AVFOUNDATION))
    backends.append(int(cv2.CAP_ANY))
    return backends


class FrameCaptureSource:
    def read_rgb(self) -> np.ndarray | None:
        raise NotImplementedError

    def close(self) -> None:
        raise NotImplementedError


class NativeCameraCapture(FrameCaptureSource):
    def __init__(
        self,
        device: str | int = 0,
        width: int = 1280,
        height: int = 720,
        fps: int = 30,
    ) -> None:
        if is_virtual_loopback_input(device):
            raise ValueError("Refusing to capture from virtual output camera to prevent feedback loop")

        target: str | int = device
        if isinstance(device, str):
            stripped = device.strip()
            if stripped == "":
                target = 0
            elif stripped.isdigit():
                target = int(stripped)
            else:
                target = stripped

        self._cap: cv2.VideoCapture | None = None
        for backend in preferred_cv_backends():
            cap = cv2.VideoCapture(target, backend)
            if cap is not None and cap.isOpened():
                self._cap = cap
                break
            if cap is not None:
                cap.release()

        if self._cap is None or not self._cap.isOpened():
            raise RuntimeError("Unable to open physical webcam capture device")

        if hasattr(cv2, "CAP_PROP_BUFFERSIZE"):
            self._cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        if hasattr(cv2, "VideoWriter_fourcc"):
            self._cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
        self._cap.set(cv2.CAP_PROP_FRAME_WIDTH, float(width))
        self._cap.set(cv2.CAP_PROP_FRAME_HEIGHT, float(height))
        self._cap.set(cv2.CAP_PROP_FPS, float(fps))
        self._width = width
        self._height = height

    def read_rgb(self) -> np.ndarray | None:
        if self._cap is None:
            return None
        ok, frame_bgr = self._cap.read()
        if not ok or frame_bgr is None:
            return None
        if frame_bgr.shape[1] != self._width or frame_bgr.shape[0] != self._height:
            frame_bgr = cv2.resize(frame_bgr, (self._width, self._height), interpolation=cv2.INTER_LINEAR)
        return cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)

    def close(self) -> None:
        if self._cap is not None:
            self._cap.release()
            self._cap = None


@dataclass
class SyntheticPortraitConfig:
    width: int = 1280
    height: int = 720
    pupil_offset_x: float = 0.28  # off-center gaze (-1..1)
    pupil_offset_y: float = 0.18
    head_shift_x: float = 0.0
    head_shift_y: float = 0.0
    blink: bool = False
    animate: bool = True


class SyntheticFrameSource(FrameCaptureSource):
    """Deterministic portrait frame generator for offline tests, benchmarks, and CI."""

    def __init__(self, config: SyntheticPortraitConfig | None = None) -> None:
        self.config = config or SyntheticPortraitConfig()
        self.frame_index = 0
        self._bg_cache: np.ndarray | None = None

    def _base_background(self) -> np.ndarray:
        w = self.config.width
        h = self.config.height
        if self._bg_cache is not None and self._bg_cache.shape == (h, w, 3):
            return self._bg_cache.copy()

        yy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
        xx = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
        bg = np.zeros((h, w, 3), dtype=np.uint8)
        bg[..., 0] = np.clip(36 + 34 * xx + 18 * yy, 0, 255).astype(np.uint8)
        bg[..., 1] = np.clip(48 + 28 * yy + 16 * xx, 0, 255).astype(np.uint8)
        bg[..., 2] = np.clip(68 + 42 * (1.0 - yy), 0, 255).astype(np.uint8)
        # Add structured background bookshelf/window lines so bokeh blur is measurable
        for stripe in range(1, 7):
            x0 = int(w * stripe / 7)
            cv2.line(bg, (x0, 0), (x0, h), (92, 108, 128), max(2, w // 320))
        for shelf in range(1, 5):
            y0 = int(h * shelf / 5)
            cv2.line(bg, (0, y0), (w, y0), (80, 92, 110), max(2, h // 240))
        self._bg_cache = bg
        return bg.copy()

    def read_rgb(self) -> np.ndarray:
        cfg = self.config
        w, h = cfg.width, cfg.height
        img = self._base_background()

        phase = self.frame_index * 0.08 if cfg.animate else 0.0
        drift_x = math.sin(phase) * 0.008 if cfg.animate else 0.0
        drift_y = math.cos(phase * 0.7) * 0.005 if cfg.animate else 0.0

        cx = int(w * (0.50 + cfg.head_shift_x + drift_x))
        cy = int(h * (0.46 + cfg.head_shift_y + drift_y))
        rx = max(24, int(w * 0.115))
        ry = max(32, int(h * 0.23))

        # Torso / shoulders
        torso_cy = min(h + ry, cy + int(ry * 1.95))
        cv2.ellipse(img, (cx, torso_cy), (int(rx * 2.2), int(ry * 1.35)), 0, 0, 360, (44, 52, 68), -1, cv2.LINE_AA)

        # Hair halo behind head
        cv2.ellipse(img, (cx, cy - int(ry * 0.12)), (int(rx * 1.12), int(ry * 1.12)), 0, 0, 360, (38, 30, 26), -1, cv2.LINE_AA)

        # Warm natural skin oval + subtle skin micro-variation (for frequency separation tests)
        cv2.ellipse(img, (cx, cy), (rx, ry), 0, 0, 360, (206, 158, 128), -1, cv2.LINE_AA)
        cheek_r = max(4, rx // 7)
        cv2.circle(img, (cx - rx // 2, cy + ry // 8), cheek_r, (190, 138, 112), -1, cv2.LINE_AA)
        cv2.circle(img, (cx + rx // 2, cy + ry // 8), cheek_r, (190, 138, 112), -1, cv2.LINE_AA)

        eye_y = cy - int(ry * 0.18)
        eye_dx = int(rx * 0.42)
        eye_w = max(8, int(rx * 0.24))
        eye_h = max(4, int(ry * 0.085))

        # Eyebrows (dark crisp strokes above eyes)
        brow_y = eye_y - int(ry * 0.14)
        for sign in (-1, 1):
            bx = cx + sign * eye_dx
            cv2.ellipse(img, (bx, brow_y), (int(eye_w * 1.15), max(2, eye_h // 3)), 0, 190, 350, (48, 36, 30), max(2, h // 180), cv2.LINE_AA)

        is_blink = cfg.blink or (cfg.animate and (self.frame_index % 90 in (44, 45)))
        for sign in (-1, 1):
            ex = cx + sign * eye_dx
            if is_blink:
                cv2.line(img, (ex - eye_w, eye_y), (ex + eye_w, eye_y), (85, 60, 50), max(2, h // 220), cv2.LINE_AA)
            else:
                # Sclera
                cv2.ellipse(img, (ex, eye_y), (eye_w, eye_h), 0, 0, 360, (236, 234, 230), -1, cv2.LINE_AA)
                # Iris + pupil shifted off-center
                iris_r = max(3, int(eye_h * 0.82))
                shift_x = int(cfg.pupil_offset_x * eye_w * 0.48)
                shift_y = int(cfg.pupil_offset_y * eye_h * 0.45)
                ix = ex + shift_x
                iy = eye_y + shift_y
                cv2.circle(img, (ix, iy), iris_r, (64, 52, 44), -1, cv2.LINE_AA)
                cv2.circle(img, (ix, iy), max(2, iris_r // 2), (20, 18, 22), -1, cv2.LINE_AA)
                # Corneal specular glint
                cv2.circle(img, (ix + max(1, iris_r // 3), iy - max(1, iris_r // 3)), max(1, iris_r // 4), (252, 252, 252), -1, cv2.LINE_AA)

        # Lips
        lip_y = cy + int(ry * 0.46)
        cv2.ellipse(img, (cx, lip_y), (int(rx * 0.34), max(3, int(ry * 0.08))), 0, 0, 360, (166, 92, 92), -1, cv2.LINE_AA)

        self.frame_index += 1
        return img

    def close(self) -> None:
        self._bg_cache = None
