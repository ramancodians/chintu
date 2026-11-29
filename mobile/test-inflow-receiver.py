from http.server import BaseHTTPRequestHandler, HTTPServer
import json


HOST = "127.0.0.1"
PORT = 18765
PATH = "/test-inflow"
EXPECTED = b'{"type":"chintu.inflow.test","text":"Synthetic sample from the Chintu Android app."}'


class Receiver(BaseHTTPRequestHandler):
    accepted_count = 0

    def setup(self):
        super().setup()
        self.connection.settimeout(3)

    def do_POST(self):
        if self.path != PATH:
            self.send_error(404)
            return
        if (
            self.headers.get_content_type() != "application/json"
            or self.headers.get("Content-Length") != str(len(EXPECTED))
        ):
            self.send_error(400, "Expected the fixed synthetic test event")
            return
        if self.rfile.read(len(EXPECTED)) != EXPECTED:
            self.send_error(400, "Expected the fixed synthetic test event")
            return
        type(self).accepted_count += 1
        print(EXPECTED.decode("ascii"), flush=True)
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path != "/status":
            self.send_error(404)
            return
        count = type(self).accepted_count
        status = json.dumps({
            "accepted": count,
            "lastEvent": json.loads(EXPECTED) if count else None,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(status)))
        self.end_headers()
        self.wfile.write(status)

    def log_message(self, format, *args):
        # The only receiver output is its address and the known sample.
        pass


if __name__ == "__main__":
    with HTTPServer((HOST, PORT), Receiver) as server:
        print(f"Listening at http://{HOST}:{PORT}{PATH}", flush=True)
        print(f"Status at http://{HOST}:{PORT}/status", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
