from __future__ import annotations

import argparse
import os
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO, TextIO

import cv2
import numpy as np

if __package__ in (None, ""):  # pragma: no cover
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from capture import FrameCaptureSource, NativeCameraCapture, SyntheticFrameSource, SyntheticPortraitConfig  # type: ignore[no-redef]
    from face_fx import (  # type: ignore[no-redef]
        DeadbandAutoFramer,
        FaceAnalyzerEngine,
        apply_crop_transform,
        apply_eye_contact,
        apply_skin_retouch_and_lighting,
    )
    from matting import VideoMattingEngine  # type: ignore[no-redef]
    from protocol import (  # type: ignore[no-redef]
        WorkerPipelineSettings,
        format_telemetry_line,
        pack_rpkf_rgba_packet,
        parse_control_line,
        parse_pipeline_settings,
    )
    from providers import default_models_dir  # type: ignore[no-redef]
else:
    from .capture import FrameCaptureSource, NativeCameraCapture, SyntheticFrameSource, SyntheticPortraitConfig
    from .face_fx import (
        DeadbandAutoFramer,
        FaceAnalyzerEngine,
        apply_crop_transform,
        apply_eye_contact,
        apply_skin_retouch_and_lighting,
    )
    from .matting import VideoMattingEngine
    from .protocol import (
        WorkerPipelineSettings,
        format_telemetry_line,
        pack_rpkf_rgba_packet,
        parse_control_line,
        parse_pipeline_settings,
    )
    from .providers import default_models_dir


class Stage1CameraPipeline:
    """
    Unified Stage 1 high-quality video processor:
      1. FaceMesh ONNX (or subpixel vision fallback) + damped white balance
      2. Smooth deadband auto-framing (rule of thirds)
      3. RVM video matting + background replacement (none / bokeh blur / 3 studio presets / custom image)
      4. Frequency-separation skin retouch (strictly protecting eyes, eyebrows & lips) + soft fill-light
      5. Iris-guided Eye Contact with anti-uncanny blink / yaw / pitch / occlusion guards
    """

    def __init__(
        self,
        models_dir: Path | None = None,
        preferred_provider: str | None = "auto",
        matting_engine: VideoMattingEngine | None = None,
        face_engine: FaceAnalyzerEngine | None = None,
    ) -> None:
        mdir = models_dir or default_models_dir()
        self.matting = matting_engine or VideoMattingEngine(
            model_path=mdir / "rvm_mobilenetv3.onnx",
            preferred_provider=preferred_provider,
        )
        self.face_analyzer = face_engine or FaceAnalyzerEngine(
            model_path=mdir / "face_mesh_478.onnx",
            preferred_provider=preferred_provider,
        )
        self.auto_framer = DeadbandAutoFramer()
        self._last_eye_guard = "disabled"

    @property
    def active_provider(self) -> str:
        if self.matting.model.loaded:
            return self.matting.model.active_provider
        if self.face_analyzer.model.loaded:
            return self.face_analyzer.model.active_provider
        return self.matting.model.active_provider

    @property
    def models_loaded(self) -> dict[str, bool]:
        return {
            "rvm": self.matting.model.loaded,
            "faceMesh": self.face_analyzer.model.loaded,
        }

    def process_rgb_frame(
        self,
        rgb: np.ndarray,
        settings: WorkerPipelineSettings,
        dt_sec: float = 1.0 / 30.0,
    ) -> tuple[np.ndarray, str]:
        face_raw = self.face_analyzer.analyze(rgb)
        wb_gains = self.face_analyzer.estimate_wb_gains(rgb)

        transform = self.auto_framer.update(face_raw, settings.auto_framing, dt_sec=dt_sec)
        framed_rgb, face = apply_crop_transform(rgb, transform, face_raw)

        face_hint = (face.cx, face.cy, face.rx, face.ry) if face.detected else None
        composited_rgb, _alpha = self.matting.composite(framed_rgb, settings.background, face_hint=face_hint)

        retouched_rgb = apply_skin_retouch_and_lighting(
            composited_rgb,
            face,
            skin_slider=settings.skin,
            light_slider=settings.light,
            wb_gains=wb_gains,
        )

        final_rgb, eye_outcome = apply_eye_contact(retouched_rgb, face, enabled=settings.eye_contact)
        self._last_eye_guard = eye_outcome.guard_reason
        return final_rgb, eye_outcome.guard_reason


