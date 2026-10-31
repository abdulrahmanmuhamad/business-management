"""Private local OCR: no network, filenames, instructions or business authority."""
import hashlib
import json
import os
from pathlib import Path
import sys

os.umask(0o077)
# Keep native pools bounded under the worker's CPU quota; oversubscription can
# exhaust the fixed extraction deadline even when enough memory is available.
os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["OMP_NUM_THREADS"] = "1"
if sys.version_info[:2] != (3, 12):
    raise RuntimeError("PNC OCR requires Python 3.12")
packages = Path(sys.argv[1])
if not packages.is_absolute():
    raise RuntimeError("PNC OCR packages path must be absolute")
models = {
    "ch_PP-OCRv4_det_infer.onnx": "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    "ch_PP-OCRv4_rec_infer.onnx": "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b",
    "ch_ppocr_mobile_v2.0_cls_infer.onnx": "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c",
}
for name, expected in models.items():
    model = packages / "rapidocr_onnxruntime" / "models" / name
    if hashlib.sha256(model.read_bytes()).hexdigest() != expected:
        raise RuntimeError("PNC OCR model integrity mismatch")
sys.path.insert(0, str(packages))
from rapidocr_onnxruntime import RapidOCR
from importlib.metadata import version
from PIL import Image
import cv2
import io

cv2.setNumThreads(1)

if version("rapidocr-onnxruntime") != "1.4.4" or version("onnxruntime") != "1.31.0":
    raise RuntimeError("PNC OCR runtime version mismatch")
model_root = packages / "rapidocr_onnxruntime" / "models"
# Two bounded intra-op workers use the service's existing 1.5-CPU allocation.
# Keep inter-op/BLAS/OpenCV serial; the cgroup ceiling still bounds total CPU.
engine = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1, det_limit_side_len=1200, max_side_len=5000, rec_batch_num=6,
                  det_model_path=str(model_root / "ch_PP-OCRv4_det_infer.onnx"),
                  rec_model_path=str(model_root / "ch_PP-OCRv4_rec_infer.onnx"),
                  cls_model_path=str(model_root / "ch_ppocr_mobile_v2.0_cls_infer.onnx"))
if sys.argv[2:] == ["--verify"]:
    # Build-time/non-root offline probe, before any evidence bytes are supplied.
    print("PNC OCR runtime verified")
    sys.exit(0)
sys.stdout.buffer.write(b"READY\n")
sys.stdout.buffer.flush()
body = sys.stdin.buffer.read(20 * 1024 * 1024 + 1)
if not body or len(body) > 20 * 1024 * 1024:
    raise RuntimeError("PNC OCR input size invalid")
header = Image.open(io.BytesIO(body))
if header.width * header.height > 40_000_000:
    raise RuntimeError("PNC OCR image dimensions exceeded")
result, _ = engine(body)
output = {
    "regions": [{"box": box, "text": text, "score": score} for box, text, score in (result or [])],
    "image_width": header.width,
    "provenance": {"engine": "rapidocr-onnxruntime", "engine_version": "1.4.4/onnxruntime-1.31.0", "model_sha256": ";".join(models.values()), "pipeline_version": "pnc-day-report-rapidocr-v1"},
}
sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode("utf-8"))
