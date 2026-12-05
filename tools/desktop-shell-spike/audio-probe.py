#!/usr/bin/env python3
"""One-shot synthetic PulseAudio routing proof; no host audio or audio files.

Run: python3 tools/desktop-shell-spike/audio-probe.py
Requires installed pulseaudio, pactl, pacat and parec. Creates its own PulseAudio
server with two null sinks. MIC is a synthetic monitor, NOT a physical mic.
"""

import array
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time


RATE = 48000
SECONDS = 2
AMPLITUDE = 0.2
FREQUENCIES = {"mic": 900, "system": 1700}
MIN_SIGNAL = 0.18
MAX_CROSSTALK = 0.001


def pcm(frequency):
    samples = array.array("h", (round(32767 * AMPLITUDE * math.sin(
        2 * math.pi * frequency * i / RATE)) for i in range(RATE * SECONDS)))
    if sys.byteorder != "little":
        samples.byteswap()
    return samples.tobytes()


def spectrum(data):
    samples = array.array("h")
    samples.frombytes(data[:len(data) // 2 * 2])
    if sys.byteorder != "little":
        samples.byteswap()
    size = RATE // 2
    windows = [samples[start:start + size]
               for start in range(0, len(samples) - size + 1, size // 2)]
    if not windows:
        raise RuntimeError("capture produced less than half a second of PCM")
    result = {}
    for source, frequency in FREQUENCIES.items():
        cosine = [math.cos(2 * math.pi * frequency * i / RATE) for i in range(size)]
        sine = [math.sin(2 * math.pi * frequency * i / RATE) for i in range(size)]
        result[source] = max(2 * math.hypot(
            sum(x * y for x, y in zip(window, cosine)),
            sum(x * y for x, y in zip(window, sine))) / size / 32768
            for window in windows)
    result["peak_rms"] = max(math.sqrt(sum(x * x for x in window) / size)
                             / 32768 for window in windows)
    result["captured_seconds"] = len(samples) / RATE
    return result


def run_probe():
    for program in ("pulseaudio", "pactl", "pacat", "parec"):
        if not shutil.which(program):
            raise RuntimeError(f"required installed program is missing: {program}")
    children = []
    with tempfile.TemporaryDirectory(prefix="replica-audio-") as root:
        server = "unix:" + root + "/native"
        env = dict(os.environ, PULSE_SERVER=server, PULSE_RUNTIME_PATH=root,
                   XDG_CONFIG_HOME=root, PULSE_COOKIE=root + "/cookie",
                   DBUS_SESSION_BUS_ADDRESS="unix:path=" + root + "/no-session-bus",
                   DBUS_SYSTEM_BUS_ADDRESS="unix:path=" + root + "/no-system-bus")

        def spawn(args, **kwargs):
            child = subprocess.Popen(args, env=env, **kwargs)
            children.append(child)
            return child

        def pactl(*args):
            return subprocess.run(["pactl", *args], env=env, capture_output=True,
                                  text=True, timeout=3)

        def wait_for(predicate, description, timeout=5):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if daemon.poll() is not None:
                    detail = daemon.stderr.read().decode(errors="replace")[-1800:]
                    raise RuntimeError("isolated PulseAudio exited: " + detail)
                if predicate():
                    return
                time.sleep(0.05)
            raise RuntimeError("timeout waiting for " + description)

        daemon = spawn([
            "pulseaudio", "-n", "--daemonize=no", "--use-pid-file=no",
            "--exit-idle-time=-1", "--disable-shm=yes", "--log-level=error",
            "--log-target=stderr", "--load=module-native-protocol-unix socket="
            + root + "/native auth-anonymous=1",
            "--load=module-null-sink sink_name=replica_mic rate=48000 channels=1",
            "--load=module-null-sink sink_name=replica_system rate=48000 channels=1",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        cases = []
        try:
            wait_for(lambda: pactl("info").returncode == 0, "private PulseAudio socket")
            sources = pactl("list", "short", "sources")
            actual_sources = {line.split()[1] for line in sources.stdout.splitlines()}
            if sources.returncode or actual_sources != {
                    "replica_mic.monitor", "replica_system.monitor"}:
                raise RuntimeError("private server has unexpected sources")

            for active in (("mic",), ("system",), ("mic", "system")):
                captures, buffers, readers = {}, {}, []
                players, writers = [], []
                try:
                    for source in FREQUENCIES:
                        capture = spawn([
                            "parec", "--raw", "--format=s16le", "--rate=48000",
                            "--channels=1", "--latency-msec=30",
                            "--device=replica_" + source + ".monitor",
                        ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                        captures[source] = capture
                        buffers[source] = bytearray()

                        def read_stream(process=capture, target=buffers[source]):
                            while True:
                                chunk = process.stdout.read(8192)
                                if not chunk:
                                    return
                                target.extend(chunk)

                        reader = threading.Thread(target=read_stream, daemon=True)
                        reader.start()
                        readers.append(reader)
                    wait_for(lambda: len(pactl("list", "short", "source-outputs")
                                         .stdout.splitlines()) == 2,
                             "both monitor captures")
                    for source in active:
                        player = spawn([
                            "pacat", "--playback", "--raw", "--format=s16le",
                            "--rate=48000", "--channels=1", "--latency-msec=30",
                            "--device=replica_" + source,
                        ], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
                        players.append(player)

                        def write_stream(process=player, data=pcm(FREQUENCIES[source])):
                            try:
                                process.stdin.write(data)
                                process.stdin.close()
                            except (BrokenPipeError, OSError):
                                pass  # Nonzero player exit is checked below.

                        writer = threading.Thread(target=write_stream, daemon=True)
                        writer.start()
                        writers.append(writer)
                    wait_for(lambda: len(pactl("list", "short", "sink-inputs")
                                         .stdout.splitlines()) == len(active),
                             "all requested playback streams concurrently")
                    for player in players:
                        if player.wait(timeout=8) != 0:
                            raise RuntimeError("synthetic signal playback failed")
                    for capture in captures.values():
                        capture.terminate()
                    for capture in captures.values():
                        capture.wait(timeout=3)
                    for reader in readers:
                        reader.join(timeout=3)
                        if reader.is_alive():
                            raise RuntimeError("capture reader did not close")
                    measurements = {source: spectrum(data)
                                    for source, data in buffers.items()}
                    passed = all(
                        (metrics[source] >= MIN_SIGNAL if source in active
                         else metrics["peak_rms"] <= MAX_CROSSTALK)
                        and metrics[next(key for key in FREQUENCIES if key != source)]
                        <= MAX_CROSSTALK
                        for source, metrics in measurements.items())
                    cases.append({"active": list(active), "passed": passed,
                                  "concurrent_playback_streams_observed": len(active),
                                  "capture": measurements})
                finally:
                    for process in [*players, *captures.values()]:
                        if process.poll() is None:
                            process.terminate()
                    for process in [*players, *captures.values()]:
                        try:
                            process.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait(timeout=3)
                    for thread in [*readers, *writers]:
                        thread.join(timeout=3)
        finally:
            for child in reversed(children):
                if child.poll() is None:
                    child.terminate()
                try:
                    child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=3)
                for pipe in (child.stdin, child.stdout, child.stderr):
                    if pipe is not None:
                        pipe.close()

    return {
        "passed": all(case["passed"] for case in cases),
        "server": "isolated PulseAudio; two null sinks; no host devices loaded",
        "scope": "synthetic MIC monitor / SYSTEM monitor routing, not physical capture",
        "audio_storage": "memory only; private socket/runtime directory removed",
        "rate_hz": RATE, "format": "s16le mono",
        "frequencies_hz": FREQUENCIES,
        "thresholds": {"min_signal_amplitude": MIN_SIGNAL,
                       "max_crosstalk_amplitude_or_inactive_rms": MAX_CROSSTALK},
        "cases": cases,
        "cleanup": "all child processes reaped before temporary directory removal",
    }


if __name__ == "__main__":
    try:
        result = run_probe()
        print(json.dumps(result, indent=2))
        sys.exit(0 if result["passed"] else 1)
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps({"passed": False, "error": str(error)}, indent=2),
              file=sys.stderr)
        sys.exit(2)
