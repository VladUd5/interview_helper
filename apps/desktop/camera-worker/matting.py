from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import cv2
import numpy as np

try:
    from .providers import LoadedModelSession, create_onnx_session
except ImportError:  # pragma: no cover
    from providers import LoadedModelSession, create_onnx_session  # type: ignore[no-redef]

BackgroundMode = Literal["none", "blur", "preset", "image"]
StudioPresetId = Literal["studio_slate", "warm_office", "nordic_light"]

STUDIO_PRESETS: tuple[StudioPresetId, ...] = (
    "studio_slate",
    "warm_office",
    "nordic_light",
)
MAX_BACKGROUND_IMAGE_BYTES = 15 * 1024 * 1024
ALLOWED_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


@dataclass
class BackgroundConfig:
    mode: BackgroundMode = "none"
    blur_strength: int = 55  # 0..100
    preset_id: StudioPresetId = "studio_slate"
    image_path: str | None = None


def normalize_background_config(
    raw: dict | None,
    base: BackgroundConfig | None = None,
) -> BackgroundConfig:
    data = raw if isinstance(raw, dict) else {}
    cur = base if base is not None else BackgroundConfig()

    raw_mode = data.get("backgroundMode", data.get("mode"))
    if isinstance(raw_mode, str) and raw_mode.strip().lower() in ("none", "blur", "preset", "image"):
        mode_raw = raw_mode.strip().lower()
    elif "backgroundBlur" in data and data.get("backgroundBlur") is not None:
        mode_raw = "blur" if data.get("backgroundBlur") is True else "none"
    else:
        mode_raw = cur.mode

    raw_blur = data.get("backgroundBlurStrength", data.get("blur_strength"))
    if raw_blur is None:
        blur_strength = cur.blur_strength
    else:
        try:
            blur_strength = max(0, min(100, int(round(float(raw_blur)))))
        except (TypeError, ValueError):
            blur_strength = cur.blur_strength

    raw_preset = data.get("backgroundPreset", data.get("preset_id"))
    if isinstance(raw_preset, str) and raw_preset.strip().lower() in STUDIO_PRESETS:
        preset_id: StudioPresetId = raw_preset.strip().lower()  # type: ignore[assignment]
    else:
        preset_id = cur.preset_id

    if "backgroundImagePath" in data or "image_path" in data:
        image_raw = data.get("backgroundImagePath", data.get("image_path"))
        if image_raw is None:
            image_path = cur.image_path
        elif isinstance(image_raw, str):
            image_path = image_raw.strip() or None
        else:
            image_path = cur.image_path
    else:
        image_path = cur.image_path

    return BackgroundConfig(
        mode=mode_raw,  # type: ignore[arg-type]
        blur_strength=blur_strength,
        preset_id=preset_id,
        image_path=image_path,
    )


def build_studio_preset_rgb(preset_id: StudioPresetId, width: int, height: int) -> np.ndarray:
    yy = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
    xx = np.linspace(0.0, 1.0, width, dtype=np.float32)[None, :]
    radial = np.sqrt((xx - 0.5) ** 2 * 1.15 + (yy - 0.42) ** 2)
    glow = np.clip(1.0 - radial * 1.1, 0.0, 1.0)

    if preset_id == "warm_office":
        r = 58.0 + 66.0 * glow + 18.0 * (1.0 - yy)
        g = 48.0 + 54.0 * glow + 14.0 * (1.0 - yy)
        b = 42.0 + 42.0 * glow + 10.0 * xx
    elif preset_id == "nordic_light":
        r = 196.0 + 38.0 * glow - 14.0 * yy
        g = 202.0 + 36.0 * glow - 12.0 * yy
        b = 210.0 + 32.0 * glow - 8.0 * yy
    else:  # studio_slate
        r = 24.0 + 34.0 * glow + 6.0 * (1.0 - yy)
        g = 30.0 + 42.0 * glow + 8.0 * (1.0 - yy)
        b = 42.0 + 56.0 * glow + 12.0 * (1.0 - yy)

    out = np.stack([r, g, b], axis=-1)
    return np.clip(out, 0, 255).astype(np.uint8)


