from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.request
from dataclasses import dataclass
from pathlib import Path

try:
    from .providers import default_models_dir
except ImportError:  # pragma: no cover
    from providers import default_models_dir  # type: ignore[no-redef]


@dataclass(frozen=True)
class ModelArtifactSpec:
    name: str
    filename: str
    url: str
    sha256: str
    description: str


MODEL_MANIFEST: tuple[ModelArtifactSpec, ...] = (
    ModelArtifactSpec(
        name="rvm_mobilenetv3",
        filename="rvm_mobilenetv3.onnx",
        url="https://github.com/PeterL1n/RobustVideoMatting/releases/download/v1.0.0/rvm_mobilenetv3_fp32.onnx",
        sha256="68716658c5effb2fb1eb1fb121aa0cf8bf62c11570db3739bb28c4be0c3cd9fd",
        description="Robust Video Matting (MobileNetV3 FP32, recurrent video alpha matting)",
    ),
    ModelArtifactSpec(
        name="face_mesh_478",
        filename="face_mesh_478.onnx",
        url="https://huggingface.co/onnx-community/mediapipe_face_mesh/resolve/main/model.onnx",
        sha256="4a62f8c744ab8f15e59c722456c18f5c5ca487ca3c74a4f96a69d09db6b5e9a1",
        description="478-point 3D FaceMesh with Iris landmarks ONNX",
    ),
)


def compute_file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def verify_model_sha256(path: Path, expected_sha256: str) -> bool:
    if not path.is_file():
        return False
    return compute_file_sha256(path).lower() == expected_sha256.strip().lower()


def check_models_status(models_dir: Path | None = None) -> dict[str, dict[str, object]]:
    target_dir = models_dir or default_models_dir()
    status: dict[str, dict[str, object]] = {}
    for spec in MODEL_MANIFEST:
        file_path = target_dir / spec.filename
        present = file_path.is_file()
        verified = verify_model_sha256(file_path, spec.sha256) if present else False
        status[spec.name] = {
            "filename": spec.filename,
            "present": present,
            "verified": verified,
            "sizeBytes": file_path.stat().st_size if present else 0,
        }
    return status


def download_model_with_sha256(
    spec: ModelArtifactSpec,
    models_dir: Path | None = None,
    timeout_sec: float = 30.0,
) -> Path:
    target_dir = models_dir or default_models_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    final_path = target_dir / spec.filename
    if verify_model_sha256(final_path, spec.sha256):
        return final_path

    part_path = target_dir / f"{spec.filename}.part"
    hasher = hashlib.sha256()
    try:
        req = urllib.request.Request(spec.url, headers={"User-Agent": "Replika-CameraWorker/1.0"})
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp, part_path.open("wb") as out:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                hasher.update(chunk)
                out.write(chunk)
        actual = hasher.hexdigest().lower()
        if actual != spec.sha256.lower():
            part_path.unlink(missing_ok=True)
            raise ValueError(f"SHA-256 mismatch for {spec.filename}: expected {spec.sha256}, got {actual}")
        part_path.replace(final_path)
        return final_path
    except Exception:
        part_path.unlink(missing_ok=True)
        raise


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify or download ONNX models for Replika Camera Worker")
    parser.add_argument("--models-dir", type=Path, default=None, help="Directory for .onnx models")
    parser.add_argument("--download", action="store_true", help="Download missing models and verify SHA-256")
    args = parser.parse_args(argv)

    if args.download:
        for spec in MODEL_MANIFEST:
            download_model_with_sha256(spec, models_dir=args.models_dir)

    report = check_models_status(models_dir=args.models_dir)
    sys.stdout.write(json.dumps(report, indent=2) + "\n")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
