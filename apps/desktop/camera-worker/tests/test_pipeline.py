from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

WORKER_DIR = Path(__file__).resolve().parent.parent
if str(WORKER_DIR) not in sys.path:
    sys.path.insert(0, str(WORKER_DIR))

from capture import SyntheticFrameSource, SyntheticPortraitConfig, is_virtual_loopback_input, preferred_cv_backends  # noqa: E402
from download_models import check_models_status, verify_model_sha256  # noqa: E402
from face_fx import (  # noqa: E402
    DeadbandAutoFramer,
    FaceAnalyzerEngine,
    apply_eye_contact,
    apply_skin_retouch_and_lighting,
    build_feature_protection_mask,
    compute_eye_contact_guard,
    default_face_analysis,
)
from main import Stage1CameraPipeline, run_worker_loop  # noqa: E402
from matting import (  # noqa: E402
    BackgroundConfig,
    VideoMattingEngine,
    build_studio_preset_rgb,
    load_and_fit_background_image,
    normalize_background_config,
)
from protocol import (  # noqa: E402
    FRAME_PACKET_HEADER_LEN,
    FRAME_PACKET_MAGIC,
    TELEMETRY_PREFIX,
    pack_rpkf_rgba_packet,
    parse_control_line,
    parse_pipeline_settings,
    unpack_rpkf_header,
)
from providers import LoadedModelSession, create_onnx_session, select_execution_providers  # noqa: E402


class FakeRvmSession:
    """Simulates RVM ONNX session propagating recurrent states r1i..r4i."""

    def __init__(self) -> None:
        self.calls = 0
        self.last_rec_sums: list[float] = []

    def run(self, _out_names: object, feeds: dict[str, np.ndarray]) -> tuple[np.ndarray, ...]:
        self.calls += 1
        src = feeds["src"]
        _, _, h, w = src.shape
        self.last_rec_sums.append(float(sum(feeds[k].sum() for k in ("r1i", "r2i", "r3i", "r4i"))))
        yy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
        xx = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
        dist = np.sqrt(((xx - 0.5) / 0.20) ** 2 + ((yy - 0.5) / 0.30) ** 2)
        pha = np.clip(1.2 - dist, 0.0, 1.0)[None, None, ...]
        next_r = np.full((1, 2, 4, 4), float(self.calls), dtype=np.float32)
        return src, pha, next_r, next_r, next_r, next_r


class FakeFaceMeshInput:
    name = "input"
    shape = [1, 3, 192, 192]


class FakeFaceMeshSession:
    """Simulates 478-point FaceMesh + Iris ONNX session."""

    def get_inputs(self) -> list[FakeFaceMeshInput]:
        return [FakeFaceMeshInput()]

    def run(self, _out_names: object, _feeds: dict[str, np.ndarray]) -> list[np.ndarray]:
        pts = np.zeros((478, 3), dtype=np.float32)
        pts[:, 0] = 0.50
        pts[:, 1] = 0.46
        pts[0, :2] = [0.38, 0.26]
        pts[10, :2] = [0.62, 0.68]
        # Left eye
        pts[33, :2] = [0.41, 0.38]
        pts[133, :2] = [0.47, 0.38]
        pts[159, :2] = [0.44, 0.365]
        pts[145, :2] = [0.44, 0.395]
        pts[468, :2] = [0.455, 0.385]  # Off-center left iris
        # Right eye
        pts[362, :2] = [0.53, 0.38]
        pts[263, :2] = [0.59, 0.38]
        pts[386, :2] = [0.56, 0.365]
        pts[374, :2] = [0.56, 0.395]
        pts[473, :2] = [0.575, 0.385]  # Off-center right iris
        # Nose & lips
        pts[1, :2] = [0.50, 0.46]
        pts[13, :2] = [0.50, 0.55]
        pts[14, :2] = [0.50, 0.57]
        pts[61, :2] = [0.46, 0.56]
        pts[291, :2] = [0.54, 0.56]
        return [pts, np.array([0.96], dtype=np.float32)]


