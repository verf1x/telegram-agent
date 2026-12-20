"""Linux, cgroup v2, Docker с драйвером systemd."""

import json
import os
import threading
import time
from pathlib import Path

SYSTEM = Path("/sys/fs/cgroup/system.slice")


def available():
    return (
        int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
        // 1024
    )


def group(path):
    cpu = int((path / "cpu.stat").read_text().split()[1]) / 1e6
    memory = int((path / "memory.current").read_text()) / 2**20
    return cpu, memory


def process(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK"), int(
        fields[21]
    ) * os.sysconf("SC_PAGE_SIZE") / 2**20


def snapshot(boxes):
    data = {
        "observer": {os.getpid(): process(os.getpid())},
        "host": {},
        "docker": {},
        "boxes": {},
        "other": {},
    }
    for service in ("docker.service", "containerd.service"):
        data["docker"][service] = group(SYSTEM / service)
    owned = set()
    for box in boxes:
        for proc in (box.app, box.relay):
            if proc:
                try:
                    data["host"][proc.pid] = process(proc.pid)
                except (ProcessLookupError, FileNotFoundError):
                    pass
        if box.cid:
            owned.add(SYSTEM / f"docker-{box.cid}.scope")
    for path in SYSTEM.glob("docker-*.scope"):
        try:
            data["boxes" if path in owned else "other"][path] = group(path)
        except FileNotFoundError:
            pass
    return data


class Meter:
    def __init__(self, lab, name):
        self.lab = lab
        self.name = name
        self.stop = threading.Event()
        self.samples = []
        self.failure = None

    def sample(self):
        self.samples.append((time.monotonic(), snapshot(self.lab.boxes), available()))

    def collect(self):
        while not self.stop.wait(0.1):
            try:
                self.sample()
            except (OSError, ValueError, IndexError) as error:
                self.failure = error
                return

    def __enter__(self):
        self.sample()
        self.thread = threading.Thread(target=self.collect)
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.stop.set()
        self.thread.join()
        self.sample()
        if args[0]:
            return
        if self.failure:
            raise self.failure
        # Docker создаёт cgroup до возврата ID из docker run.
        owned = {SYSTEM / f"docker-{cid}.scope" for cid in self.lab.ids}
        for _, data, _ in self.samples:
            for path in owned.intersection(data["other"]):
                data["boxes"][path] = data["other"].pop(path)
        start, first, _ = self.samples[0]
        duration = self.samples[-1][0] - start
        row = {
            "stage": self.name,
            "n": sum(bool(b.cid) for b in self.lab.boxes),
            "seconds": round(duration, 3),
            "free": min(s[2] for s in self.samples),
            "foreign": sorted({len(s[1]["other"]) for s in self.samples}),
        }
        for key in first:
            memory = []
            cpu = []
            prev = first[key]
            last = start
            for t, values, _ in self.samples:
                current = values[key]
                memory.append(sum(m for c, m in current.values()))
                if t > last:
                    used = sum(
                        c - prev.get(pid, (0,))[0] for pid, (c, m) in current.items()
                    )
                    cpu.append((used, t - last))
                last, prev = t, current
            row[key] = [
                round(v, 3)
                for v in (
                    memory[-1],
                    max(memory),
                    100 * sum(c for c, d in cpu) / duration,
                    max(100 * c / d for c, d in cpu),
                )
            ]
        print(json.dumps(row), flush=True)