def run_worker_loop(
    capture: FrameCaptureSource,
    pipeline: Stage1CameraPipeline,
    initial_settings: WorkerPipelineSettings,
    frame_out: BinaryIO,
    telemetry_out: TextIO,
    control_in: TextIO | None,
    width: int = 1280,
    height: int = 720,
    fps: int = 30,
    max_frames: int | None = None,
    stop_event: threading.Event | None = None,
) -> int:
    lock = threading.Lock()
    telemetry_lock = threading.Lock()
    state = {"settings": initial_settings, "stop": False}

    def emit_telemetry(payload: dict[str, Any]) -> None:
        line = format_telemetry_line(payload)
        with telemetry_lock:
            try:
                telemetry_out.write(line)
                telemetry_out.flush()
            except OSError:
                pass

    def control_reader() -> None:
        if control_in is None:
            return
        try:
            for raw_line in control_in:
                try:
                    cmd = parse_control_line(raw_line)
                except Exception:
                    continue
                if cmd is None:
                    continue
                op = cmd.get("op")
                if op == "shutdown":
                    with lock:
                        state["stop"] = True
                    return
                elif op == "configure":
                    with lock:
                        current = state["settings"]
                        state["settings"] = parse_pipeline_settings(cmd.get("settings"), base=current)
                elif op == "ping":
                    emit_telemetry(
                        {
                            "type": "pong",
                            "id": cmd.get("id"),
                            "executionProvider": pipeline.active_provider,
                            "modelsLoaded": pipeline.models_loaded,
                        }
                    )
        finally:
            # Parent closed stdin (EOF): exit cleanly in long-running service mode.
            if max_frames is None:
                with lock:
                    state["stop"] = True

    reader_thread: threading.Thread | None = None
    if control_in is not None:
        reader_thread = threading.Thread(target=control_reader, name="camera-worker-ctrl", daemon=True)
        reader_thread.start()

    emit_telemetry(
        {
            "type": "ready",
            "width": width,
            "height": height,
            "fps": fps,
            "executionProvider": pipeline.active_provider,
            "modelsLoaded": pipeline.models_loaded,
        }
    )

    frame_interval = 1.0 / max(5, min(60, fps))
    smoothed_ms = 0.0
    smoothed_fps = float(fps)
    last_tick = time.monotonic()
    last_telemetry_at = last_tick
    frames_sent = 0

    try:
        while True:
            if stop_event is not None and stop_event.is_set():
                break
            with lock:
                if state["stop"]:
                    break
                current_settings = state["settings"]

            tick_start = time.monotonic()
            dt = max(0.001, tick_start - last_tick)
            last_tick = tick_start

            rgb = capture.read_rgb()
            if rgb is None:
                time.sleep(0.01)
                continue

            if rgb.shape[1] != width or rgb.shape[0] != height:
                rgb = cv2.resize(rgb, (width, height), interpolation=cv2.INTER_LINEAR)

            t0 = time.perf_counter()
            processed_rgb, eye_guard = pipeline.process_rgb_frame(rgb, current_settings, dt_sec=dt)
            rgba = cv2.cvtColor(processed_rgb, cv2.COLOR_RGB2RGBA)
            proc_ms = (time.perf_counter() - t0) * 1000.0

            smoothed_ms = proc_ms if smoothed_ms == 0.0 else (smoothed_ms * 0.85 + proc_ms * 0.15)
            inst_fps = 1.0 / dt if dt > 0.001 else float(fps)
            smoothed_fps = smoothed_fps * 0.85 + min(float(fps) * 1.2, inst_fps) * 0.15

            packet = pack_rpkf_rgba_packet(memoryview(rgba), width, height)
            try:
                frame_out.write(packet)
                frame_out.flush()
            except BrokenPipeError:
                break

            frames_sent += 1
            now = time.monotonic()
            if now - last_telemetry_at >= 0.5 or frames_sent == 1:
                last_telemetry_at = now
                emit_telemetry(
                    {
                        "type": "telemetry",
                        "fps": round(smoothed_fps, 1),
                        "latencyMs": round(smoothed_ms, 2),
                        "framesSent": frames_sent,
                        "executionProvider": pipeline.active_provider,
                        "modelsLoaded": pipeline.models_loaded,
                        "eyeGuard": eye_guard,
                        "backgroundMode": current_settings.background.mode,
                    }
                )

            if max_frames is not None and frames_sent >= max_frames:
                break

            elapsed = time.monotonic() - tick_start
            remaining = frame_interval - elapsed
            if remaining > 0.001:
                if stop_event is not None:
                    stop_event.wait(remaining)
                else:
                    time.sleep(remaining)
    finally:
        capture.close()

    return 0


def main(argv: list[str] | None = None) -> int:
    # Isolate binary RPKF output descriptor on original stdout before any C++ runtime writes to fd 1.
    raw_fd = os.dup(1)
    os.dup2(2, 1)
    frame_out = os.fdopen(raw_fd, "wb", buffering=0)

    stop_event = threading.Event()

    def _handle_stop_signal(_signum: int, _frame: object) -> None:
        stop_event.set()

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _handle_stop_signal)
            except (ValueError, OSError):
                pass

    parser = argparse.ArgumentParser(description="Replika Stage 1 Native ONNX Camera Sidecar")
    parser.add_argument("--device", default="0", help="Physical webcam index or path")
    parser.add_argument("--width", type=int, default=1280)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--fps", type=int, default=30)
    parser.add_argument("--provider", default="auto", help="auto|cuda|directml|coreml|cpu")
    parser.add_argument("--synthetic", action="store_true", help="Use deterministic synthetic portrait source")
    parser.add_argument("--max-frames", type=int, default=None, help="Exit after N frames (for tests/smoke)")
    args = parser.parse_args(argv)

    provider_norm = "directml" if args.provider.strip().lower() == "dml" else args.provider.strip().lower()

    try:
        if args.synthetic:
            source: FrameCaptureSource = SyntheticFrameSource(
                SyntheticPortraitConfig(width=args.width, height=args.height)
            )
        else:
            dev: str | int = int(args.device) if args.device.isdigit() else args.device
            source = NativeCameraCapture(device=dev, width=args.width, height=args.height, fps=args.fps)

        pipeline = Stage1CameraPipeline(preferred_provider=provider_norm)
        initial = WorkerPipelineSettings(preferred_provider=provider_norm)
        return run_worker_loop(
            capture=source,
            pipeline=pipeline,
            initial_settings=initial,
            frame_out=frame_out,
            telemetry_out=sys.stderr,
            control_in=sys.stdin,
            width=args.width,
            height=args.height,
            fps=args.fps,
            max_frames=args.max_frames,
            stop_event=stop_event,
        )
    except Exception:
        sys.stderr.write(
            format_telemetry_line(
                {
                    "type": "error",
                    "code": "camera-worker-init-failed",
                    "message": "Не удалось инициализировать локальный ONNX-воркер камеры.",
                }
            )
        )
        sys.stderr.flush()
        return 1
    finally:
        try:
            frame_out.close()
        except Exception:
            pass


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
