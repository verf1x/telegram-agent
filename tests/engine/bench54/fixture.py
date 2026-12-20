"""Локальная модель и мост к exec-server по прототипу #44 (481f516)."""

import http.server
import json
import os
import queue
import socketserver
import subprocess as sp
import tempfile
import threading
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

BINARY = next(
    (Path.home() / ".local/lib/node_modules/@openai/codex/node_modules").glob(
        "*/codex-linux-x64/vendor/*/bin/codex"
    )
)
ENV = {
    "PATH": "/usr/bin:/bin",
    "DOCKER_CONFIG": str(Path.cwd() / "node_modules" / "empty54"),
}
IMAGE = "verfix-files:1"
PORT = 8888
FLAGS = [
    "--rm",
    "--pull=never",
    "--init",
    "--network",
    "none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=1g",
    "--memory-swap=1g",
    "--cpus=1",
    "--pids-limit=128",
    "--ulimit",
    "nofile=256:256",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=128m",
]
CLEAN = [IMAGE, "-i", "HOME=/tmp", "PATH=/usr/local/bin:/usr/bin:/bin"]


def docker(*args):
    return sp.check_output(["docker", *args], env=ENV, text=True).strip()


class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        box = self.server.box
        if box.calls:
            item = box.calls.pop(0)
            if callable(item):
                item = item()
            box.pending = item["call_id"]
        else:
            item = {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "OK"}],
            }
        if item["type"] == "message":
            box.output = next(
                x["output"]
                for x in body["input"]
                if x.get("type") == "function_call_output"
                and x.get("call_id") == box.pending
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in [
            {"type": "response.created", "response": {"id": "resp_1"}},
            {"type": "response.output_item.done", "item": item},
            {
                "type": "response.completed",
                "response": {"id": "resp_1", "output": [item]},
            },
        ]:
            self.wfile.write(
                f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode()
            )


class Bridge(socketserver.StreamRequestHandler):
    def handle(self):
        box = self.server.box
        header = b""
        while len(header) < 16384:
            line = self.rfile.readline(4096)
            if not line:
                return
            header += line
            if line == b"\r\n":
                break
        else:
            return
        if box.key not in header or not box.cid:
            return
        with sp.Popen(
            ["docker", "exec", "-i", box.cid, "socat", "-", f"TCP:127.0.0.1:{PORT}"],
            env=ENV,
            stdin=sp.PIPE,
            stdout=sp.PIPE,
        ) as proc:
            box.relay = proc

            def forward():
                try:
                    while data := proc.stdout.read1(65536):
                        self.wfile.write(data)
                finally:
                    self.connection.shutdown(2)

            thread = threading.Thread(target=forward)
            thread.start()
            try:
                proc.stdin.write(header.replace(box.key, b"probe"))
                proc.stdin.flush()
                while data := self.rfile.read1(65536):
                    proc.stdin.write(data)
                    proc.stdin.flush()
            finally:
                proc.stdin.close()
                thread.join()


def command(cmd):
    return {
        "type": "function_call",
        "name": "exec_command",
        "call_id": uuid.uuid4().hex,
        "arguments": json.dumps({"cmd": cmd, "yield_time_ms": 10000}),
    }


class Lab(ExitStack):
    def __init__(self):
        super().__init__()
        if not os.getuid() or not __debug__:
            raise RuntimeError("Run as non-root without -O")
        self.root = Path(
            self.enter_context(
                tempfile.TemporaryDirectory(dir=Path.cwd() / "node_modules")
            )
        )
        (self.root / "host").touch()
        self.label = "bench54=" + uuid.uuid4().hex
        self.boxes = []
        self.ids = set()

    def box(self):
        box = Box(self)
        self.boxes.append(box)
        self.callback(box.remove)
        return box

    def server(self, handler, box):
        server = self.enter_context(
            socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
        )
        server.box = box
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.callback(server.shutdown)
        return server.server_address[1]


class Box:
    cid = tid = app = relay = None

    def __init__(self, lab):
        self.lab = lab
        self.home = lab.root / uuid.uuid4().hex
        self.work = self.home / "work"
        self.files = self.home / "original"
        self.work.mkdir(parents=True)
        self.files.mkdir()
        (self.files / "id").write_text(self.home.name)
        port = lab.server(Model, self)
        self.port = lab.server(Bridge, self)
        (self.home / "config.toml").write_text(f"""
model = "gpt-5.4"
model_provider = "fixture"
[features]
deferred_executor=true
[agents]
enabled=false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
""")

    def start(self):
        self.cid = docker(
            "run",
            "-d",
            *FLAGS,
            "--label",
            self.lab.label,
            "--user",
            str(os.getuid()),
            "-w",
            "/work",
            "-v",
            f"{self.work}:/work",
            "-v",
            f"{self.files}:/original:ro",
            "-v",
            f"{BINARY}:/codex:ro",
            "--entrypoint",
            "env",
            *CLEAN,
            "/codex",
            "exec-server",
            "--listen",
            f"ws://127.0.0.1:{PORT}",
        )

        self.lab.ids.add(self.cid)

    def connect(self):
        self.key = uuid.uuid4().hex.encode()
        self.app = sp.Popen(
            [BINARY, "app-server"],
            cwd=self.home,
            env={
                "HOME": str(self.home),
                "CODEX_HOME": str(self.home),
                "PATH": ENV["PATH"],
                "PROBE_CANARY": "synthetic",
            },
            stdin=sp.PIPE,
            stdout=sp.PIPE,
            text=True,
            stderr=sp.DEVNULL,
        )
        self.events = queue.Queue()

        def read(stream, events):
            for line in stream:
                events.put(json.loads(line))

        self.reader = threading.Thread(target=read, args=(self.app.stdout, self.events))
        self.reader.start()
        self.rpc(
            "initialize",
            clientInfo={"name": "bench", "version": "1"},
            capabilities={"experimentalApi": True},
        )
        if self.tid:
            self.rpc("thread/resume", threadId=self.tid, approvalPolicy="never")
        else:
            self.tid = self.rpc(
                "thread/start", environments=[], approvalPolicy="never"
            )["thread"]["id"]
        self.rpc(
            "environment/add",
            environmentId=self.cid,
            execServerUrl=f"ws://127.0.0.1:{self.port}",
            websocketRequestId=self.key.decode(),
            connectTimeoutMs=5000,
        )
        for _ in range(250):
            if (
                self.rpc("environment/status", environmentId=self.cid)["status"]
                == "ready"
            ):
                return
            time.sleep(0.02)
        raise TimeoutError("environment/status")

    def wait(self, key, value):
        while True:
            event = self.events.get(timeout=90)
            if "error" in event:
                raise RuntimeError(event)
            if event.get(key) == value:
                return event.get("result", event.get("params"))

    def rpc(self, method, **params):
        self.app.stdin.write(
            json.dumps({"id": 1, "method": method, "params": params}) + "\n"
        )
        self.app.stdin.flush()
        return self.wait("id", 1)

    def turn(self, *calls):
        self.calls = list(calls)
        self.output = None
        self.rpc(
            "turn/start",
            threadId=self.tid,
            sandboxPolicy={"type": "externalSandbox", "networkAccess": "enabled"},
            environments=[{"environmentId": self.cid, "cwd": "/work"}],
            input=[{"type": "text", "text": "test"}],
        )
        assert self.wait("method", "turn/completed")["turn"]["status"] == "completed"
        return self.output

    def run(self, extra="true"):
        if not self.cid:
            self.start()
        if not self.app:
            self.connect()
        result = self.turn(
            command(f"""set -e
test -f /.dockerenv
test ! -e {self.lab.root}/host
test ! -e /var/run/docker.sock
test -z "$PROBE_CANARY"
test "$(cat /original/id)" = {self.home.name}
if touch /original/write; then exit 1; fi
{extra}
printf x >> /work/result
echo PASS""")
        )
        assert "PASS" in result, result

    def disconnect(self):
        if self.app:
            self.app.terminate()
            self.app.wait(5)
            self.reader.join()
            self.app.stdin.close()
            self.app.stdout.close()
            self.app = None
            if self.relay:
                self.relay.wait(5)
                self.relay = None

    def processes(self):
        return sorted(
            row.split()[-1]
            for row in docker("top", self.cid, "-eo", "pid,comm").splitlines()[1:]
        )

    def destroy(self):
        if self.cid:
            docker("rm", "-f", self.cid)
            self.cid = None

    def remove(self):
        try:
            self.disconnect()
        finally:
            self.destroy()


class Idle:
    """Один таймер на ближайшее истечение срока. Активных в очереди нет."""

    def __init__(self, seconds):
        self.seconds = seconds
        self.pending = {}
        self.lock = threading.Condition()
        self.timer = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.pressure()

    def schedule(self):
        if self.timer:
            self.timer.cancel()
        if self.pending:
            delay = min(self.pending.values()) - time.monotonic()
            self.timer = threading.Timer(max(0, delay), self.expire)
            self.timer.start()
        self.lock.notify_all()

    def release(self, box):
        box.disconnect()
        try:
            clean = box.processes() == ["codex", "docker-init"]
        except sp.CalledProcessError:
            clean = False
        if not clean:
            box.destroy()
            return
        with self.lock:
            self.pending[box] = time.monotonic() + self.seconds
            self.schedule()

    def acquire(self, box):
        with self.lock:
            self.pending.pop(box, None)
            self.schedule()

    def expire(self, force=False):
        with self.lock:
            for box, deadline in list(self.pending.items()):
                if force or deadline <= time.monotonic():
                    box.destroy()
                    del self.pending[box]
            self.schedule()

    def pressure(self):
        self.expire(True)

    def wait(self):
        with self.lock:
            if not self.lock.wait_for(lambda: not self.pending, self.seconds + 30):
                raise TimeoutError("cleanup")
