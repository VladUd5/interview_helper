from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np

try:
    from .providers import LoadedModelSession, create_onnx_session
except ImportError:  # pragma: no cover
    from providers import LoadedModelSession, create_onnx_session  # type: ignore[no-redef]

MAX_SKIN_STRENGTH = 0.55
MAX_LIGHT_STRENGTH = 0.60
MAX_AUTO_ZOOM = 1.24
RULE_OF_THIRDS_EYE_Y = 0.36


@dataclass
class EyeRegion:
    cx: float
    cy: float
    w: float
    h: float
    iris_x: float
    iris_y: float
    openness: float  # 0.0 (closed/blink) .. 1.0 (open)


@dataclass
class FaceAnalysis:
    detected: bool
    cx: float
    cy: float
    rx: float
    ry: float
    eye_line_y: float
    left_eye: EyeRegion
    right_eye: EyeRegion
    lip_box: tuple[float, float, float, float]  # cx, cy, rx, ry
    yaw_deg: float
    pitch_deg: float
    roll_deg: float
    occluded: bool
    confidence: float


@dataclass
class EyeContactOutcome:
    applied: bool
    strength: float
    guard_reason: str  # "active" | "disabled" | "blink" | "head-turn" | "occluded" | "no-face"


@dataclass
class FrameCropTransform:
    offset_x: float = 0.0
    offset_y: float = 0.0
    zoom: float = 1.0


def default_face_analysis() -> FaceAnalysis:
    return FaceAnalysis(
        detected=False,
        cx=0.50,
        cy=0.45,
        rx=0.13,
        ry=0.22,
        eye_line_y=0.38,
        left_eye=EyeRegion(0.445, 0.38, 0.065, 0.045, 0.445, 0.38, 1.0),
        right_eye=EyeRegion(0.555, 0.38, 0.065, 0.045, 0.555, 0.38, 1.0),
        lip_box=(0.50, 0.56, 0.055, 0.030),
        yaw_deg=0.0,
        pitch_deg=0.0,
        roll_deg=0.0,
        occluded=False,
        confidence=0.0,
    )


class DeadbandAutoFramer:
    """
    Smooth deadband auto-framer: ignores micro-movements inside deadband so the
    frame stays rock-steady while speaking, and smoothly eases larger posture shifts.
    """

    def __init__(
        self,
        deadband_x: float = 0.032,
        deadband_y: float = 0.028,
        deadband_zoom: float = 0.022,
    ) -> None:
        self.deadband_x = deadband_x
        self.deadband_y = deadband_y
        self.deadband_zoom = deadband_zoom
        self._current = FrameCropTransform()

    def reset(self) -> None:
        self._current = FrameCropTransform()

    def update(self, face: FaceAnalysis, strength_slider: int, dt_sec: float = 1.0 / 30.0) -> FrameCropTransform:
        strength = max(0.0, min(100.0, float(strength_slider))) / 100.0
        dt = max(0.005, min(0.2, float(dt_sec)))

        if strength <= 0.01 or not face.detected or face.confidence < 0.25:
            target_x, target_y, target_z = 0.0, 0.0, 1.0
        else:
            desired_ry = 0.22
            scale_zoom = max(1.0, desired_ry / max(face.ry, 0.08))
            pan_dx = (face.cx - 0.50) * strength * 0.75
            pan_dy = (face.eye_line_y - RULE_OF_THIRDS_EYE_Y) * strength * 0.75
            needed_pan_zoom = 1.0 + 2.15 * max(abs(pan_dx), abs(pan_dy))
            raw_zoom = min(MAX_AUTO_ZOOM, max(1.0 + (scale_zoom - 1.0) * strength, needed_pan_zoom))
            max_shift = max(0.0, (raw_zoom - 1.0) / (2.0 * raw_zoom))
            raw_dx = max(-max_shift, min(max_shift, pan_dx))
            raw_dy = max(-max_shift, min(max_shift, pan_dy))

            target_x = self._current.offset_x if abs(raw_dx - self._current.offset_x) < self.deadband_x else raw_dx
            target_y = self._current.offset_y if abs(raw_dy - self._current.offset_y) < self.deadband_y else raw_dy
            target_z = self._current.zoom if abs(raw_zoom - self._current.zoom) < self.deadband_zoom else raw_zoom

        alpha = 1.0 - math.exp(-dt * 4.2)
        self._current = FrameCropTransform(
            offset_x=self._current.offset_x + (target_x - self._current.offset_x) * alpha,
            offset_y=self._current.offset_y + (target_y - self._current.offset_y) * alpha,
            zoom=self._current.zoom + (target_z - self._current.zoom) * alpha,
        )
        return self._current