def load_and_fit_background_image(image_path: str, width: int, height: int) -> np.ndarray:
    path = Path(image_path)
    if ".." in path.parts:
        raise ValueError("Path traversal is not permitted for background image")
    if path.is_symlink():
        raise ValueError("Symlinks are not permitted for background image")

    allowed_dir_env = os.environ.get("REPLIKA_CAMERA_BG_DIR", "").strip()
    try:
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise ValueError("Background image file not found") from exc

    if allowed_dir_env:
        allowed_root = Path(allowed_dir_env).resolve()
        if not resolved.is_relative_to(allowed_root):
            raise ValueError("Background image path is outside allowed ephemeral directory")

    if not resolved.is_file():
        raise ValueError("Background image file not found")
    if resolved.suffix.lower() not in ALLOWED_IMAGE_SUFFIXES:
        raise ValueError("Unsupported background image format")
    if resolved.stat().st_size > MAX_BACKGROUND_IMAGE_BYTES:
        raise ValueError("Background image exceeds 15 MB safety limit")

    raw_bytes = np.fromfile(str(resolved), dtype=np.uint8)
    decoded_bgr = cv2.imdecode(raw_bytes, cv2.IMREAD_COLOR)
    if decoded_bgr is None or decoded_bgr.ndim != 3:
        raise ValueError("Unable to decode background image")
    rgb = cv2.cvtColor(decoded_bgr, cv2.COLOR_BGR2RGB)

    src_h, src_w = rgb.shape[:2]
    scale = max(width / max(src_w, 1), height / max(src_h, 1))
    resized_w = max(width, int(round(src_w * scale)))
    resized_h = max(height, int(round(src_h * scale)))
    resized = cv2.resize(rgb, (resized_w, resized_h), interpolation=cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR)
    x0 = max(0, (resized_w - width) // 2)
    y0 = max(0, (resized_h - height) // 2)
    return resized[y0 : y0 + height, x0 : x0 + width].copy()


class VideoMattingEngine:
    """
    Robust Video Matting (RVM) ONNX engine with recurrent temporal states r1i..r4i
    and a high-stability edge-aware fallback matte when the .onnx weights are absent.
    """

    def __init__(
        self,
        model_path: Path | str | None = None,
        preferred_provider: str | None = None,
        injected_session: LoadedModelSession | None = None,
    ) -> None:
        self.model = injected_session or create_onnx_session(
            "rvm_mobilenetv3",
            model_path=model_path,
            preferred_provider=preferred_provider,
        )
        self._rec: list[np.ndarray] = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
        self._last_shape: tuple[int, int] | None = None
        self._prev_alpha: np.ndarray | None = None
        self._preset_cache: dict[tuple[str, int, int], np.ndarray] = {}
        self._custom_image_cache: tuple[str, int, int, np.ndarray] | None = None

    def reset(self) -> None:
        self._rec = [np.zeros((1, 1, 1, 1), dtype=np.float32) for _ in range(4)]
        self._prev_alpha = None
        self._last_shape = None

    def _compute_rvm_onnx_alpha(self, rgb: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        if self._last_shape != (h, w):
            self.reset()
            self._last_shape = (h, w)

        src = (rgb.astype(np.float32) / 255.0).transpose(2, 0, 1)[None, ...]
        target_short = 256.0
        downsample = np.array([min(1.0, target_short / max(min(h, w), 1))], dtype=np.float32)

        sess = self.model.session
        assert sess is not None
        fgr, pha, r1o, r2o, r3o, r4o = sess.run(
            None,
            {
                "src": src,
                "r1i": self._rec[0],
                "r2i": self._rec[1],
                "r3i": self._rec[2],
                "r4i": self._rec[3],
                "downsample_ratio": downsample,
            },
        )
        self._rec = [r1o, r2o, r3o, r4o]
        _ = fgr
        alpha = np.squeeze(pha).astype(np.float32)
        if alpha.shape != (h, w):
            alpha = cv2.resize(alpha, (w, h), interpolation=cv2.INTER_LINEAR)
        return np.clip(alpha, 0.0, 1.0)

    def _compute_fallback_alpha(
        self,
        rgb: np.ndarray,
        face_hint: tuple[float, float, float, float] | None = None,
    ) -> np.ndarray:
        h, w = rgb.shape[:2]
        work_w = 192
        work_h = max(108, int(round(h * work_w / max(w, 1))))
        small = cv2.resize(rgb, (work_w, work_h), interpolation=cv2.INTER_AREA)

        ycrcb = cv2.cvtColor(small, cv2.COLOR_RGB2YCrCb).astype(np.float32)
        y_ch, cr_ch, cb_ch = ycrcb[..., 0], ycrcb[..., 1], ycrcb[..., 2]
        skin = (
            (y_ch > 35.0)
            & (cr_ch > 132.0)
            & (cr_ch < 178.0)
            & (cb_ch > 75.0)
            & (cb_ch < 130.0)
        ).astype(np.float32)

        if face_hint is not None:
            cx, cy, rx, ry = face_hint
        else:
            ys, xs = np.nonzero(skin > 0.5)
            if len(xs) >= 24:
                cx = float(np.median(xs)) / work_w
                cy = float(np.median(ys)) / work_h
                rx = max(0.09, min(0.22, float(np.percentile(xs, 85) - np.percentile(xs, 15)) / work_w * 0.7))
                ry = max(0.16, min(0.32, float(np.percentile(ys, 85) - np.percentile(ys, 15)) / work_h * 0.75))
            else:
                cx, cy, rx, ry = 0.5, 0.45, 0.13, 0.23

        yy = np.linspace(0.0, 1.0, work_h, dtype=np.float32)[:, None]
        xx = np.linspace(0.0, 1.0, work_w, dtype=np.float32)[None, :]

        # Head + hair + shoulders prior combined with actual skin & foreground contrast
        head_d = np.sqrt(((xx - cx) / max(rx * 1.24, 0.08)) ** 2 + ((yy - (cy - ry * 0.04)) / max(ry * 1.22, 0.10)) ** 2)
        head_mask = np.clip((1.18 - head_d) / 0.34, 0.0, 1.0)

        torso_cy = min(1.02, cy + ry * 2.05)
        torso_d = np.sqrt(((xx - cx) / max(rx * 2.35, 0.16)) ** 2 + ((yy - torso_cy) / max(ry * 1.48, 0.18)) ** 2)
        torso_mask = np.clip((1.16 - torso_d) / 0.32, 0.0, 1.0)

        prior = np.maximum(head_mask, torso_mask)
        skin_smooth = cv2.GaussianBlur(skin, (9, 9), 2.2)
        combined = np.clip(prior * 0.88 + skin_smooth * 0.35, 0.0, 1.0)
        combined = np.clip((combined - 0.18) / 0.68, 0.0, 1.0)

        # Edge-preserving bilateral refinement against small RGB luminance
        refined = cv2.bilateralFilter(combined.astype(np.float32), d=5, sigmaColor=0.18, sigmaSpace=4.0)
        alpha = cv2.resize(refined, (w, h), interpolation=cv2.INTER_LINEAR)
        return np.clip(alpha, 0.0, 1.0)

    def estimate_alpha(
        self,
        rgb: np.ndarray,
        face_hint: tuple[float, float, float, float] | None = None,
    ) -> np.ndarray:
        if self.model.loaded and self.model.session is not None:
            try:
                raw_alpha = self._compute_rvm_onnx_alpha(rgb)
            except Exception:
                # Gracefully degrade to edge-aware fallback if a GPU EP fails mid-stream.
                self.model.loaded = False
                self.model.session = None
                self.model.fallback_reason = "runtime_inference_error"
                self.reset()
                raw_alpha = self._compute_fallback_alpha(rgb, face_hint=face_hint)
        else:
            raw_alpha = self._compute_fallback_alpha(rgb, face_hint=face_hint)

        # Motion-adaptive temporal smoothing prevents edge shimmer while avoiding ghost trails
        if self._prev_alpha is not None and self._prev_alpha.shape == raw_alpha.shape:
            diff = np.abs(raw_alpha - self._prev_alpha)
            blend = np.clip(0.68 + diff * 0.30, 0.68, 0.98)
            smoothed = blend * raw_alpha + (1.0 - blend) * self._prev_alpha
        else:
            smoothed = raw_alpha
        self._prev_alpha = smoothed

        # Soft edge feathering (3..5 px) for clean hair/shoulder transition
        feathered = cv2.GaussianBlur(smoothed, (5, 5), 1.15)
        return np.clip(feathered, 0.0, 1.0)

    def _resolve_background_rgb(self, rgb: np.ndarray, config: BackgroundConfig) -> np.ndarray:
        h, w = rgb.shape[:2]
        if config.mode == "blur":
            strength = max(5, config.blur_strength)
            scale = 0.25 if strength >= 45 else 0.35
            sw = max(32, int(round(w * scale)))
            sh = max(18, int(round(h * scale)))
            down = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)
            ksize = int(round(3 + (strength / 100.0) * 18)) | 1
            blurred_small = cv2.GaussianBlur(down, (ksize, ksize), 0)
            return cv2.resize(blurred_small, (w, h), interpolation=cv2.INTER_LINEAR)

        if config.mode == "preset":
            key = (config.preset_id, w, h)
            cached = self._preset_cache.get(key)
            if cached is None:
                cached = build_studio_preset_rgb(config.preset_id, w, h)
                self._preset_cache[key] = cached
            return cached

        if config.mode == "image":
            if not config.image_path:
                self._custom_image_cache = None
            else:
                if (
                    self._custom_image_cache is not None
                    and self._custom_image_cache[0] == config.image_path
                    and self._custom_image_cache[1] == w
                    and self._custom_image_cache[2] == h
                ):
                    return self._custom_image_cache[3]
                try:
                    loaded = load_and_fit_background_image(config.image_path, w, h)
                    self._custom_image_cache = (config.image_path, w, h, loaded)
                    return loaded
                except Exception:
                    self._custom_image_cache = None

        # Fallback if mode=="image" without valid path -> studio_slate
        key = ("studio_slate", w, h)
        if key not in self._preset_cache:
            self._preset_cache[key] = build_studio_preset_rgb("studio_slate", w, h)
        return self._preset_cache[key]

    def composite(
        self,
        rgb: np.ndarray,
        config: BackgroundConfig,
        face_hint: tuple[float, float, float, float] | None = None,
    ) -> tuple[np.ndarray, np.ndarray | None]:
        if not config.image_path:
            self._custom_image_cache = None
        if config.mode == "none" or (config.mode == "blur" and config.blur_strength <= 0):
            return rgb, None

        alpha = self.estimate_alpha(rgb, face_hint=face_hint)
        bg = self._resolve_background_rgb(rgb, config)

        a3 = alpha[..., None]
        comp = rgb.astype(np.float32) * a3 + bg.astype(np.float32) * (1.0 - a3)
        return np.clip(comp, 0, 255).astype(np.uint8), alpha
