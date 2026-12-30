from __future__ import annotations

import json
import struct
from dataclasses import dataclass, field
from typing import Any

try:
    from .matting import BackgroundConfig, normalize_background_config
except ImportError:  # pragma: no cover
    from matting import BackgroundConfig, normalize_background_config  # type: ignore[no-redef]

FRAME_PACKET_MAGIC = 0x52504B46  # "RPKF" little-endian u32
FRAME_PACKET_HEADER_LEN = 16
INPUT_FORMAT_RGBA = 0
INPUT_FORMAT_YUV420 = 1
INPUT_FORMAT_NV12 = 2
TELEMETRY_PREFIX = "RPKT:"


@dataclass
class WorkerPipelineSettings:
    skin: int = 35
    light: int = 40
    auto_framing: int = 55
    eye_contact: bool = False
    background: BackgroundConfig = field(default_factory=BackgroundConfig)
    preferred_provider: str = "auto"


def parse_pipeline_settings(
    raw: dict[str, Any] | None,
    base: WorkerPipelineSettings | None = None,
) -> WorkerPipelineSettings:
    data = raw if isinstance(raw, dict) else {}
    cur = base if base is not None else WorkerPipelineSettings()

    def clamp_int(key: str, alt_key: str, default: int) -> int:
        val = data.get(key, data.get(alt_key))
        if val is None:
            return default
        try:
            return max(0, min(100, int(round(float(val)))))
        except (TypeError, ValueError):
            return default

    eye_val = data.get("eyeContact", data.get("eye_contact"))
    eye_contact = cur.eye_contact if eye_val is None else bool(eye_val)

    raw_prov = data.get("preferredProvider", data.get("preferred_provider"))
    if raw_prov is None:
        prov_raw = cur.preferred_provider
    else:
        prov_norm = str(raw_prov).strip().lower()
        if prov_norm == "dml":
            prov_norm = "directml"
        prov_raw = prov_norm if prov_norm in ("auto", "cuda", "directml", "coreml", "cpu") else cur.preferred_provider

    return WorkerPipelineSettings(
        skin=clamp_int("skin", "skin", cur.skin),
        light=clamp_int("light", "light", cur.light),
        auto_framing=clamp_int("autoFraming", "auto_framing", cur.auto_framing),
        eye_contact=eye_contact,
        background=normalize_background_config(data, base=cur.background),
        preferred_provider=prov_raw,
    )


def pack_rpkf_rgba_packet(rgb_or_rgba: bytes | memoryview, width: int, height: int, fmt: int = INPUT_FORMAT_RGBA) -> bytes:
    header = struct.pack("<IIIbbbb", FRAME_PACKET_MAGIC, width, height, fmt, 0, 0, 0)
    return header + bytes(rgb_or_rgba)


def unpack_rpkf_header(header_bytes: bytes) -> tuple[int, int, int]:
    if len(header_bytes) < FRAME_PACKET_HEADER_LEN:
        raise ValueError("Short RPKF packet header")
    magic, width, height, fmt, _r1, _r2, _r3 = struct.unpack("<IIIbbbb", header_bytes[:FRAME_PACKET_HEADER_LEN])
    if magic != FRAME_PACKET_MAGIC:
        raise ValueError("Invalid RPKF packet magic")
    return width, height, fmt


def parse_control_line(line: str) -> dict[str, Any] | None:
    stripped = line.strip()
    if not stripped:
        return None
    obj = json.loads(stripped)
    if not isinstance(obj, dict):
        raise ValueError("Control command must be a JSON object")
    op = obj.get("op")
    if not isinstance(op, str) or not op:
        raise ValueError("Control command missing 'op'")
    return obj


def format_telemetry_line(payload: dict[str, Any]) -> str:
    return TELEMETRY_PREFIX + json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