class TestCameraWorkerStage1(unittest.TestCase):
    def test_provider_priority_cuda_directml_coreml_cpu(self) -> None:
        sel_cuda = select_execution_providers(
            available=["CPUExecutionProvider", "DmlExecutionProvider", "CUDAExecutionProvider"]
        )
        self.assertEqual(sel_cuda.active_provider, "cuda")
        self.assertEqual(
            sel_cuda.ort_providers,
            ["CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"],
        )

        sel_dml = select_execution_providers(available=["CPUExecutionProvider", "DmlExecutionProvider"])
        self.assertEqual(sel_dml.active_provider, "directml")

        sel_coreml = select_execution_providers(available=["CoreMLExecutionProvider", "CPUExecutionProvider"])
        self.assertEqual(sel_coreml.active_provider, "coreml")

        sel_cpu = select_execution_providers(preferred="cpu", available=["CUDAExecutionProvider", "CPUExecutionProvider"])
        self.assertEqual(sel_cpu.active_provider, "cpu")
        self.assertEqual(sel_cpu.ort_providers[0], "CPUExecutionProvider")

        missing_sess = create_onnx_session("rvm_mobilenetv3", model_path="/nonexistent/rvm.onnx")
        self.assertFalse(missing_sess.loaded)
        self.assertEqual(missing_sess.fallback_reason, "model_file_missing")

    def test_capture_backends_and_virtual_feedback_loop_guard(self) -> None:
        self.assertTrue(is_virtual_loopback_input(0, "HD USB Camera"))
        self.assertTrue(is_virtual_loopback_input(0, "OBS Virtual Camera"))
        self.assertFalse(is_virtual_loopback_input(99, "Logitech BRIO 4K"))
        self.assertGreaterEqual(len(preferred_cv_backends("linux")), 1)
        self.assertGreaterEqual(len(preferred_cv_backends("win32")), 2)
        self.assertGreaterEqual(len(preferred_cv_backends("darwin")), 1)

    def test_rvm_recurrent_states_and_four_background_modes(self) -> None:
        source = SyntheticFrameSource(SyntheticPortraitConfig(width=640, height=360, animate=False))
        frame = source.read_rgb()

        # 1. RVM ONNX recurrent states r1i..r4i propagate across frames and reset on resolution change
        fake_rvm = FakeRvmSession()
        rvm_engine = VideoMattingEngine(
            injected_session=LoadedModelSession(
                name="rvm_mobilenetv3",
                session=fake_rvm,
                loaded=True,
                active_provider="cpu",
                model_path="rvm_mobilenetv3.onnx",
            )
        )
        _ = rvm_engine.estimate_alpha(frame)
        _ = rvm_engine.estimate_alpha(frame)
        self.assertEqual(fake_rvm.calls, 2)
        self.assertEqual(fake_rvm.last_rec_sums[0], 0.0)
        self.assertGreater(fake_rvm.last_rec_sums[1], 0.0)

        smaller = cv2.resize(frame, (320, 180))
        _ = rvm_engine.estimate_alpha(smaller)
        self.assertEqual(fake_rvm.last_rec_sums[2], 0.0)  # Reset cleanly on shape change

        # 2. Fallback matting + all 4 background modes (none, blur, 3 presets, custom image)
        fallback_engine = VideoMattingEngine(model_path="/nonexistent/rvm.onnx")

        comp_none, alpha_none = fallback_engine.composite(frame, BackgroundConfig(mode="none"))
        self.assertIsNone(alpha_none)
        np.testing.assert_array_equal(comp_none, frame)

        comp_blur, alpha_blur = fallback_engine.composite(frame, BackgroundConfig(mode="blur", blur_strength=75))
        self.assertIsNotNone(alpha_blur)
        self.assertEqual(comp_blur.shape, frame.shape)
        # Background shelf lines (:120, :120) are visibly defocused by bokeh blur
        self.assertGreater(
            float(np.abs(comp_blur[:120, :120].astype(float) - frame[:120, :120].astype(float)).mean()),
            0.8,
        )

        for preset in ("studio_slate", "warm_office", "nordic_light"):
            preset_bg = build_studio_preset_rgb(preset, 320, 180)
            self.assertEqual(preset_bg.shape, (180, 320, 3))
            comp_preset, _ = fallback_engine.composite(
                frame, BackgroundConfig(mode="preset", preset_id=preset)
            )
            self.assertEqual(comp_preset.shape, frame.shape)

        with tempfile.TemporaryDirectory() as tmpdir:
            custom_path = Path(tmpdir) / "custom_bg.png"
            green_bg = np.zeros((240, 320, 3), dtype=np.uint8)
            green_bg[..., 1] = 210  # Pure green in BGR/RGB
            cv2.imwrite(str(custom_path), green_bg)

            comp_img, _ = fallback_engine.composite(
                frame, BackgroundConfig(mode="image", image_path=str(custom_path))
            )
            # Top-left corner (background) should now be dominated by green channel
            self.assertGreater(float(comp_img[5, 5, 1]), 170.0)

    def test_facemesh_onnx_eye_contact_guards_deadband_and_feature_protected_retouch(self) -> None:
        source = SyntheticFrameSource(
            SyntheticPortraitConfig(width=640, height=360, pupil_offset_x=0.35, head_shift_x=0.10, animate=False)
        )
        frame = source.read_rgb()

        # 1. FaceMesh 478 ONNX session analysis
        onnx_face_engine = FaceAnalyzerEngine(
            injected_session=LoadedModelSession(
                name="face_mesh_478",
                session=FakeFaceMeshSession(),
                loaded=True,
                active_provider="cpu",
                model_path="face_mesh_478.onnx",
            )
        )
        analyzed_onnx = onnx_face_engine.analyze(frame)
        self.assertTrue(analyzed_onnx.detected)
        self.assertGreater(analyzed_onnx.left_eye.iris_x, analyzed_onnx.left_eye.cx)

        # 2. Fallback subpixel vision analyzer + blink detection
        fallback_face_engine = FaceAnalyzerEngine(model_path="/nonexistent/face_mesh.onnx")
        open_face = fallback_face_engine.analyze(frame)
        self.assertTrue(open_face.detected)
        self.assertFalse(open_face.occluded)
        self.assertGreater(open_face.left_eye.openness, 0.35)

        blink_frame = SyntheticFrameSource(
            SyntheticPortraitConfig(width=640, height=360, blink=True, animate=False)
        ).read_rgb()
        blink_face = fallback_face_engine.analyze(blink_frame)
        strength_blink, reason_blink = compute_eye_contact_guard(blink_face, enabled=True)
        self.assertEqual(strength_blink, 0.0)
        self.assertEqual(reason_blink, "blink")

        # Turn > 28 deg and occlusion guards
        turned_face = default_face_analysis()
        turned_face.detected = True
        turned_face.confidence = 0.9
        turned_face.yaw_deg = 31.0
        self.assertEqual(compute_eye_contact_guard(turned_face, enabled=True), (0.0, "head-turn"))

        # Active Eye Contact shifts iris and preserves bright corneal glint
        redirected_rgb, outcome = apply_eye_contact(frame, analyzed_onnx, enabled=True)
        self.assertTrue(outcome.applied)
        self.assertEqual(outcome.guard_reason, "active")
        self.assertEqual(redirected_rgb.shape, frame.shape)

        # 3. Deadband AutoFramer ignores tiny jitter and smoothly eases real shifts
        framer = DeadbandAutoFramer(deadband_x=0.032, deadband_y=0.028)
        tiny = default_face_analysis()
        tiny.detected = True
        tiny.confidence = 0.92
        tiny.cx = 0.505
        tiny.ry = 0.21
        tiny.eye_line_y = 0.365
        t_tiny = framer.update(tiny, strength_slider=70)
        self.assertAlmostEqual(t_tiny.offset_x, 0.0, places=4)

        t_large = framer.update(open_face, strength_slider=85)
        self.assertGreater(abs(t_large.offset_x), 0.0)
        self.assertLess(abs(t_large.offset_x), 0.04)  # Smoothly damped, never instant jump

        # 4. Feature protection mask strictly excludes eyes, eyebrows, and lips (= 0.0)
        prot_mask = build_feature_protection_mask(640, 360, analyzed_onnx)
        lx_px = int(round(analyzed_onnx.left_eye.cx * 640))
        ly_px = int(round(analyzed_onnx.left_eye.cy * 360))
        lip_x_px = int(round(analyzed_onnx.lip_box[0] * 640))
        lip_y_px = int(round(analyzed_onnx.lip_box[1] * 360))
        cheek_x_px = int(round((analyzed_onnx.cx - analyzed_onnx.rx * 0.45) * 640))
        cheek_y_px = int(round((analyzed_onnx.cy + analyzed_onnx.ry * 0.12) * 360))

        self.assertLess(float(prot_mask[ly_px, lx_px]), 0.05)
        self.assertLess(float(prot_mask[lip_y_px, lip_x_px]), 0.05)
        self.assertGreater(float(prot_mask[cheek_y_px, cheek_x_px]), 0.65)

        retouched = apply_skin_retouch_and_lighting(frame, open_face, skin_slider=75, light_slider=60)
        self.assertEqual(retouched.shape, frame.shape)

    def test_protocol_rpkf_worker_loop_and_offline_model_sha256_verification(self) -> None:
        # 1. RPKF packet matches Rust 16-byte header contract (0x52504B46)
        raw_rgba = bytes([120] * (4 * 2 * 4))
        pkt = pack_rpkf_rgba_packet(raw_rgba, 4, 2)
        self.assertEqual(len(pkt), FRAME_PACKET_HEADER_LEN + len(raw_rgba))
        self.assertEqual(int.from_bytes(pkt[:4], "little"), FRAME_PACKET_MAGIC)
        self.assertEqual(unpack_rpkf_header(pkt[:16]), (4, 2, 0))

        # 2. Full worker loop processes 720p frames, dynamic JSON-lines configure, and RPKT telemetry
        capture = SyntheticFrameSource(SyntheticPortraitConfig(width=1280, height=720))
        pipeline = Stage1CameraPipeline(models_dir=Path("/nonexistent"))
        initial = parse_pipeline_settings(
            {
                "skin": 40,
                "light": 45,
                "autoFraming": 60,
                "eyeContact": True,
                "backgroundMode": "preset",
                "backgroundPreset": "warm_office",
            }
        )
        self.assertEqual(normalize_background_config({"backgroundBlur": True}).mode, "blur")

        control_stream = io.StringIO(
            json.dumps({"op": "ping", "id": "p1"})
            + "\n"
            + json.dumps(
                {
                    "op": "configure",
                    "settings": {"skin": 50, "backgroundMode": "blur", "backgroundBlurStrength": 65, "eyeContact": True},
                }
            )
            + "\n"
        )
        frame_out = io.BytesIO()
        telemetry_out = io.StringIO()

        rc = run_worker_loop(
            capture=capture,
            pipeline=pipeline,
            initial_settings=initial,
            frame_out=frame_out,
            telemetry_out=telemetry_out,
            control_in=control_stream,
            width=1280,
            height=720,
            fps=60,
            max_frames=3,
        )
        self.assertEqual(rc, 0)

        expected_frame_bytes = (FRAME_PACKET_HEADER_LEN + 1280 * 720 * 4) * 3
        self.assertEqual(len(frame_out.getvalue()), expected_frame_bytes)

        telemetry_lines = [
            json.loads(line[len(TELEMETRY_PREFIX) :])
            for line in telemetry_out.getvalue().splitlines()
            if line.startswith(TELEMETRY_PREFIX)
        ]
        event_types = {entry["type"] for entry in telemetry_lines}
        self.assertIn("ready", event_types)
        self.assertIn("telemetry", event_types)
        self.assertIsNotNone(parse_control_line('{"op":"shutdown"}'))

        # 3. Offline SHA-256 verification without network calls
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = Path(tmpdir)
            sample_model = tmp_path / "rvm_mobilenetv3.onnx"
            payload = b"dummy-onnx-bytes"
            sample_model.write_bytes(payload)
            good_sha = hashlib.sha256(payload).hexdigest()

            self.assertTrue(verify_model_sha256(sample_model, good_sha))
            self.assertFalse(verify_model_sha256(sample_model, "0" * 64))
            status = check_models_status(models_dir=tmp_path)
            self.assertTrue(status["rvm_mobilenetv3"]["present"])
            self.assertFalse(status["rvm_mobilenetv3"]["verified"])

    def test_security_partial_merge_runtime_fallback_and_eof_shutdown(self) -> None:
        # 1. Partial configure merge preserves existing sliders, eye_contact, and maps "dml" -> "directml"
        base = parse_pipeline_settings(
            {
                "skin": 72,
                "light": 64,
                "autoFraming": 80,
                "eyeContact": True,
                "preferredProvider": "dml",
                "backgroundMode": "preset",
                "backgroundPreset": "warm_office",
            }
        )
        self.assertEqual(base.preferred_provider, "directml")
        merged = parse_pipeline_settings(
            {"backgroundMode": "image", "backgroundImagePath": "/tmp/example.png"},
            base=base,
        )
        self.assertEqual(merged.skin, 72)
        self.assertEqual(merged.light, 64)
        self.assertEqual(merged.auto_framing, 80)
        self.assertTrue(merged.eye_contact)
        self.assertEqual(merged.background.mode, "image")
        self.assertEqual(merged.background.preset_id, "warm_office")

        # 2. Path traversal, symlink, and out-of-allowed-dir rejection in load_and_fit_background_image
        with tempfile.TemporaryDirectory() as allowed_dir, tempfile.TemporaryDirectory() as outside_dir:
            allowed_img = Path(allowed_dir) / "ok.png"
            outside_img = Path(outside_dir) / "secret.png"
            sample = np.full((64, 64, 3), 140, dtype=np.uint8)
            cv2.imwrite(str(allowed_img), sample)
            cv2.imwrite(str(outside_img), sample)
            symlink_img = Path(allowed_dir) / "link.png"
            symlink_img.symlink_to(outside_img)

            prev_env = os.environ.get("REPLIKA_CAMERA_BG_DIR")
            os.environ["REPLIKA_CAMERA_BG_DIR"] = allowed_dir
            try:
                ok_rgb = load_and_fit_background_image(str(allowed_img), 64, 64)
                self.assertEqual(ok_rgb.shape, (64, 64, 3))
                with self.assertRaises(ValueError):
                    load_and_fit_background_image(str(outside_img), 64, 64)
                with self.assertRaises(ValueError):
                    load_and_fit_background_image(str(symlink_img), 64, 64)
                with self.assertRaises(ValueError):
                    load_and_fit_background_image(f"{allowed_dir}/../{Path(outside_dir).name}/secret.png", 64, 64)
            finally:
                if prev_env is None:
                    os.environ.pop("REPLIKA_CAMERA_BG_DIR", None)
                else:
                    os.environ["REPLIKA_CAMERA_BG_DIR"] = prev_env

        # 3. Failing RVM ONNX inference and unreadable background image fall back cleanly without crash
        class BrokenRvmSession:
            def run(self, _out: object, _feeds: object) -> tuple[np.ndarray, ...]:
                raise RuntimeError("Simulated CUDA OOM")

        frame = SyntheticFrameSource(SyntheticPortraitConfig(width=320, height=180, animate=False)).read_rgb()
        broken_engine = VideoMattingEngine(
            injected_session=LoadedModelSession(
                name="rvm_mobilenetv3",
                session=BrokenRvmSession(),
                loaded=True,
                active_provider="cuda",
                model_path="rvm_mobilenetv3.onnx",
            )
        )
        comp, alpha = broken_engine.composite(
            frame,
            BackgroundConfig(mode="image", image_path="/nonexistent/corrupt.png"),
        )
        self.assertIsNotNone(alpha)
        self.assertEqual(comp.shape, frame.shape)
        self.assertFalse(broken_engine.model.loaded)

        # 4. EOF on control_in terminates run_worker_loop cleanly even when max_frames is None
        capture = SyntheticFrameSource(SyntheticPortraitConfig(width=160, height=90))
        pipeline = Stage1CameraPipeline(models_dir=Path("/nonexistent"))
        eof_rc = run_worker_loop(
            capture=capture,
            pipeline=pipeline,
            initial_settings=base,
            frame_out=io.BytesIO(),
            telemetry_out=io.StringIO(),
            control_in=io.StringIO(""),
            width=160,
            height=90,
            fps=60,
            max_frames=None,
        )
        self.assertEqual(eof_rc, 0)

        # 5. "dml" provider alias resolves to DmlExecutionProvider
        sel_alias = select_execution_providers(
            preferred="dml",
            available=["CPUExecutionProvider", "DmlExecutionProvider"],
        )
        self.assertEqual(sel_alias.active_provider, "directml")

        # 6. Clearing backgroundImagePath with "" drops RAM cache so deleted photo never resurrects
        with tempfile.TemporaryDirectory() as bg_dir:
            bg_img = Path(bg_dir) / "green.png"
            green = np.zeros((180, 320, 3), dtype=np.uint8)
            green[..., 1] = 220
            cv2.imwrite(str(bg_img), green)

            matte = VideoMattingEngine(model_path="/nonexistent/rvm.onnx")
            with_img = parse_pipeline_settings(
                {"backgroundMode": "image", "backgroundImagePath": str(bg_img)},
                base=base,
            )
            comp_green, _ = matte.composite(frame, with_img.background)
            self.assertGreater(float(comp_green[4, 4, 1]), 170.0)
            self.assertIsNotNone(matte._custom_image_cache)

            cleared = parse_pipeline_settings({"backgroundImagePath": ""}, base=with_img)
            self.assertIsNone(cleared.background.image_path)
            comp_cleared, _ = matte.composite(frame, cleared.background)
            self.assertIsNone(matte._custom_image_cache)
            # Corner should now reflect studio_slate fallback (dark blue-slate, not bright green)
            self.assertLess(float(comp_cleared[4, 4, 1]), 120.0)


if __name__ == "__main__":
    unittest.main()
