# Supported PNC OCR worker runtime

BM-018 R1 packages local CPU OCR in `infra/docker/worker.Dockerfile`. Python
3.12.14 uses a digest-pinned official Bookworm image. The Node binary comes from
the existing digest-pinned Node 24.21.0 image. Native GL/glib/C++/OpenMP packages
use exact versions from the immutable 20261015T000000Z Debian Bookworm snapshot;
APT verifies its signed metadata and downloaded package hashes. The snapshot
freezes transitive native dependencies too. Changing those pins requires another
image build and genuine-image validation.

`scripts/pnc-ocr-linux.lock` pins all 14 Python distributions and Linux wheel
SHA-256 values from PyPI release metadata. Installation requires hashes and
binary wheels; it fails on an unpinned dependency or unsupported platform.
RapidOCR 1.4.4 includes the three ONNX models; the fixed script verifies their
existing SHA-256 values before initialization. ONNX Runtime remains 1.31.0.
No model download or external image provider is part of processing.

The adapter resolves its fixed program from `/app/dist/pnc-local-ocr.js` to
`/scripts/pnc-rapidocr.py`. The script and `/opt/pnc-ocr/packages` are root-owned,
readable by UID/GID 10001, and not writable by that user. Python executes the
script with `-I -B`. The image build initializes all models as that non-root user
in a network-disabled build step. This probe does not process receipts.

Put both existing settings in the staging runtime configuration:

```dotenv
PNC_OCR_PYTHON=/usr/local/bin/python3.12
PNC_OCR_PACKAGES=/opt/pnc-ocr/packages
```

Supported Compose requires and forwards both. Deployed worker configuration
rejects missing, empty, host-specific or alternate paths without printing their
values. Local development can still use paired absolute isolated paths.
The worker retains the internal-only data network, read-only filesystem,
non-root identity, dropped capabilities, tmpfs size, CPU/memory limits and
existing 20-second extraction deadline. Neither image bytes nor OCR output are
written to temporary files; they pass through private process pipes and memory.
Python disables bytecode writes and applies umask 077. Abort, failure, successful
completion and shutdown terminate and await owned helpers. No shell executes
source-controlled or document-supplied commands.

ONNX, OpenCV and OpenBLAS use one native thread for the supported one-CPU
worker quota. Eight ONNX threads exceeded the unchanged 20-second extraction
deadline during the initial constrained genuine-photo run. Thread pools must
remain bounded when validating this image; do not increase the deadline or
container CPU allocation to conceal oversubscription.

Build the actual supported Dockerfile locally, then run the five-original probe
with no network. Use a new private ignored evidence directory and an ignored
manifest containing exactly five relative image filenames in the agreed order.
Mount that directory read-only at `/evidence`; do not mount source or host Python.
Keep stdout/stderr in ignored private evidence. For example on a Linux build host:

```sh
docker build --file infra/docker/worker.Dockerfile --tag bm018-r1-worker:local .
docker run --rm -i --network none --read-only --cpus 1 --memory 1536m \
  --pids-limit 128 --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 \
  --env PNC_OCR_PYTHON=/usr/local/bin/python3.12 \
  --env PNC_OCR_PACKAGES=/opt/pnc-ocr/packages \
  --mount type=bind,source="$PRIVATE_ORIGINALS",target=/evidence,readonly \
  --entrypoint node bm018-r1-worker:local /opt/pnc-ocr/verify-container.mjs \
  < "$PRIVATE_MANIFEST" > "$PRIVATE_RESULTS" 2> "$PRIVATE_ERRORS"
```

The probe imports `/app/dist/pnc-local-ocr.js`, the same adapter as the application.
It asserts the five requested exact totals and exercises actual subprocess
failure, invalid image and already-aborted cleanup. It prints field presence and
model provenance, never raw OCR, source filenames or field text. A successful
probe is only extraction/runtime evidence: authorized source review, real DB
processing, desktop/mobile upload, posting and history still require their own
focused validation. All worker image candidates require independent QA and owner
review; AT-17 cannot be accepted by this probe.

Application rollback can restore the prior image/config together, but that prior
image lacks supported OCR. Preserve private originals, extraction/review history
and posted report identities. R1 changes no schema, API, event or migration.