def apply_crop_transform(
    rgb: np.ndarray,
    transform: FrameCropTransform,
    face: FaceAnalysis,
) -> tuple[np.ndarray, FaceAnalysis]:
    if transform.zoom <= 1.002 and abs(transform.offset_x) < 1e-4 and abs(transform.offset_y) < 1e-4:
        return rgb, face

    h, w = rgb.shape[:2]
    zoom = max(1.0, transform.zoom)
    crop_w = w / zoom
    crop_h = h / zoom
    center_x = (0.5 + transform.offset_x) * w
    center_y = (0.5 + transform.offset_y) * h

    x0 = max(0.0, min(w - crop_w, center_x - crop_w * 0.5))
    y0 = max(0.0, min(h - crop_h, center_y - crop_h * 0.5))

    src_pts = np.float32([[x0, y0], [x0 + crop_w, y0], [x0, y0 + crop_h]])
    dst_pts = np.float32([[0.0, 0.0], [float(w), 0.0], [0.0, float(h)]])
    mat = cv2.getAffineTransform(src_pts, dst_pts)
    warped = cv2.warpAffine(rgb, mat, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

    def map_x(nx: float) -> float:
        return max(0.02, min(0.98, (nx * w - x0) / max(crop_w, 1.0)))

    def map_y(ny: float) -> float:
        return max(0.02, min(0.98, (ny * h - y0) / max(crop_h, 1.0)))

    def map_eye(e: EyeRegion) -> EyeRegion:
        return EyeRegion(
            cx=map_x(e.cx),
            cy=map_y(e.cy),
            w=min(0.25, e.w * zoom),
            h=min(0.18, e.h * zoom),
            iris_x=map_x(e.iris_x),
            iris_y=map_y(e.iris_y),
            openness=e.openness,
        )

    lx, ly, lrx, lry = face.lip_box
    mapped_face = FaceAnalysis(
        detected=face.detected,
        cx=map_x(face.cx),
        cy=map_y(face.cy),
        rx=min(0.45, face.rx * zoom),
        ry=min(0.55, face.ry * zoom),
        eye_line_y=map_y(face.eye_line_y),
        left_eye=map_eye(face.left_eye),
        right_eye=map_eye(face.right_eye),
        lip_box=(map_x(lx), map_y(ly), min(0.22, lrx * zoom), min(0.15, lry * zoom)),
        yaw_deg=face.yaw_deg,
        pitch_deg=face.pitch_deg,
        roll_deg=face.roll_deg,
        occluded=face.occluded,
        confidence=face.confidence,
    )
    return warped, mapped_face


def compute_eye_contact_guard(face: FaceAnalysis, enabled: bool) -> tuple[float, str]:
    if not enabled:
        return 0.0, "disabled"
    if not face.detected or face.confidence < 0.30:
        return 0.0, "no-face"
    if face.occluded:
        return 0.0, "occluded"

    min_open = min(face.left_eye.openness, face.right_eye.openness)
    if min_open < 0.28:
        return 0.0, "blink"
    blink_factor = min(1.0, (min_open - 0.28) / 0.22)

    abs_yaw = abs(face.yaw_deg)
    abs_pitch = abs(face.pitch_deg)
    if abs_yaw >= 28.0 or abs_pitch >= 24.0:
        return 0.0, "head-turn"

    yaw_factor = 1.0 if abs_yaw <= 16.0 else (28.0 - abs_yaw) / 12.0
    pitch_factor = 1.0 if abs_pitch <= 14.0 else (24.0 - abs_pitch) / 10.0
    strength = max(0.0, min(1.0, blink_factor * yaw_factor * pitch_factor))
    if strength < 0.12:
        return 0.0, "head-turn"
    return strength, "active"


def apply_eye_contact(rgb: np.ndarray, face: FaceAnalysis, enabled: bool) -> tuple[np.ndarray, EyeContactOutcome]:
    strength, reason = compute_eye_contact_guard(face, enabled)
    if strength <= 0.01:
        return rgb, EyeContactOutcome(applied=False, strength=0.0, guard_reason=reason)

    h, w = rgb.shape[:2]
    out = rgb.copy()
    any_redirected = False

    for eye in (face.left_eye, face.right_eye):
        ew = max(12, int(round(eye.w * w * 1.45)))
        eh = max(8, int(round(eye.h * h * 1.65)))
        ecx = int(round(eye.cx * w))
        ecy = int(round(eye.cy * h))
        x0 = max(0, ecx - ew // 2)
        y0 = max(0, ecy - eh // 2)
        x1 = min(w, x0 + ew)
        y1 = min(h, y0 + eh)
        cw = x1 - x0
        ch = y1 - y0
        if cw < 10 or ch < 6:
            continue

        crop = out[y0:y1, x0:x1].copy()
        # Iris offset relative to eye center in crop pixel units
        dx_px = (eye.iris_x - eye.cx) * w
        dy_px = (eye.iris_y - eye.cy) * h
        max_dx = cw * 0.20
        max_dy = ch * 0.22
        shift_x = max(-max_dx, min(max_dx, dx_px * 0.72 * strength))
        shift_y = max(-max_dy, min(max_dy, dy_px * 0.68 * strength))
        if abs(shift_x) < 0.35 and abs(shift_y) < 0.25:
            continue

        yy, xx = np.meshgrid(
            np.arange(ch, dtype=np.float32),
            np.arange(cw, dtype=np.float32),
            indexing="ij",
        )
        nx = (xx - cw * 0.5) / max(cw * 0.44, 1.0)
        ny = (yy - ch * 0.5) / max(ch * 0.44, 1.0)
        radial = np.clip(1.0 - (nx * nx + ny * ny), 0.0, 1.0)
        weight = radial * radial

        # Inverse mapping: pull dark iris toward center
        map_x = (xx + shift_x * weight).astype(np.float32)
        map_y = (yy + shift_y * weight).astype(np.float32)
        warped = cv2.remap(crop, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)

        # Preserve bright corneal specular highlights so eyes never look synthetic
        luma = 0.299 * crop[..., 0] + 0.587 * crop[..., 1] + 0.114 * crop[..., 2]
        glint_mask = (luma >= 238.0)[..., None]
        warped = np.where(glint_mask, crop, warped)

        feather = (np.clip(radial * 1.25, 0.0, 1.0) * strength)[..., None]
        blended = crop.astype(np.float32) * (1.0 - feather) + warped.astype(np.float32) * feather
        out[y0:y1, x0:x1] = np.clip(blended, 0, 255).astype(np.uint8)
        any_redirected = True

    return out, EyeContactOutcome(applied=any_redirected or strength > 0.1, strength=strength, guard_reason="active")


def build_feature_protection_mask(width: int, height: int, face: FaceAnalysis) -> np.ndarray:
    """
    Returns a float32 mask in [0..1] where 1.0 = skin allowed to be smoothed,
    and 0.0 = strictly protected facial features (eyes, eyebrows, lips) and background.
    """
    mask = np.zeros((height, width), dtype=np.float32)
    if not face.detected:
        return mask

    cx = int(round(face.cx * width))
    cy = int(round(face.cy * height))
    rx = max(8, int(round(face.rx * width)))
    ry = max(10, int(round(face.ry * height)))
    cv2.ellipse(mask, (cx, cy), (rx, ry), 0, 0, 360, 1.0, -1)

    # Subtract eyes + eyebrows
    for eye in (face.left_eye, face.right_eye):
        ex = int(round(eye.cx * width))
        ey = int(round(eye.cy * height))
        erx = max(6, int(round(eye.w * width * 0.85)))
        ery = max(5, int(round(eye.h * height * 1.15)))
        cv2.ellipse(mask, (ex, ey), (erx, ery), 0, 0, 360, 0.0, -1)
        # Eyebrow band right above each eye
        brow_y = max(0, ey - int(round(ry * 0.24)))
        cv2.ellipse(mask, (ex, brow_y), (int(round(erx * 1.25)), max(4, int(round(ery * 0.85)))), 0, 0, 360, 0.0, -1)

    # Subtract lips
    lx, ly, lrx, lry = face.lip_box
    cv2.ellipse(
        mask,
        (int(round(lx * width)), int(round(ly * height))),
        (max(6, int(round(lrx * width * 1.2))), max(4, int(round(lry * height * 1.35)))),
        0,
        0,
        360,
        0.0,
        -1,
    )

    ksize = max(5, (min(width, height) // 45) | 1)
    return cv2.GaussianBlur(mask, (ksize, ksize), 0)


def apply_skin_retouch_and_lighting(
    rgb: np.ndarray,
    face: FaceAnalysis,
    skin_slider: int,
    light_slider: int,
    wb_gains: tuple[float, float, float] = (1.0, 1.0, 1.0),
) -> np.ndarray:
    skin_strength = (max(0.0, min(100.0, float(skin_slider))) / 100.0) * MAX_SKIN_STRENGTH
    light_strength = (max(0.0, min(100.0, float(light_slider))) / 100.0) * MAX_LIGHT_STRENGTH
    if skin_strength <= 0.005 and light_strength <= 0.005:
        return rgb

    h, w = rgb.shape[:2]
    work = rgb.astype(np.float32)

    # 1. Frequency-separation skin smoothing with strict eye/eyebrow/lip protection
    if skin_strength > 0.005 and face.detected:
        feature_mask = build_feature_protection_mask(w, h, face)
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        cr = ycrcb[..., 1].astype(np.float32)
        cb = ycrcb[..., 2].astype(np.float32)
        skin_chroma = np.clip(1.0 - np.abs(cr - 152.0) / 28.0, 0.0, 1.0) * np.clip(
            1.0 - np.abs(cb - 106.0) / 28.0, 0.0, 1.0
        )
        skin_mask = (feature_mask * skin_chroma * skin_strength)[..., None]

        # Bilateral low-pass on facial ROI only for speed
        x0 = max(0, int(round((face.cx - face.rx * 1.15) * w)))
        y0 = max(0, int(round((face.cy - face.ry * 1.15) * h)))
        x1 = min(w, int(round((face.cx + face.rx * 1.15) * w)))
        y1 = min(h, int(round((face.cy + face.ry * 1.15) * h)))
        if x1 - x0 > 12 and y1 - y0 > 12:
            roi_u8 = rgb[y0:y1, x0:x1]
            low_freq = cv2.bilateralFilter(roi_u8, d=7, sigmaColor=24, sigmaSpace=7).astype(np.float32)
            roi_f = work[y0:y1, x0:x1]
            high_freq = roi_f - low_freq
            # Keep 78% of natural pore microtexture -> zero plastic look
            recombined = low_freq + high_freq * 0.78
            roi_mask = skin_mask[y0:y1, x0:x1]
            work[y0:y1, x0:x1] = roi_f * (1.0 - roi_mask) + recombined * roi_mask

    # 2. Soft studio fill-light + damped auto white balance + subtle midtone S-curve
    if light_strength > 0.005:
        gains = np.array(
            [
                1.0 + (wb_gains[0] - 1.0) * light_strength * 0.85,
                1.0 + (wb_gains[1] - 1.0) * light_strength * 0.85,
                1.0 + (wb_gains[2] - 1.0) * light_strength * 0.85,
            ],
            dtype=np.float32,
        )
        norm = np.clip(work * gains[None, None, :] / 255.0, 0.0, 1.0)
        luma = 0.299 * norm[..., 0] + 0.587 * norm[..., 1] + 0.114 * norm[..., 2]
        shadow_lift = ((1.0 - luma) ** 2.1) * (light_strength * 0.24)
        lit = np.clip(norm + shadow_lift[..., None], 0.0, 1.0)
        scurve = lit * lit * (3.0 - 2.0 * lit)
        work = (lit * (1.0 - light_strength * 0.16) + scurve * (light_strength * 0.16)) * 255.0

    return np.clip(work, 0, 255).astype(np.uint8)


class FaceAnalyzerEngine:
    """
    468/478-point FaceMesh ONNX analyzer with iris landmarks, EAR blink detection,
    and 3D head pose, plus a deterministic subpixel vision fallback when .onnx is absent.
    """

    def __init__(
        self,
        model_path: Path | str | None = None,
        preferred_provider: str | None = None,
        injected_session: LoadedModelSession | None = None,
    ) -> None:
        self.model = injected_session or create_onnx_session(
            "face_mesh_478",
            model_path=model_path,
            preferred_provider=preferred_provider,
        )
        self._prev: FaceAnalysis = default_face_analysis()
        self._wb: tuple[float, float, float] = (1.0, 1.0, 1.0)

    def estimate_wb_gains(self, rgb: np.ndarray) -> tuple[float, float, float]:
        small = cv2.resize(rgb, (80, 45), interpolation=cv2.INTER_AREA).astype(np.float32)
        means = small.reshape(-1, 3).mean(axis=0)
        avg = float(means.mean())
        if avg < 12.0:
            return self._wb
        raw_r = max(0.90, min(1.14, avg / max(float(means[0]), 1.0)))
        raw_g = max(0.94, min(1.06, avg / max(float(means[1]), 1.0)))
        raw_b = max(0.90, min(1.14, avg / max(float(means[2]), 1.0)))
        self._wb = (
            self._wb[0] * 0.90 + raw_r * 0.10,
            self._wb[1] * 0.90 + raw_g * 0.10,
            self._wb[2] * 0.90 + raw_b * 0.10,
        )
        return self._wb

    def _analyze_with_onnx(self, rgb: np.ndarray) -> FaceAnalysis | None:
        sess = self.model.session
        if not self.model.loaded or sess is None:
            return None
        inp = cv2.resize(rgb, (192, 192), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
        input_name = sess.get_inputs()[0].name
        input_shape = sess.get_inputs()[0].shape
        if len(input_shape) == 4 and input_shape[1] == 3:
            tensor = inp.transpose(2, 0, 1)[None, ...]
        else:
            tensor = inp[None, ...]

        outputs = sess.run(None, {input_name: tensor})
        pts = np.asarray(outputs[0], dtype=np.float32).reshape(-1, 3)
        if pts.shape[0] < 468:
            return None

        # Normalize coordinates if model returned 0..192 pixel scale
        scale = 192.0 if float(pts[:, :2].max()) > 2.0 else 1.0
        xy = pts[:, :2] / scale
        conf = float(np.squeeze(outputs[1])) if len(outputs) > 1 else 0.92
        if conf < 0.30:
            return default_face_analysis()

        min_xy = xy.min(axis=0)
        max_xy = xy.max(axis=0)
        cx = float((min_xy[0] + max_xy[0]) * 0.5)
        cy = float((min_xy[1] + max_xy[1]) * 0.5)
        rx = max(0.06, float((max_xy[0] - min_xy[0]) * 0.5))
        ry = max(0.08, float((max_xy[1] - min_xy[1]) * 0.5))

        # Key MediaPipe 468/478 indices
        l_outer, l_inner, l_top, l_bot = xy[33], xy[133], xy[159], xy[145]
        r_inner, r_outer, r_top, r_bot = xy[362], xy[263], xy[386], xy[374]
        nose = xy[1]

        def build_eye(outer: np.ndarray, inner: np.ndarray, top: np.ndarray, bot: np.ndarray, iris_idx: int | None) -> EyeRegion:
            ecx = float((outer[0] + inner[0]) * 0.5)
            ecy = float((top[1] + bot[1]) * 0.5)
            ew = max(0.02, float(np.linalg.norm(inner - outer)))
            eh = max(0.004, float(np.linalg.norm(bot - top)))
            ear = eh / max(ew, 1e-4)
            openness = max(0.0, min(1.0, (ear - 0.11) / 0.18))
            if iris_idx is not None and pts.shape[0] >= 478:
                ix, iy = float(xy[iris_idx][0]), float(xy[iris_idx][1])
            else:
                ix, iy = ecx, ecy
            return EyeRegion(cx=ecx, cy=ecy, w=ew, h=max(0.025, eh * 1.6), iris_x=ix, iris_y=iy, openness=openness)

        left_eye = build_eye(l_outer, l_inner, l_top, l_bot, 468 if pts.shape[0] >= 478 else None)
        right_eye = build_eye(r_inner, r_outer, r_top, r_bot, 473 if pts.shape[0] >= 478 else None)
        eye_mid_x = (left_eye.cx + right_eye.cx) * 0.5
        eye_line_y = (left_eye.cy + right_eye.cy) * 0.5
        inter_eye = max(0.04, abs(right_eye.cx - left_eye.cx))

        yaw_deg = max(-45.0, min(45.0, ((float(nose[0]) - eye_mid_x) / inter_eye) * 55.0))
        pitch_deg = max(-35.0, min(35.0, (((float(nose[1]) - eye_line_y) / max(ry, 0.08)) - 0.36) * 60.0))
        roll_deg = math.degrees(math.atan2(right_eye.cy - left_eye.cy, max(1e-4, right_eye.cx - left_eye.cx)))

        lip_top, lip_bot, lip_l, lip_r = xy[13], xy[14], xy[61], xy[291]
        lip_cx = float((lip_l[0] + lip_r[0]) * 0.5)
        lip_cy = float((lip_top[1] + lip_bot[1]) * 0.5)
        lip_rx = max(0.025, float(abs(lip_r[0] - lip_l[0]) * 0.55))
        lip_ry = max(0.015, float(abs(lip_bot[1] - lip_top[1]) * 0.8 + 0.015))

        return FaceAnalysis(
            detected=True,
            cx=cx,
            cy=cy,
            rx=rx,
            ry=ry,
            eye_line_y=eye_line_y,
            left_eye=left_eye,
            right_eye=right_eye,
            lip_box=(lip_cx, lip_cy, lip_rx, lip_ry),
            yaw_deg=yaw_deg,
            pitch_deg=pitch_deg,
            roll_deg=roll_deg,
            occluded=False,
            confidence=conf,
        )

    def _analyze_fallback(self, rgb: np.ndarray) -> FaceAnalysis:
        aw, ah = 320, 180
        small = cv2.resize(rgb, (aw, ah), interpolation=cv2.INTER_AREA)
        ycrcb = cv2.cvtColor(small, cv2.COLOR_RGB2YCrCb)
        y_ch, cr_ch, cb_ch = ycrcb[..., 0], ycrcb[..., 1], ycrcb[..., 2]
        skin = ((y_ch > 40) & (cr_ch > 133) & (cr_ch < 177) & (cb_ch > 77) & (cb_ch < 128)).astype(np.uint8)

        ys, xs = np.nonzero(skin)
        if len(xs) < 60:
            return default_face_analysis()

        x_p10, x_p90 = float(np.percentile(xs, 10)), float(np.percentile(xs, 90))
        y_p10, y_p90 = float(np.percentile(ys, 10)), float(np.percentile(ys, 90))
        cx = ((x_p10 + x_p90) * 0.5) / aw
        cy = ((y_p10 + y_p90) * 0.5) / ah
        rx = max(0.07, min(0.26, ((x_p90 - x_p10) * 0.62) / aw))
        ry = max(0.11, min(0.36, ((y_p90 - y_p10) * 0.62) / ah))

        eye_line_y = max(0.08, min(0.88, cy - ry * 0.18))
        eye_dx = rx * 0.42
        ew = max(0.04, rx * 0.48)
        eh = max(0.03, ry * 0.18)

        def inspect_eye_roi(ecx: float, ecy: float) -> tuple[EyeRegion, bool]:
            x0 = max(0, int(round((ecx - ew * 0.55) * aw)))
            x1 = min(aw, int(round((ecx + ew * 0.55) * aw)))
            y0 = max(0, int(round((ecy - eh * 0.65) * ah)))
            y1 = min(ah, int(round((ecy + eh * 0.65) * ah)))
            if x1 - x0 < 6 or y1 - y0 < 4:
                return EyeRegion(ecx, ecy, ew, eh, ecx, ecy, 0.0), False

            roi = small[y0:y1, x0:x1].astype(np.float32)
            luma = 0.299 * roi[..., 0] + 0.587 * roi[..., 1] + 0.114 * roi[..., 2]
            bright_frac = float((luma > 205.0).mean())
            dark_mask = (luma < 82.0)
            dark_frac = float(dark_mask.mean())

            # Sclera + iris contrast distinguishes open eye vs closed/blink vs flat skin occlusion
            has_eye_structure = bright_frac > 0.03 or dark_frac > 0.03
            openness = max(0.0, min(1.0, bright_frac * 6.5))
            if openness < 0.22 and dark_frac < 0.08:
                openness = 0.10

            if np.any(dark_mask):
                weights = np.clip(88.0 - luma, 0.0, 88.0) * dark_mask
                w_sum = float(weights.sum())
                if w_sum > 1.0:
                    gy, gx = np.meshgrid(
                        np.arange(luma.shape[0], dtype=np.float32),
                        np.arange(luma.shape[1], dtype=np.float32),
                        indexing="ij",
                    )
                    ix = (x0 + float((gx * weights).sum()) / w_sum) / aw
                    iy = (y0 + float((gy * weights).sum()) / w_sum) / ah
                else:
                    ix, iy = ecx, ecy
            else:
                ix, iy = ecx, ecy

            return EyeRegion(ecx, ecy, ew, eh, ix, iy, openness), has_eye_structure

        left_eye, left_ok = inspect_eye_roi(cx - eye_dx, eye_line_y)
        right_eye, right_ok = inspect_eye_roi(cx + eye_dx, eye_line_y)

        # If neither eye shows sclera OR dark lashes/brow contrast (pure flat skin covering eyes), mark occluded
        occluded = not (left_ok or right_ok)
        yaw_deg = max(-35.0, min(35.0, (cx - 0.50) * 45.0))
        pitch_deg = max(-25.0, min(25.0, (cy - 0.46) * 40.0))

        return FaceAnalysis(
            detected=True,
            cx=cx,
            cy=cy,
            rx=rx,
            ry=ry,
            eye_line_y=eye_line_y,
            left_eye=left_eye,
            right_eye=right_eye,
            lip_box=(cx, min(0.95, cy + ry * 0.46), rx * 0.36, ry * 0.10),
            yaw_deg=yaw_deg,
            pitch_deg=pitch_deg,
            roll_deg=0.0,
            occluded=occluded,
            confidence=0.88,
        )

    def analyze(self, rgb: np.ndarray) -> FaceAnalysis:
        try:
            onnx_res = self._analyze_with_onnx(rgb)
        except Exception:
            onnx_res = None
        current = onnx_res if onnx_res is not None else self._analyze_fallback(rgb)
        self._prev = current
        return current
