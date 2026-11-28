"""Flask surface for the focused local lamp/thermal console."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path


def _tail_lines(path: Path, limit: int) -> list[str]:
    """Read only the newest lines without rescanning/copying the whole file."""
    chunks = []
    newlines = 0
    with path.open("rb") as fh:
        fh.seek(0, os.SEEK_END)
        pos = fh.tell()
        while pos > 0 and newlines <= limit:
            step = min(8192, pos)
            pos -= step
            fh.seek(pos)
            chunk = fh.read(step)
            chunks.append(chunk)
            newlines += chunk.count(b"\n")
    data = b"".join(reversed(chunks))
    return data.decode("utf-8", "replace").splitlines()[-limit:]


def _parse_thermal_line(line: str):
    line = line.strip()
    if not line or line.startswith("#"):
        return None
    parts = line.split(",")
    record = {"timestamp": parts[0]}
    for part in parts[1:]:
        key, sep, value = part.partition("=")
        if not sep:
            continue
        key = key.strip()
        value = value.strip()
        if key == "epoch":
            try:
                record[key] = float(value)
            except ValueError:
                record[key] = None
        elif key in {"temp_c", "setpoint_c", "upper_c", "lower_c",
                     "duty", "p", "i", "d"}:
            if value in {"", "null", "None"}:
                record[key] = None
            else:
                try:
                    record[key] = float(value)
                except ValueError:
                    record[key] = None
        elif key in {"temp_age_ms", "link"}:
            try:
                record[key] = int(value)
            except ValueError:
                record[key] = None
        elif key in {"enabled", "overtemp", "temp_valid"}:
            record[key] = value.lower() == "true"
        elif key == "faults":
            try:
                record[key] = int(value, 0)
            except ValueError:
                record[key] = None
        else:
            record[key] = value
    return record


def _downsample(records: list[dict], max_points: int) -> list[dict]:
    """Keep a bounded number of points for long windows (e.g. 8 hours)."""
    if len(records) <= max_points:
        return records
    if max_points < 2:
        return records[-max_points:]
    step = (len(records) - 1) / (max_points - 1)
    out = []
    for i in range(max_points):
        record = records[round(i * step)]
        if not out or record is not out[-1]:
            out.append(record)
    if out[-1] is not records[-1]:
        out[-1] = records[-1]
    return out


def create_console_app(state_fn, history_fn, lamp, thermal, web_dir: Path,
                       port: int, wifi=None, thermal_changed=None,
                       thermal_log_path=None, thermal_log_status=None,
                       thermal_log_control=None):
    from flask import Flask, Response, jsonify, request, send_from_directory

    app = Flask(__name__, static_folder=str(web_dir), static_url_path="/static")
    app.config["WEB_PORT"] = port

    @app.after_request
    def no_cache(response):
        # The console is a live view of the device and is edited in place on the
        # board; never let a browser keep a stale index.html or app.js.
        if (request.path == "/" or request.path.startswith(("/api/", "/static/"))
                or request.path.endswith(".html")):
            response.headers["Cache-Control"] = "no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
        return response

    @app.get("/")
    def index():
        return send_from_directory(web_dir, "index.html")

    @app.get("/api/state")
    def state():
        return jsonify(state_fn())

    @app.get("/api/history")
    def history():
        return jsonify(history_fn())

    @app.post("/api/lamp")
    def lamp_command():
        payload = request.get_json(silent=True) or {}
        try:
            command = str(payload.get("command", "effect"))
            if command == "kws":
                result = lamp.command({"command": "kws"})
            elif command == "off":
                result = lamp.command({"command": "off"})
            elif command == "effect":
                result = lamp.command({
                    "command": "effect",
                    "effect": str(payload.get("effect", "breath")),
                    "target": int(payload.get("target", 0x1FFF)),
                    "brightness": float(payload.get("brightness", 75)),
                })
            else:
                raise ValueError(f"unknown lamp command: {command}")
            return jsonify(state_fn())
        except (TypeError, ValueError) as exc:
            return jsonify({"error": str(exc)}), 400

    @app.get("/api/thermal")
    def thermal_state():
        """Derived tuning (feedforward duty + gains) and limits."""
        return jsonify(state_fn()["thermal"])

    @app.post("/api/thermal")
    def thermal_command():
        """Configure the heater from physical inputs.

        Expected payload: ``ambient_c`` and ``no_heat_junction_c``, optionally
        ``setpoint_c`` / ``margin_c`` / ``max_duty`` / ``enabled``.  The
        feedforward duty, warm-up band and PI gains are derived on the device;
        ``kp`` / ``ki`` / ``kd`` are ignored unless ``engineering_override`` is
        set explicitly (bench bring-up only).
        """
        payload = request.get_json(silent=True) or {}
        try:
            result = thermal.configure(payload)
        except (TypeError, ValueError) as exc:
            return jsonify({"error": str(exc)}), 400
        if thermal_changed is not None:
            try:
                thermal_changed(result)
            except Exception:  # noqa: BLE001
                # A persistence failure must not stop the thermal control loop
                # or reject an otherwise valid operator command.
                app.logger.exception("failed to persist thermal configuration")
        return jsonify(result)

    @app.post("/api/thermal/log")
    def set_thermal_log():
        """Pause/resume the board-local recorder without stopping the service."""
        if thermal_log_control is None:
            return jsonify({"error": "thermal log control unavailable"}), 501
        payload = request.get_json(silent=True) or {}
        if "enabled" not in payload:
            return jsonify({"error": "enabled required"}), 400
        try:
            return jsonify(thermal_log_control(payload))
        except (TypeError, ValueError, OSError) as exc:
            return jsonify({"error": str(exc)}), 500

    @app.get("/api/thermal/log")
    def thermal_log():
        """Newest board-local thermal records for page 06.

        The MaixCAM2 writes thermal.log itself; this endpoint only tails the
        newest records and never depends on the host PC.
        """
        if thermal_log_path is None:
            return jsonify({"error": "thermal log unavailable"}), 404
        log_status = (thermal_log_status()
                      if thermal_log_status is not None else None)
        minutes = None
        points = None
        limit = None
        try:
            if request.args.get("minutes") is not None:
                minutes = float(request.args["minutes"])
                minutes = max(0.1, min(minutes, 24 * 60))
                points = int(request.args.get("points", "1200"))
                points = max(100, min(points, 3000))
                # 2 s samples -> 30 lines/minute; keep 25% margin for gaps.
                tail_lines = min(30000, max(200, int(minutes * 30 * 1.25) + 200))
            else:
                limit = int(request.args.get("limit", "900"))
                limit = max(1, min(limit, 3600))
                tail_lines = limit
        except (TypeError, ValueError):
            return jsonify({
                "error": "minutes/points/limit must be numeric"}), 400

        path = Path(thermal_log_path)
        rotated = path.with_name(path.name + ".1")
        if not path.exists():
            return jsonify({
                "path": str(path), "exists": False, "records": [],
                "recent": [], "returned": 0, "limit": limit,
                "minutes": minutes, "points": points, "size": 0,
                "mtime": None, "rotated": rotated.exists(),
                "logging": log_status,
            })
        try:
            st = path.stat()
            lines = _tail_lines(path, tail_lines)
        except OSError as exc:
            return jsonify({"error": f"read thermal log: {exc}"}), 500
        records = [record for line in lines
                   if (record := _parse_thermal_line(line)) is not None]

        if minutes is not None:
            end_epoch = (records[-1].get("epoch")
                         if records and records[-1].get("epoch") is not None
                         else time.time())
            cutoff = end_epoch - minutes * 60
            selected = [record for record in records
                        if record.get("epoch") is not None
                        and record["epoch"] >= cutoff]
            if not selected:
                selected = records[-1:]
            chart_records = _downsample(selected, points)
            recent = selected[-160:]
            return jsonify({
                "path": str(path),
                "exists": True,
                "size": st.st_size,
                "mtime": st.st_mtime,
                "rotated": rotated.exists(),
                "minutes": minutes,
                "points": points,
                "raw_count": len(selected),
                "returned": len(chart_records),
                "records": chart_records,
                "recent": recent,
                "logging": log_status,
            })

        recent = records[-160:]
        return jsonify({
            "path": str(path),
            "exists": True,
            "size": st.st_size,
            "mtime": st.st_mtime,
            "rotated": rotated.exists(),
            "limit": limit,
            "raw_count": len(records),
            "returned": len(records),
            "records": records,
            "recent": recent,
            "logging": log_status,
        })

    @app.get("/api/wifi")
    def wifi_state():
        """Current association plus the credentials that are configured."""
        if wifi is None:
            return jsonify({"error": "wifi control unavailable"}), 501
        return jsonify(wifi.read_state())

    @app.post("/api/wifi")
    def wifi_command():
        """Overwrite the board's WiFi credentials and reconnect.

        Body: ``{"ssid": "...", "password": "..."}`` (empty password = open
        network).  The reply is sent before the link is reloaded, so a client
        on the old network sees the 202 and then loses the connection on
        purpose -- reconnect to the new network to reach the board again.
        """
        if wifi is None:
            return jsonify({"error": "wifi control unavailable"}), 501
        payload = request.get_json(silent=True) or {}
        try:
            state = wifi.write(str(payload.get("ssid", "")),
                               str(payload.get("password", "")))
        except (TypeError, ValueError, OSError) as exc:
            return jsonify({"error": str(exc)}), 400
        wifi.apply_async()
        return jsonify({
            "accepted": True,
            "message": "已写入，设备将在几秒内重连新网络",
            "wifi": state,
        }), 202

    @app.get("/api/stream")
    def stream():
        def events():
            while True:
                yield "data: " + json.dumps(
                    state_fn(), separators=(",", ":")) + "\n\n"
                time.sleep(0.2)

        return Response(events(), mimetype="text/event-stream")

    @app.get("/api/health")
    def health():
        return jsonify({"ok": True, "port": port})

    return app
