"""Запуск из корня проекта после npm ci."""

import json
import time
from concurrent.futures import ThreadPoolExecutor

from fixture import BINARY, CLEAN, FLAGS, Idle, Lab, docker
from measure import Meter, available


def timings(stage, boxes, idle=None):
    def run(box):
        start = time.monotonic()
        if idle:
            idle.acquire(box)
        box.run()
        return round((time.monotonic() - start) * 1000)

    with Meter(boxes[0].lab, stage), ThreadPoolExecutor(len(boxes)) as pool:
        values = list(pool.map(run, boxes))
    print(json.dumps({"ms": stage, "values": values}), flush=True)


def inspect(boxes, connected):
    for box in boxes:
        names = sorted(
            row.split()[-1]
            for row in docker("top", box.cid, "-eo", "pid,comm").splitlines()[1:]
        )
        assert names == ["codex", "docker-init"] + ["socat"] * connected, names
        tcp = docker("exec", box.cid, "cat", "/proc/net/tcp")
        states = [
            row.split()[3]
            for row in tcp.splitlines()[1:]
            if row.split()[1].endswith(":22B8")
        ]
        assert "0A" in states and states.count("01") == int(connected), states
        assert bool(box.relay and box.relay.poll() is None) == connected


def pause(lab, name):
    time.sleep(1)
    with Meter(lab, name):
        time.sleep(3)


def scale(lab):
    pause(lab, "base")
    for n in (1, 5, 10, 20):
        if available() < 3072 + 512 * (n - len(lab.boxes)):
            print(json.dumps({"stop": n}), flush=True)
            break
        new = [lab.box() for _ in range(n - len(lab.boxes))]
        timings("first", new)
        timings("live", lab.boxes)
        inspect(lab.boxes, True)
        pause(lab, "connected")
        with Idle(120) as idle:
            with Meter(lab, "detach"):
                for box in lab.boxes:
                    idle.release(box)
            inspect(lab.boxes, False)
            pause(lab, "detached")
            timings("reconnect", lab.boxes, idle)
    with Meter(lab, "remove"):
        for box in lab.boxes:
            box.remove()
    pause(lab, "empty")


def compare(lab):
    box = lab.box()
    timings("initial", [box])
    for i in range(5):
        with Meter(lab, "immediate"):
            box.remove()
        timings("cold", [box])
    for i in range(5):
        if i:
            timings("refill", [box])
        with Idle(2) as idle:
            idle.release(box)
            time.sleep(0.25)
            timings("reuse", [box], idle)
            with Meter(lab, "timeout"):
                idle.release(box)
                idle.wait()
            assert not box.cid
            assert (box.work / "result").read_text() == "x" * (7 + i * 2)
    pause(lab, "expired")
    timings("refill", [box])
    with Idle(30) as idle:
        idle.release(box)
        inspect([box], False)
        with Meter(lab, "idle30"):
            idle.wait()
        assert not box.cid
        assert (box.work / "result").read_text() == "x" * 16


def pdf(lab):
    import base64
    import os

    heavy, short = lab.box(), lab.box()
    original = heavy.files / "test.pdf"
    original.write_bytes(
        base64.b64decode(
            docker(
                "run",
                *FLAGS,
                "--user",
                str(os.getuid()),
                "--entrypoint",
                "env",
                *CLEAN,
                "python",
                "-c",
                """
from reportlab.pdfgen.canvas import Canvas
import base64
c=Canvas('/tmp/a.pdf')
for page in range(480):
    for line in range(40):
        c.drawString(40,760-16*line,f'Page {page} line {line}: synthetic material for benchmark')
    c.showPage()
c.save()
print(base64.b64encode(open('/tmp/a.pdf','rb').read()).decode())
""",
            )
        )
    )
    timings("prepare", [heavy, short])
    for i in range(3):
        short.disconnect()
        if not short.cid:
            timings("refill", [short])
            short.disconnect()
        timings("solo", [short])
        short.disconnect()
        marker = heavy.work / "busy"
        with Meter(lab, "pdf"), ThreadPoolExecutor(1) as pool, Idle(30) as idle:
            future = pool.submit(
                heavy.run,
                """python - <<'PYTHON'
from pathlib import Path
from pypdf import PdfReader
reader=PdfReader('/original/test.pdf')
flag=Path('busy')
flag.touch()
try:
    assert sum('synthetic' in page.extract_text() for page in reader.pages)==480
finally:
    flag.unlink()
PYTHON""",
            )
            deadline = time.monotonic() + 15
            while not marker.exists():
                if future.done() or time.monotonic() > deadline:
                    future.result()
                    raise TimeoutError("PDF")
                time.sleep(0.01)
            timings("beside", [short])
            assert marker.exists()
            idle.release(short)
            with Meter(lab, "pressure"):
                idle.pressure()
            assert not short.cid and heavy.cid and marker.exists()
            future.result()
        inspect([heavy], True)
    heavy.remove()
    assert (short.work / "result").read_text() == "x" * 9
    assert (heavy.work / "result").read_text() == "x" * 4


if __name__ == "__main__":
    import subprocess
    import sys

    assert (
        subprocess.check_output([BINARY, "--version"], text=True).strip()
        == "codex-cli 0.172.0"
    )
    for scenario in sys.argv[1:]:
        with Lab() as lab:
            {"scale": scale, "compare": compare, "pdf": pdf}[scenario](lab)
        assert not docker("ps", "-aq", "--filter", "label=" + lab.label)
