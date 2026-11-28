#!/usr/bin/env python3
"""SPI owner and local lamp/thermal console service for MaixCAM2.

The SenseVoice process runs with ``--no-spi --web-feed`` and writes KWS
READY/TRIGGER lines to stdout.  This process owns the hardware SPI2/CS1 bus,
runs the PI/PID heater loop at 1 Hz, and exposes the focused local waveform
console on port 8080 (MaixCAM2's nginx already owns port 80).

The web page is intentionally not the old preset/effect panel.  It shows:
  * the lamp duty waveform and keyword-recognition state;
  * the heater temperature/duty waveform, PID terms, ambient/anchor context
    and target band.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import select
import signal
import socket
import sys
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path

TEST_DIR = Path(__file__).resolve().parents[1]
APP_DIR = TEST_DIR / "app"
TOOLS_DIR = Path(__file__).resolve().parent
for _path in (TEST_DIR, APP_DIR, TOOLS_DIR):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import stm32_protocol as p  # noqa: E402
from maixcam_spi_link import Stm32SpiLink, SpiTransactionError  # noqa: E402
from thermal_control import ThermalController  # noqa: E402
from web_control import LampController  # noqa: E402
from console_web import create_console_app  # noqa: E402
import wifi_info  # noqa: E402

TRIGGER_RE = re.compile(r"TRIGGER\s+(\S+).*?p=([0-9.]+)")
WEB_DIR = TEST_DIR / "web"


def read_temperature(source="auto"):
    """Read the AX620E thermal zone exposed by the MaixCAM2 kernel."""
    text = Path("/sys/class/thermal/thermal_zone0/temp").read_text(
        encoding="ascii").strip()
    temp_mc = int(text)
    return {
        "temp_mc": temp_mc,
        "temp_c": temp_mc / 1000.0,
        "source": "sysfs",
    }


def available_port(preferred):
    ports = [preferred]
    if preferred != 8080:
        ports.append(8080)
    for port in ports:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("0.0.0.0", port))
            return port
        except OSError:
            continue
        finally:
            sock.close()
    raise RuntimeError("ports 80 and 8080 are both in use")


THERMAL_STATE_FIELDS = (
    "setpoint_c", "margin_c", "ambient_c", "no_heat_junction_c",
    "max_duty", "heat_gain_c_per_full_duty", "determined_at",
    "warmup_hysteresis_c", "warmup_rearm", "integral_window_c",
    "integral_slow_factor", "slope_window_s", "slope_lookahead_s",
    "slope_deadband_c_per_s", "split_heat", "enabled",
    "engineering_override",
)
THERMAL_ENGINEERING_FIELDS = ("kp", "ki", "kd", "hold_duty", "warmup_band_c")


class LocalThermalLog:
    """Append-only local temperature record with one-file rotation.

    This deliberately does not use the web console, SSH or the host PC: the
    MaixCAM2 keeps sampling and writing even when its network disappears.
    """

    def __init__(self, path: Path, max_bytes: int):
        self.path = Path(path)
        self.max_bytes = max(1024, int(max_bytes))
        self._fh = None
        self._lock = threading.Lock()
        self.enabled = True
        self._open()

    def _open(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._fh = self.path.open("a", encoding="utf-8", buffering=1)

    def _rotate_if_needed(self):
        if self._fh is None:
            return
        try:
            size = os.fstat(self._fh.fileno()).st_size
        except OSError:
            size = 0
        if size < self.max_bytes:
            return
        self._fh.close()
        backup = self.path.with_name(self.path.name + ".1")
        os.replace(self.path, backup)
        self._open()

    def write(self, line: str):
        with self._lock:
            if not self.enabled or self._fh is None:
                return
            try:
                self._rotate_if_needed()
                self._fh.write(line.rstrip("\n") + "\n")
                self._fh.flush()
            except (OSError, ValueError) as exc:
                # Logging must never take down the heater control loop.
                print(f"thermal log disabled: {exc}", flush=True)
                try:
                    self._fh.close()
                except OSError:
                    pass
                self._fh = None
                self.enabled = False

    def status(self):
        return {"enabled": self.enabled, "path": str(self.path)}

    def pause(self):
        with self._lock:
            if self._fh is not None:
                try:
                    self._fh.write(
                        "# stopped "
                        f"{datetime.now().astimezone().isoformat(timespec='seconds')}"
                        "\n")
                    self._fh.flush()
                    self._fh.close()
                except OSError:
                    pass
                self._fh = None
            self.enabled = False

    def resume(self):
        with self._lock:
            if self.enabled and self._fh is not None:
                return
            self._open()
            self.enabled = True
            self._fh.write(
                "# resumed "
                f"{datetime.now().astimezone().isoformat(timespec='seconds')}"
                "\n")
            self._fh.flush()

    def close(self):
        with self._lock:
            if self._fh is not None:
                try:
                    self._fh.close()
                except OSError:
                    pass
                self._fh = None
            self.enabled = False


def _atomic_write_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2, sort_keys=True)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def save_thermal_state(path: Path, snapshot: dict):
    """Persist only operator configuration, never live temperature/PID terms."""
    data = {key: snapshot[key] for key in THERMAL_STATE_FIELDS
            if key in snapshot}
    if snapshot.get("engineering_override"):
        data.update({key: snapshot[key]
                     for key in THERMAL_ENGINEERING_FIELDS
                     if key in snapshot})
    data["saved_at"] = datetime.now().astimezone().isoformat(
        timespec="seconds")
    _atomic_write_json(path, data)


def restore_thermal_state(thermal, path: Path):
    """Restore the last operator configuration, including enabled state."""
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        return
    except (OSError, ValueError) as exc:
        print(f"thermal state load failed: {exc}", flush=True)
        return
    if not isinstance(data, dict):
        print("thermal state ignored: JSON object required", flush=True)
        return
    payload = {key: data[key] for key in THERMAL_STATE_FIELDS
               if key in data}
    if data.get("engineering_override"):
        payload.update({key: data[key]
                        for key in THERMAL_ENGINEERING_FIELDS
                        if key in data})
    try:
        snapshot = thermal.configure(payload)
    except (TypeError, ValueError) as exc:
        print(f"thermal state restore failed: {exc}", flush=True)
        return
    print(
        "thermal state restored: "
        f"setpoint={snapshot['setpoint_c']}C "
        f"enabled={snapshot['enabled']} "
        f"max_duty={snapshot['max_duty']}",
        flush=True,
    )


def start_web(state_fn, history_fn, lamp, thermal, preferred,
              thermal_changed=None, thermal_log_path=None,
              thermal_log_status=None, thermal_log_control=None):
    from werkzeug.serving import make_server

    port = available_port(preferred)
    app = create_console_app(
        state_fn, history_fn, lamp, thermal, WEB_DIR, port, wifi_info,
        thermal_changed=thermal_changed,
        thermal_log_path=thermal_log_path,
        thermal_log_status=thermal_log_status,
        thermal_log_control=thermal_log_control)
    server = make_server("0.0.0.0", port, app, threaded=True)

    def serve():
        server.serve_forever()

    threading.Thread(target=serve, name="web", daemon=True).start()
    print(f"WEB http://0.0.0.0:{port}/", flush=True)
    return server, port


def main():
    parser = argparse.ArgumentParser(
        description="STM32 lamp + thermal console service")
    parser.add_argument("--hold", type=float, default=1.2)
    parser.add_argument("--mask", type=lambda x: int(x, 0), default=4)
    parser.add_argument("--frequency", type=int, default=100_000)
    parser.add_argument("--web-port", type=int, default=8080)
    parser.add_argument("--poll-hz", type=float, default=20.0,
                        help="SPI transaction rate in Hz (default 20). "
                             "The bus is bit-banged in kernel space; at 50 Hz "
                             "a single-core board corrupts roughly half the "
                             "seconds with dropped frames. 20 Hz keeps lamp "
                             "animations smooth and the link quiet.")
    parser.add_argument("--no-web", action="store_true")
    parser.add_argument("--temperature-source", choices=("auto", "sysfs", "reg"),
                        default="auto")
    parser.add_argument(
        "--thermal-log", default=str(TEST_DIR / "logs" / "thermal.log"),
        help="local timestamped thermal log (empty disables it)")
    parser.add_argument("--thermal-log-max-bytes", type=int,
                        default=10 * 1024 * 1024)
    parser.add_argument(
        "--thermal-state", default=str(TEST_DIR / "config" / "thermal_state.json"),
        help="persisted operator thermal configuration")
    args = parser.parse_args()
    if not 1.0 <= args.poll_hz <= 100.0:
        parser.error("--poll-hz must be 1..100")
    if args.thermal_log_max_bytes < 1024:
        parser.error("--thermal-log-max-bytes must be >= 1024")
    poll_period = 1.0 / args.poll_hz

    link = Stm32SpiLink(
        frequency=args.frequency, retries=5, retry_delay=0.05,
        settle_time=0.1,
    )
    controller = LampController(link, hold_seconds=args.hold)
    thermal = ThermalController(link)
    thermal_state_path = Path(args.thermal_state)
    thermal_log = None
    if args.thermal_log:
        try:
            thermal_log = LocalThermalLog(
                Path(args.thermal_log), args.thermal_log_max_bytes)
            thermal_log.write(
                "# MaixCAM2 local thermal log "
                f"start={datetime.now().astimezone().isoformat(timespec='seconds')}")
        except OSError as exc:
            print(f"thermal log disabled: {exc}", flush=True)

    thermal_state_lock = threading.Lock()

    def persist_thermal(snapshot):
        try:
            with thermal_state_lock:
                save_thermal_state(thermal_state_path, snapshot)
        except OSError as exc:
            print(f"thermal state save failed: {exc}", flush=True)

    def thermal_log_status():
        if thermal_log is None:
            return {"enabled": False,
                    "path": str(args.thermal_log) if args.thermal_log else ""}
        return thermal_log.status()

    def thermal_log_control(payload):
        if thermal_log is None:
            raise ValueError("thermal log unavailable")
        enabled = bool(payload.get("enabled"))
        if enabled:
            thermal_log.resume()
        else:
            thermal_log.pause()
        return thermal_log.status()

    lamp_history = deque(maxlen=240)       # 12 s at 20 Hz
    thermal_history_max = 300
    kws = {
        "state": "starting",
        "seen": False,
        "last_keyword": None,
        "last_probability": None,
        "last_trigger_at": None,
        "trigger_count": 0,
        "message": "",
    }

    def lamp_snapshot():
        snap = controller.snapshot()
        return {
            "mode": snap["mode"],
            "effect": snap["effect"],
            "brightness": snap["brightness"],
            "target": snap["target"],
            "duties": list(snap["duties"]),
            "active_mask": snap["active_mask"],
            "glyph_state": list(snap["glyph_state"]),
            "link_state": snap["link_state"],
            "fault_flags": snap["fault_flags"],
            "last_event_seq": snap["last_event_seq"],
            "last_control_seq": snap["last_control_seq"],
            "direct_ready": snap["direct_ready"],
            "message": snap["message"],
        }

    def state_fn():
        now = time.monotonic()
        snap = controller.snapshot()
        if not kws["seen"]:
            kws["state"] = "unavailable"
        elif snap["mode"] != "kws":
            kws["state"] = "paused"
        elif controller.gate_until and now < controller.gate_until:
            kws["state"] = "trigger"
        else:
            kws["state"] = "listening"
        return {
            "schema": 2,
            "timestamp": time.time(),
            "link": {
                "state": snap["link_state"],
                "fault_flags": snap["fault_flags"],
                "caps": snap.get("caps", {}),
                "last_control_seq": snap["last_control_seq"],
            },
            "lamp": lamp_snapshot(),
            "kws": dict(kws),
            "thermal": thermal.snapshot(),
        }

    def history_fn():
        return {
            "lamp": list(lamp_history),
            "thermal": list(thermal.history)[-thermal_history_max:],
        }

    web_server = None
    web_port = None
    if not args.no_web:
        web_server, web_port = start_web(
            state_fn, history_fn, controller, thermal, args.web_port,
            thermal_changed=persist_thermal,
            thermal_log_path=Path(args.thermal_log) if args.thermal_log else None,
            thermal_log_status=thermal_log_status,
            thermal_log_control=thermal_log_control)

    stop = False

    def request_stop(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    stdin_fd = sys.stdin.fileno()
    feed_open = True
    buffered = b""
    last_log = 0.0
    last_temp = 0.0
    last_lamp_sample = 0.0
    last_link_state = None
    temp_seq = 0

    try:
        # Never make the web/voice service exit just because the STM32 link is
        # late or a single SPI frame is corrupted.  Keep retrying locally; the
        # last thermal state is restored as soon as the link becomes ACTIVE.
        last_startup_notice = 0.0
        while not stop:
            try:
                status = link.transaction()
            except SpiTransactionError as exc:
                now = time.monotonic()
                if now - last_startup_notice >= 5.0:
                    last_startup_notice = now
                    print(f"startup transaction failed: {exc}", flush=True)
                time.sleep(0.1)
                continue
            controller.tick(status)
            if status.link_state == p.LINK_ACTIVE:
                print(
                    f"startup link={status.link_state} "
                    f"faults=0x{status.fault_flags:04X}",
                    flush=True,
                )
                break
            now = time.monotonic()
            if now - last_startup_notice >= 5.0:
                last_startup_notice = now
                print(
                    f"waiting for STM32 link: state={status.link_state} "
                    f"faults=0x{status.fault_flags:04X}",
                    flush=True,
                )
            time.sleep(0.1)
        if stop:
            return 0

        # Resume the last operator configuration on boot/restart.  A persisted
        # enabled=True keeps the local heater loop running without the PC.
        restore_thermal_state(thermal, thermal_state_path)
        thermal.ensure_link_config()
        print(
            "ready "
            f"web={'off' if args.no_web else web_port} "
            f"direct={'yes' if controller.snapshot()['direct_ready'] else 'no'}",
            flush=True,
        )

        while not stop:
            cycle_start = time.monotonic()
            if feed_open:
                readable, _, _ = select.select(
                    [stdin_fd], [], [], poll_period)
            else:
                readable = []
                time.sleep(poll_period)
            if readable:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    # The voice process may exit (no microphone/model error)
                    # while the web/SPI console must stay available.
                    feed_open = False
                    kws["seen"] = False
                    kws["state"] = "unavailable"
                    print("KWS feed closed; web-only mode", flush=True)
                else:
                    buffered += chunk
                    while b"\n" in buffered:
                        line, buffered = buffered.split(b"\n", 1)
                        text = line.decode("utf-8", "replace")
                        if "KWS" in text or "TRIGGER" in text:
                            kws["seen"] = True
                        match = TRIGGER_RE.search(text)
                        if match:
                            kws["state"] = "trigger"
                            kws["last_keyword"] = match.group(1)
                            kws["last_probability"] = float(match.group(2))
                            kws["last_trigger_at"] = time.time()
                            kws["trigger_count"] += 1
                            controller.on_kws_trigger()
                            print("KWS TRIGGER", flush=True)

            now = time.monotonic()
            if read_temperature is not None and now - last_temp >= 1.0:
                last_temp = now
                try:
                    item = read_temperature(args.temperature_source)
                    temp_seq = (temp_seq + 1) & 0xFFFF
                    link.set_temp(
                        item["temp_mc"], temp_seq, 0, True,
                        0 if item.get("source") == "sysfs" else 1)
                    thermal.sample(
                        item["temp_c"], item["temp_mc"],
                        0 if item.get("source") == "sysfs" else 1,
                        now=now)
                except Exception as exc:  # noqa: BLE001
                    thermal.sample_failed(now)
                    link.set_temp(0, temp_seq, 0, False, 0xFF)
                    print(f"temperature failed: {exc}", flush=True)

            try:
                status = link.transaction()
            except SpiTransactionError as exc:
                print(f"transaction failed: {exc}", flush=True)
                time.sleep(0.05)
                continue

            controller.tick(status)
            # Pace the bus: the frame itself takes ~5 ms of bit-banged time,
            # so free-running the loop both burns CPU and multiplies the
            # chances of a preemption corrupting a frame.
            spent = time.monotonic() - cycle_start
            if spent < poll_period:
                time.sleep(poll_period - spent)
            if status.link_state == p.LINK_ACTIVE:
                thermal.ensure_link_config()
            elif last_link_state == p.LINK_ACTIVE:
                thermal.link_lost()
            last_link_state = status.link_state

            now = time.monotonic()
            if now - last_lamp_sample >= 0.05:
                last_lamp_sample = now
                lamp_state = controller.snapshot()
                lamp_history.append({
                    "t": round(now, 3),
                    "duties": list(lamp_state["duties"]),
                    "active_mask": lamp_state["active_mask"],
                    "gate": bool(controller.gate_until and
                                 now < controller.gate_until),
                })

            if now - last_log >= 2.0:
                last_log = now
                # Pausing the recorder also suppresses the 2 s temperature
                # status line, otherwise it would keep landing in web.log.
                if thermal_log is not None and thermal_log.enabled:
                    snap = controller.snapshot()
                    t = thermal.snapshot()
                    print(
                        f"link={snap['link_state']} mode={snap['mode']} "
                        f"active=0x{snap['active_mask']:X} "
                        f"lamp={snap['brightness']}% "
                        f"temp={t['temp_c']}C heater={t['duty']} "
                        f"enabled={t['enabled']} faults=0x{snap['fault_flags']:04X}",
                        flush=True,
                    )
                    temp_s = ("null" if t.get("temp_c") is None
                              else f"{t['temp_c']:.3f}")
                    thermal_log.write(
                        f"{datetime.now().astimezone().isoformat(timespec='seconds')},"
                        f"epoch={time.time():.3f},temp_c={temp_s},"
                        f"setpoint_c={t.get('setpoint_c')},"
                        f"upper_c={t.get('upper_c')},"
                        f"lower_c={t.get('lower_c')},"
                        f"duty={t.get('duty')},p={t.get('p')},"
                        f"i={t.get('i')},d={t.get('d')},"
                        f"enabled={t.get('enabled')},"
                        f"overtemp={t.get('overtemp')},"
                        f"temp_valid={t.get('temp_valid')},"
                        f"temp_age_ms={t.get('temp_age_ms')},"
                        f"link={snap['link_state']},"
                        f"faults=0x{snap['fault_flags']:04X}"
                    )
            time.sleep(0.02)
    finally:
        try:
            link.set_heater(0, False)
            link.queue_all_off()
            for _ in range(3):
                link.transaction()
                time.sleep(0.05)
        except Exception as exc:  # noqa: BLE001
            print(f"ALL_OFF cleanup failed: {exc}", flush=True)
        finally:
            link.close()
            if web_server is not None:
                web_server.shutdown()
            if thermal_log is not None:
                thermal_log.close()
            print("stopped", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
