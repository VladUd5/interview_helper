from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

try:
    import onnxruntime as ort
except ImportError:  # pragma: no cover
    ort = None  # type: ignore[assignment]


PROVIDER_PRIORITY: tuple[tuple[str, str], ...] = (
    ("CUDAExecutionProvider", "cuda"),
    ("DmlExecutionProvider", "directml"),
    ("CoreMLExecutionProvider", "coreml"),
    ("CPUExecutionProvider", "cpu"),
)

CANONICAL_TO_ORT: dict[str, str] = {label: ort_name for ort_name, label in PROVIDER_PRIORITY}
CANONICAL_TO_ORT["dml"] = "DmlExecutionProvider"
ORT_TO_CANONICAL: dict[str, str] = {ort_name: label for ort_name, label in PROVIDER_PRIORITY}


@dataclass(frozen=True)
class ProviderSelection:
    ort_providers: list[str]
    active_provider: str
    available_providers: list[str]
    onnxruntime_available: bool


@dataclass
class LoadedModelSession:
    name: str
    session: Any | None
    loaded: bool
    active_provider: str
    model_path: str | None
    fallback_reason: str | None = None


def get_available_ort_providers() -> list[str]:
    if ort is None:
        return []
    try:
        return list(ort.get_available_providers())
    except Exception:
        return ["CPUExecutionProvider"]


def select_execution_providers(
    preferred: str | None = None,
    available: Sequence[str] | None = None,
) -> ProviderSelection:
    avail = list(available) if available is not None else get_available_ort_providers()
    if not avail:
        return ProviderSelection(
            ort_providers=[],
            active_provider="cpu",
            available_providers=[],
            onnxruntime_available=ort is not None,
        )

    ordered: list[str] = []
    pref_norm = (preferred or "auto").strip().lower()
    if pref_norm in CANONICAL_TO_ORT:
        target_ort = CANONICAL_TO_ORT[pref_norm]
        if target_ort in avail:
            ordered.append(target_ort)

    for ort_name, _label in PROVIDER_PRIORITY:
        if ort_name in avail and ort_name not in ordered:
            ordered.append(ort_name)

    if "CPUExecutionProvider" in avail and "CPUExecutionProvider" not in ordered:
        ordered.append("CPUExecutionProvider")
    if not ordered:
        ordered.append(avail[0])

    primary_ort = ordered[0]
    active_label = ORT_TO_CANONICAL.get(primary_ort, "cpu")
    return ProviderSelection(
        ort_providers=ordered,
        active_provider=active_label,
        available_providers=avail,
        onnxruntime_available=ort is not None,
    )


def default_models_dir() -> Path:
    configured = os.environ.get("REPLIKA_CAMERA_MODELS_DIR", "").strip()
    if configured:
        return Path(configured)
    return Path(__file__).resolve().parent / "models"


def create_onnx_session(
    name: str,
    model_path: Path | str | None,
    preferred_provider: str | None = None,
    intra_threads: int | None = None,
) -> LoadedModelSession:
    selection = select_execution_providers(preferred=preferred_provider)
    if ort is None:
        return LoadedModelSession(
            name=name,
            session=None,
            loaded=False,
            active_provider="cpu",
            model_path=None,
            fallback_reason="onnxruntime_not_installed",
        )

    resolved_path = Path(model_path) if model_path is not None else default_models_dir() / f"{name}.onnx"
    if not resolved_path.is_file():
        return LoadedModelSession(
            name=name,
            session=None,
            loaded=False,
            active_provider=selection.active_provider,
            model_path=None,
            fallback_reason="model_file_missing",
        )

    try:
        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts.enable_mem_pattern = True
        cpu_count = os.cpu_count() or 4
        opts.intra_op_num_threads = intra_threads if intra_threads and intra_threads > 0 else max(1, min(4, cpu_count // 2))
        opts.inter_op_num_threads = 1

        sess = ort.InferenceSession(
            str(resolved_path),
            sess_options=opts,
            providers=selection.ort_providers or ["CPUExecutionProvider"],
        )
        sess_providers = sess.get_providers()
        active_ort = sess_providers[0] if sess_providers else "CPUExecutionProvider"
        active_label = ORT_TO_CANONICAL.get(active_ort, "cpu")
        return LoadedModelSession(
            name=name,
            session=sess,
            loaded=True,
            active_provider=active_label,
            model_path=resolved_path.name,
            fallback_reason=None,
        )
    except Exception:
        return LoadedModelSession(
            name=name,
            session=None,
            loaded=False,
            active_provider=selection.active_provider,
            model_path=None,
            fallback_reason="session_init_failed",
        )
