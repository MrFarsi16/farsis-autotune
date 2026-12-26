import base64
import http.server
import json
import socketserver
import sys
from pathlib import Path
from urllib.parse import urlparse

from autotune_engine import PraatAutotuneEngine
from scales import DEFAULT_PARAMS, IS_BLACK_KEY, NOTE_NAMES, SCALES

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"

ENGINE = PraatAutotuneEngine()

class VoxTuneHandler(http.server.BaseHTTPRequestHandler):
    MIME_TYPES = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".wav": "audio/wav",
        ".svg": "image/svg+xml",
    }

    def log_message(self, format, *args):
        sys.stderr.write(f"[Farsi's Auto-Tune] {self.address_string()} - {format % args}\n")

    def _send_bytes(self, status: int, content_type: str, data: bytes, extra_headers: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _send_json(self, status: int, payload: dict):
        data = json.dumps(payload).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", data)

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/scales":
            self._send_json(200, {
                "noteNames": NOTE_NAMES,
                "isBlackKey": IS_BLACK_KEY,
                "scales": SCALES,
                "defaults": DEFAULT_PARAMS,
            })
            return

        if path == "/api/audio":
            if not ENGINE.out_wav_bytes:
                self._send_json(404, {"ok": False, "error": "No processed audio yet."})
                return
            self._send_bytes(200, "audio/wav", ENGINE.out_wav_bytes)
            return

        if path == "/api/export":
            if not ENGINE.out_wav_bytes:
                self._send_json(404, {"ok": False, "error": "No processed audio to export."})
                return
            self._send_bytes(
                200,
                "audio/wav",
                ENGINE.out_wav_bytes,
                {"Content-Disposition": 'attachment; filename="farsis_autotune.wav"'},
            )
            return

        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        target = (WEB_DIR / rel).resolve()
        if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
            self._send_bytes(404, "text/plain; charset=utf-8", b"Not Found")
            return

        ctype = self.MIME_TYPES.get(target.suffix.lower(), "application/octet-stream")
        self._send_bytes(200, ctype, target.read_bytes())

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/process":
            self._send_json(404, {"ok": False, "error": "Unknown API endpoint."})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            payload = json.loads(body.decode("utf-8"))
            params = payload.get("params", {})
            wav_b64 = payload.get("wavBase64")
            raw_bytes = base64.b64decode(wav_b64) if wav_b64 else None

            result = ENGINE.process(params, raw_wav_bytes=raw_bytes)
            self._send_json(200, result)
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})

class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True

def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = ThreadingHTTPServer(("127.0.0.1", port), VoxTuneHandler)
    print(f"Farsi's Auto-Tune running at http://127.0.0.1:{port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")

if __name__ == "__main__":
    main()
