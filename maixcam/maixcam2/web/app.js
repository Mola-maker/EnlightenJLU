(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const EFFECT_LABELS = {
    solid: "常亮", breath: "呼吸", wave: "波浪", chase: "追逐",
    sparkle: "星光", theater: "交替", comet: "流星", pulse: "心跳",
  };
  const MODE_LABELS = {
    kws: "关键词待机", direct: "网页波形", off: "关闭",
    firmware: "固件特效",
  };
  const LINK_LABELS = {
    0: "BOOT", 1: "WAIT_HELLO", 2: "ACTIVE", 3: "LOST", 4: "FAULT",
  };
  const KWS_LABELS = {
    starting: "启动中", listening: "监听中", trigger: "已触发",
    paused: "已暂停", unavailable: "未接入",
  };
  const VIEWS = {
    lamp: { eyebrow: "MAIXCAM · STM32 · LAMP WAVEFORM", title: "灯牌波形" },
    heat: { eyebrow: "MAIXCAM · STM32 · HEATER WAVEFORM", title: "加热波形" },
    pid: { eyebrow: "PID · ANCHOR / MARGIN", title: "PID 锚点" },
    kws: { eyebrow: "KWS · KEYWORD RECOGNITION", title: "关键词识别" },
    net: { eyebrow: "WIFI · CREDENTIALS", title: "网络" },
    templog: { eyebrow: "MAIXCAM · BOARD-LOCAL THERMAL LOG", title: "温度日志" },
  };
  let currentView = "lamp";
  const state = {
    link: { state: -1, fault_flags: 0 },
    lamp: {
      mode: "kws", effect: "breath", brightness: 75, duties: Array(13).fill(0),
      target: 0x1fff, active_mask: 0, link_state: -1, last_event_seq: 0,
      direct_ready: false, message: "",
    },
    kws: {
      state: "starting", last_keyword: null, last_probability: null,
      last_trigger_at: null, trigger_count: 0,
    },
    thermal: {
      temp_c: null, temp_valid: false, setpoint_c: 43, margin_c: 3,
      ambient_c: -4, no_heat_junction_c: 21, anchor_c: 21,
      determined_at: "—",
      kp: 60, ki: 1, kd: 0, max_duty: 500, enabled: false,
      hold_duty: 349, warmup_band_c: 3.3, tuning: null,
      duty: 0, p: 0, i: 0, d: 0, overtemp: false,
      slope_c_per_s: null, no_response: false,
    },
  };
  let history = { lamp: [], thermal: [] };
  let lampBars = [];
  let lampDragging = false;
  let brightnessTimer = null;
  let pidDirty = false;
  let stateTimer = null;
  let historyTimer = null;
  let thermalLogRecords = [];
  let thermalLogTableRecords = [];
  let thermalLogMeta = null;
  let thermalLogPaused = false;
  let thermalLogRecording = true;
  let thermalLogLoading = false;
  let thermalLogPending = false;
  let thermalLogLastFetch = 0;
  let thermalLogTimer = null;

  function clamp(value, low, high) {
    return Math.max(low, Math.min(high, value));
  }
  function formatTime(epochSeconds) {
    if (!epochSeconds) return "—";
    return new Date(epochSeconds * 1000).toLocaleTimeString(
      "zh-CN", { hour12: false });
  }
  function toast(text, error = false) {
    const el = $("#toast");
    el.textContent = text;
    el.classList.toggle("error", error);
    el.classList.add("show");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function showView(name) {
    if (!VIEWS[name]) return;
    currentView = name;
    document.querySelectorAll(".mode[data-view]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.view === name);
    });
    if (name === "net") loadWifi();
    if (name === "templog") loadThermalLog(true);
    document.querySelectorAll(".view-card[data-view]").forEach((card) => {
      card.classList.toggle("is-active", card.dataset.view === name);
    });
    $("#viewEyebrow").textContent = VIEWS[name].eyebrow;
    $("#pageTitle").textContent = VIEWS[name].title;
    window.scrollTo({ top: 0, behavior: "smooth" });
    requestAnimationFrame(() => {
      drawLampChart();
      drawHeatChart();
      drawThermalLogChart();
    });
  }

  function buildLampBars() {
    const root = $("#lampBars");
    for (let i = 0; i < 13; i += 1) {
      const cell = document.createElement("div");
      cell.className = "lamp-unit";
      cell.innerHTML = `<i></i><b>${String(i + 1).padStart(2, "0")}</b>`;
      root.appendChild(cell);
      lampBars.push(cell.querySelector("i"));
    }
  }

  function setLinkUI(linkState) {
    const active = linkState === 2;
    ["#railDot", "#connectionDot"].forEach((sel) => {
      const el = $(sel);
      el.classList.toggle("online", active);
      el.classList.toggle("offline", !active);
    });
    $("#railLink").textContent = active ? "SPI 在线" : "SPI 未连接";
    $("#connectionText").textContent = active ? "已连接" : "连接中断";
    $("#footerState").textContent = active
      ? `SPI ${LINK_LABELS[linkState]} · 实时`
      : `SPI ${LINK_LABELS[linkState] || "等待"}`;
  }

  function renderLamp() {
    const lamp = state.lamp;
    const duties = lamp.duties || [];
    for (let i = 0; i < lampBars.length; i += 1) {
      const level = clamp(Number(duties[i] || 0) / 1000, 0, 1);
      lampBars[i].style.setProperty("--level", level.toFixed(3));
    }
    if (!lampDragging) {
      $("#brightness").value = String(lamp.brightness);
      $("#brightnessValue").textContent = `${lamp.brightness}%`;
    }
    const mode = lamp.mode;
    $("#effectSelect").value = EFFECT_LABELS[lamp.effect] ? lamp.effect : "breath";
    $("#effectLabel").textContent = mode === "kws" ? "关键词待机"
      : MODE_LABELS[mode] === "关闭" ? "关闭"
        : (EFFECT_LABELS[lamp.effect] || lamp.effect);
    const activeMask = Number(lamp.active_mask || 0);
    $("#lampState").textContent = mode === "kws"
      ? `待机呼吸 · ${lamp.brightness}%`
      : `${MODE_LABELS[mode] || mode} · 活动 0x${activeMask.toString(16)}`;
    $("#lampMeta").textContent = `PWM1–PWM13 · ${lamp.direct_ready ? "直控已启用" : "直控待升级"}`;
    $("#lampSeq").textContent = `event ${lamp.last_event_seq || 0}`;
  }

  function renderKws() {
    const kws = state.kws;
    const pill = $("#kwsPill");
    pill.className = `status-pill ${kws.state || "starting"}`;
    pill.textContent = KWS_LABELS[kws.state] || kws.state || "等待数据";
    if (kws.state === "unavailable") {
      $("#kwsKeyword").textContent = "KWS 未接入";
      $("#kwsDetail").textContent = "未检测到 KWS 日志，请确认 USB 麦克风和 KWS 进程。";
    } else if (kws.last_keyword) {
      $("#kwsKeyword").textContent = `${kws.last_keyword} · 已识别`;
      const probability = kws.last_probability == null
        ? "" : ` · p=${Number(kws.last_probability).toFixed(3)}`;
      $("#kwsDetail").textContent = `最后一次触发${probability}`;
    } else {
      $("#kwsKeyword").textContent = state.lamp.mode === "kws" ? "等待关键词" : "关键词已暂停";
      $("#kwsDetail").textContent = state.lamp.mode === "kws"
        ? "请说「长春」" : "网页灯效模式不会触发关键词";
    }
    $("#kwsCount").textContent = `触发 ${kws.trigger_count || 0} 次`;
    $("#kwsLast").textContent = kws.last_trigger_at
      ? `最近 ${formatTime(kws.last_trigger_at)}` : "—";
  }

  function renderThermal() {
    const t = state.thermal;
    const temp = t.temp_valid && t.temp_c != null ? Number(t.temp_c) : null;
    $("#tempNow").textContent = temp == null ? "—" : temp.toFixed(2);
    $("#targetNow").textContent = `${Number(t.setpoint_c).toFixed(1)} / ±${Number(t.margin_c).toFixed(1)}`;
    $("#dutyNow").textContent = String(Math.round(Number(t.duty) || 0));
    $("#ambientShown").textContent = `${Number(t.ambient_c).toFixed(1)} °C`;
    const noHeat = t.no_heat_junction_c != null ? t.no_heat_junction_c : t.anchor_c;
    $("#noHeatShown").textContent = `${Number(noHeat).toFixed(1)} °C`;
    const tuning = t.tuning || {};
    const selfHeat = tuning.self_heat_c != null
      ? Number(tuning.self_heat_c) : Number(noHeat) - Number(t.ambient_c);
    $("#selfHeatShown").textContent = `${selfHeat.toFixed(1)} °C`;
    $("#setpointShown").textContent = `${Number(t.setpoint_c).toFixed(1)} °C`;
    $("#marginShown").textContent = `±${Number(t.margin_c).toFixed(1)} °C`;
    $("#holdDutyShown").textContent = `${Math.round(Number(t.hold_duty) || 0)} ‰`;
    // Derived, read-only: the operator never tunes these.
    $("#kpShown").textContent = Number(t.kp).toFixed(1);
    $("#kiShown").textContent = Number(t.ki).toFixed(2);
    $("#bandShown").textContent = `${Number(t.warmup_band_c || 0).toFixed(1)} °C`;
    $("#expectedMaxShown").textContent = tuning.expected_max_c == null
      ? "—"
      : `${Number(tuning.expected_max_c).toFixed(1)} °C`;
    const warnings = Array.isArray(tuning.warnings) ? tuning.warnings : [];
    const warningBox = $("#tuningWarning");
    warningBox.textContent = warnings.length ? warnings.join("；") : "";
    warningBox.style.color = warnings.length ? "var(--warn, #d97706)" : "";
    $("#pTerm").textContent = Number(t.p || 0).toFixed(1);
    $("#iTerm").textContent = Number(t.i || 0).toFixed(1);
    $("#dTerm").textContent = Number(t.d || 0).toFixed(1);
    const slope = t.slope_c_per_s;
    $("#slopeTerm").textContent = slope == null
      ? "—"
      : `${Number(slope) >= 0 ? "+" : ""}${Number(slope).toFixed(3)} °C/s`;
    $("#pidStatus").textContent = t.enabled
      ? (t.overtemp ? "过温保护" : "运行中") : "未使能";
    $("#pidStatus").className = `small-status ${t.enabled ? (t.overtemp ? "warn" : "on") : ""}`;
    $("#pidNote").textContent = t.no_response
      ? "加热已输出但结温无明显上升，请检查热耦合/加热电源。"
      : `按 ${Number(t.ambient_c).toFixed(1)} °C 环境、无加热 ${Number(noHeat).toFixed(1)} °C 自动整定；前馈 ${Math.round(Number(t.hold_duty) || 0)} ‰。`;
    $("#heatState").textContent = t.enabled
      ? (t.overtemp ? "过温保护 · HEAT=0" : "PID 运行中") : "加热未使能";
    $("#tempAge").textContent = t.temp_valid
      ? `温度 ${temp == null ? "—" : temp.toFixed(2)} °C · 采样 ${t.temp_age_ms == null ? "—" : Math.round(t.temp_age_ms)} ms`
      : "温度无效/过期";
    const enable = $("#heaterEnable");
    if (document.activeElement !== enable) enable.checked = Boolean(t.enabled);
    if (!pidDirty) {
      $("#ambientInput").value = t.ambient_c;
      $("#noHeatInput").value = noHeat;
      $("#setpointInput").value = t.setpoint_c;
      $("#marginInput").value = t.margin_c;
      $("#maxInput").value = t.max_duty;
    }
  }

  let wifiTimer = null;

  function renderWifiMeta(data) {
    const d = data || {};
    const ip = d.ip || "无 IP";
    const ssid = d.current_ssid || "未连接";
    const el = $("#railMeta");
    if (el) el.textContent = `IP ${ip} · ${ssid}`;
    document.title = ip === "无 IP"
      ? "JLU Lamp + Thermal Console"
      : `${ip} · JLU Console`;
  }

  function fetchWifiMeta() {
    fetch("/api/wifi", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d) renderWifiMeta(d); })
      .catch(() => {});
  }

  let wifiPoll = null;

  function renderWifi(data) {
    const d = data || {};
    $("#netSsidShown").textContent = d.current_ssid || "未连接";
    $("#netIpShown").textContent = d.ip || "—";
    $("#netSavedShown").textContent = d.configured_ssid || "未配置";
    $("#netOpenShown").textContent = d.open_network ? "开放网络" : "WPA2";
    const linked = Boolean(d.current_ssid);
    $("#netStatus").textContent = linked
      ? (d.current_ssid === d.configured_ssid ? "已连接" : "连着其它网络")
      : "未连接";
    $("#netStatus").className = `small-status ${linked ? "on" : "warn"}`;
    if (document.activeElement !== $("#wifiSsidInput")) {
      $("#wifiSsidInput").value = d.configured_ssid || "";
    }
  }

  function loadWifi() {
    fetch("/api/wifi", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => { renderWifi(d); renderWifiMeta(d); })
      .catch(() => {
        $("#netStatus").textContent = "不支持";
        $("#netStatus").className = "small-status warn";
        $("#wifiNote").textContent = "该设备未启用网络设置接口。";
      });
  }

  function applyWifi() {
    const ssid = $("#wifiSsidInput").value.trim();
    const password = $("#wifiPassInput").value;
    if (!ssid) {
      toast("SSID 不能为空", true);
      return;
    }
    if (password && (password.length < 8 || password.length > 63)) {
      toast("WPA 密码需 8-63 位；开放网络请留空", true);
      return;
    }
    if (!window.confirm(`保存并重连到 "${ssid}"？\n\n当前连接会断开，` +
                        `需要把电脑也切到该热点后再用新 IP 打开本页。`)) {
      return;
    }
    $("#wifiNote").textContent = "正在写入并重连…";
    postJson("/api/wifi", { ssid, password })
      .then((data) => {
        $("#wifiPassInput").value = "";
        renderWifi(data.wifi);
        $("#wifiNote").textContent = data.message || "已写入";
        toast("已保存，设备正在重连新网络");
      })
      .catch((e) => {
        $("#wifiNote").textContent = "";
        toast(e.message, true);
      });
  }

  function render() {
    setLinkUI(state.link.state);
    renderLamp();
    renderKws();
    renderThermal();
    drawLampChart();
    drawHeatChart();
    $("#updatedAt").innerHTML = `<i></i>${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
  }

  function applyState(next) {
    if (!next || typeof next !== "object") return;
    if (next.link) state.link = next.link;
    if (next.lamp) state.lamp = { ...state.lamp, ...next.lamp };
    if (next.kws) state.kws = { ...state.kws, ...next.kws };
    if (next.thermal) state.thermal = { ...state.thermal, ...next.thermal };
    render();
  }

  function resizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, width: rect.width, height: rect.height };
  }

  function themeColor(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function drawLampChart() {
    const canvas = $("#lampCanvas");
    const size = resizeCanvas(canvas);
    if (!size) return;
    const { ctx, width, height } = size;
    const left = 31, right = 6, top = 7, bottom = 16;
    const rows = 13;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    ctx.clearRect(0, 0, width, height);
    const line = themeColor("--line");
    const muted = themeColor("--muted");
    const accent = themeColor("--accent");
    ctx.font = "9px 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.textBaseline = "middle";
    for (let r = 0; r < rows; r += 1) {
      const y = top + r * plotH / rows;
      ctx.fillStyle = line;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(left, y, plotW, 1);
      ctx.globalAlpha = 1;
      ctx.fillStyle = muted;
      ctx.fillText(`P${String(r + 1).padStart(2, "0")}`, 2, y + plotH / rows / 2);
    }
    const entries = history.lamp || [];
    if (entries.length < 2) {
      ctx.fillStyle = muted;
      ctx.textAlign = "center";
      ctx.fillText("等待灯牌波形数据…", left + plotW / 2, top + plotH / 2);
      ctx.textAlign = "start";
      return;
    }
    const lastT = entries[entries.length - 1].t;
    const firstT = lastT - 10;
    const visible = entries.filter((e) => e.t >= firstT);
    const startT = visible.length ? visible[0].t : firstT;
    const span = Math.max(0.1, lastT - startT);
    const rowH = plotH / rows;
    for (let n = 0; n < visible.length; n += 1) {
      const e = visible[n];
      const x0 = left + (e.t - startT) / span * plotW;
      const nextT = visible[n + 1] ? visible[n + 1].t : lastT;
      const x1 = left + (nextT - startT) / span * plotW;
      const w = Math.max(1, x1 - x0 + 0.6);
      for (let r = 0; r < rows; r += 1) {
        const level = clamp(Number(e.duties?.[r] || 0) / 1000, 0, 1);
        ctx.fillStyle = accent;
        ctx.globalAlpha = 0.08 + level * 0.82;
        ctx.fillRect(x0, top + r * rowH + 1, w, Math.max(1, rowH - 2));
      }
      if (e.gate) {
        ctx.globalAlpha = 0.7;
        ctx.fillStyle = themeColor("--green");
        ctx.fillRect(x0, top, 1, plotH);
      }
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = muted;
    ctx.fillText("−10s", left, height - 5);
    ctx.textAlign = "center";
    ctx.fillText("−5s", left + plotW / 2, height - 5);
    ctx.textAlign = "right";
    ctx.fillText("now", width - 2, height - 5);
    ctx.textAlign = "start";
  }

  function drawHeatChart() {
    const canvas = $("#heatCanvas");
    const size = resizeCanvas(canvas);
    if (!size) return;
    const { ctx, width, height } = size;
    const left = 35, right = 34, top = 8, bottom = 17;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    ctx.clearRect(0, 0, width, height);
    const line = themeColor("--line");
    const muted = themeColor("--muted");
    const accent = themeColor("--accent");
    const gold = themeColor("--gold");
    const green = themeColor("--green");
    const entries = (history.thermal || []).filter((e) => e.temp_c != null);
    const t = state.thermal;
    const upper = Number(t.setpoint_c) + Number(t.margin_c);
    const lower = Number(t.setpoint_c) - Number(t.margin_c);
    let minT = lower - 2;
    let maxT = upper + 2;
    for (const e of entries) {
      minT = Math.min(minT, e.temp_c);
      maxT = Math.max(maxT, e.temp_c);
    }
    if (maxT - minT < 8) maxT = minT + 8;
    const lastT = entries.length ? entries[entries.length - 1].t : 0;
    const startT = lastT - 60;
    const span = 60;
    const x = (time) => left + (time - startT) / span * plotW;
    const yT = (temp) => top + (maxT - temp) / (maxT - minT) * plotH;
    const yD = (duty) => top + (1 - duty / 1000) * plotH;

    ctx.font = "9px 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.textBaseline = "middle";
    for (let i = 0; i <= 4; i += 1) {
      const y = top + i * plotH / 4;
      ctx.fillStyle = line;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(left, y, plotW, 1);
      ctx.globalAlpha = 1;
      ctx.fillStyle = muted;
      ctx.textAlign = "right";
      ctx.fillText(`${(maxT - i * (maxT - minT) / 4).toFixed(0)}°`, left - 4, y);
      ctx.textAlign = "left";
      ctx.fillText(`${100 - i * 25}%`, left + plotW + 4, y);
    }
    ctx.textAlign = "start";

    if (entries.length < 2) {
      ctx.fillStyle = muted;
      ctx.textAlign = "center";
      ctx.fillText("等待加热/温度数据…", left + plotW / 2, top + plotH / 2);
      ctx.textAlign = "start";
      return;
    }

    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.08;
    ctx.fillRect(left, yT(upper), plotW, Math.max(1, yT(lower) - yT(upper)));
    ctx.globalAlpha = 1;

    ctx.strokeStyle = green;
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, yT(upper));
    ctx.lineTo(left + plotW, yT(upper));
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(left, yT(lower));
    ctx.lineTo(left + plotW, yT(lower));
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = gold;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    entries.forEach((e, i) => {
      const px = x(e.t);
      const py = yD(Number(e.duty || 0));
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    entries.forEach((e, i) => {
      const px = x(e.t);
      const py = yT(Number(e.temp_c));
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.fillStyle = muted;
    ctx.textAlign = "left";
    ctx.fillText("−60s", left, height - 5);
    ctx.textAlign = "center";
    ctx.fillText("−30s", left + plotW / 2, height - 5);
    ctx.textAlign = "right";
    ctx.fillText("now", width - 2, height - 5);
    ctx.textAlign = "start";
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }

  function formatLogClock(epochSeconds) {
    if (!epochSeconds) return "—";
    return new Date(epochSeconds * 1000).toLocaleTimeString("zh-CN", {
      hour12: false, hour: "2-digit", minute: "2-digit",
    });
  }

  function formatLogSpan(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "—";
    if (seconds < 60) return `${Math.round(seconds)} 秒`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
    return `${(seconds / 3600).toFixed(1)} 小时`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function drawThermalLogChart() {
    const canvas = $("#tempLogCanvas");
    const size = resizeCanvas(canvas);
    if (!size) return;
    const { ctx, width, height } = size;
    const left = 37, right = 35, top = 9, bottom = 19;
    const plotW = width - left - right;
    const plotH = height - top - bottom;
    ctx.clearRect(0, 0, width, height);
    const line = themeColor("--line");
    const muted = themeColor("--muted");
    const accent = themeColor("--accent");
    const gold = themeColor("--gold");
    const green = themeColor("--green");

    const records = thermalLogRecords.filter(
      (r) => r.temp_c != null && Number.isFinite(Number(r.epoch)));
    ctx.font = "9px 'Segoe UI', 'PingFang SC', sans-serif";
    ctx.textBaseline = "middle";
    if (records.length < 2) {
      ctx.fillStyle = muted;
      ctx.textAlign = "center";
      ctx.fillText("等待板载温度日志…", left + plotW / 2, top + plotH / 2);
      ctx.textAlign = "start";
      return;
    }

    const first = records[0];
    const last = records[records.length - 1];
    const startT = Number(first.epoch);
    const endT = Number(last.epoch);
    const span = Math.max(1, endT - startT);
    const setpoint = Number(last.setpoint_c ?? state.thermal.setpoint_c);
    const margin = Number(state.thermal.margin_c ?? 3);
    const upper = setpoint + margin;
    const lower = setpoint - margin;
    let minT = lower - 2;
    let maxT = upper + 2;
    for (const r of records) {
      minT = Math.min(minT, Number(r.temp_c));
      maxT = Math.max(maxT, Number(r.temp_c));
    }
    if (maxT - minT < 4) maxT = minT + 4;
    const x = (epoch) => left + (Number(epoch) - startT) / span * plotW;
    const yT = (temp) => top + (maxT - temp) / (maxT - minT) * plotH;
    const yD = (duty) => top + (1 - clamp(Number(duty) / 1000, 0, 1)) * plotH;

    for (let i = 0; i <= 4; i += 1) {
      const y = top + i * plotH / 4;
      ctx.fillStyle = line;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(left, y, plotW, 1);
      ctx.globalAlpha = 1;
      ctx.fillStyle = muted;
      ctx.textAlign = "right";
      ctx.fillText(`${(maxT - i * (maxT - minT) / 4).toFixed(0)}°`, left - 4, y);
      ctx.textAlign = "left";
      ctx.fillText(`${100 - i * 25}%`, left + plotW + 4, y);
    }
    ctx.textAlign = "start";

    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.08;
    ctx.fillRect(left, yT(upper), plotW,
                 Math.max(1, yT(lower) - yT(upper)));
    ctx.globalAlpha = 1;

    ctx.strokeStyle = green;
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    for (const target of [upper, lower]) {
      ctx.beginPath();
      ctx.moveTo(left, yT(target));
      ctx.lineTo(left + plotW, yT(target));
      ctx.stroke();
    }
    ctx.setLineDash([]);

    ctx.strokeStyle = gold;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    records.forEach((r, i) => {
      const px = x(r.epoch);
      const py = yD(r.duty);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    records.forEach((r, i) => {
      const px = x(r.epoch);
      const py = yT(Number(r.temp_c));
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.stroke();

    ctx.fillStyle = muted;
    ctx.textAlign = "left";
    ctx.fillText(formatLogClock(startT), left, height - 5);
    ctx.textAlign = "center";
    ctx.fillText(formatLogClock(startT + span / 2),
                 left + plotW / 2, height - 5);
    ctx.textAlign = "right";
    ctx.fillText(formatLogClock(endT), width - 2, height - 5);
    ctx.textAlign = "start";
  }

  function updateThermalLogRecordingUI() {
    const button = $("#logRecordToggle");
    const label = $("#logRecordState");
    if (button) button.textContent = thermalLogRecording ? "停止记录" : "开始记录";
    if (label) {
      label.textContent = thermalLogRecording ? "记录中" : "已停止";
      label.className = thermalLogRecording ? "recording" : "stopped";
    }
  }

  function renderThermalLogTable() {
    const body = $("#logTableBody");
    const rows = thermalLogTableRecords.slice(-160).reverse();
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="7" class="log-empty">等待板载日志数据…</td></tr>';
      return;
    }
    body.innerHTML = rows.map((r) => {
      const temp = r.temp_c != null && Number.isFinite(Number(r.temp_c))
        ? Number(r.temp_c).toFixed(2) : "—";
      const target = r.setpoint_c != null && Number.isFinite(Number(r.setpoint_c))
        ? Number(r.setpoint_c).toFixed(1) : "—";
      const duty = r.duty != null && Number.isFinite(Number(r.duty))
        ? String(Math.round(Number(r.duty))) : "—";
      const stateLabel = r.overtemp ? "过温" : (r.enabled ? "加热" : "关闭");
      const stateClass = r.overtemp ? "is-warn" : (r.enabled ? "is-on" : "");
      const link = r.link == null ? "—" : (LINK_LABELS[r.link] || r.link);
      const fault = r.faults != null && Number.isFinite(Number(r.faults))
        ? `0x${Number(r.faults).toString(16).padStart(4, "0")}` : "—";
      const time = r.epoch ? formatTime(r.epoch) : (r.timestamp || "—");
      return `<tr>
        <td>${escapeHtml(time)}</td>
        <td>${temp} °C</td>
        <td>${target} °C</td>
        <td>${duty} ‰</td>
        <td class="${stateClass}">${stateLabel}</td>
        <td>${escapeHtml(link)}</td>
        <td>${fault}</td>
      </tr>`;
    }).join("");
  }

  function renderThermalLog(meta) {
    const records = thermalLogRecords;
    const latest = records[records.length - 1];
    const rawCount = meta && Number.isFinite(Number(meta.raw_count))
      ? Number(meta.raw_count) : records.length;
    $("#logTempNow").textContent = latest && latest.temp_c != null
      ? Number(latest.temp_c).toFixed(2) : "—";
    $("#logCount").textContent = String(rawCount);
    const first = records[0];
    const span = first && latest && first.epoch && latest.epoch
      ? Number(latest.epoch) - Number(first.epoch) : 0;
    $("#logSpan").textContent = formatLogSpan(span);
    const selected = $("#logLimit").selectedOptions[0];
    $("#logRangeLabel").textContent = selected ? selected.textContent : "—";
    if (!meta || !meta.exists) {
      $("#logMeta").textContent = "板载日志文件尚未生成";
      $("#logPath").textContent = meta && meta.path
        ? meta.path : "/root/JLU_LEDLAB/logs/thermal.log";
    } else {
      const updated = latest && latest.epoch
        ? ` · 更新 ${formatTime(latest.epoch)}` : "";
      $("#logMeta").textContent =
        `${formatBytes(meta.size)} · ${rawCount} 条 / 图中 ${records.length} 点` +
        ` · ${meta.rotated ? "含轮转文件" : "当前文件"}${updated}`;
      $("#logPath").textContent = meta.path || "/root/JLU_LEDLAB/logs/thermal.log";
    }
    if (meta && meta.logging) {
      thermalLogRecording = Boolean(meta.logging.enabled);
      updateThermalLogRecordingUI();
    }
    renderThermalLogTable();
  }

  async function loadThermalLog(force = false) {
    if (!force && (currentView !== "templog" || thermalLogPaused)) return;
    if (thermalLogLoading) {
      if (force) thermalLogPending = true;
      return;
    }
    const minutes = Number($("#logLimit").value) || 30;
    const intervalMs = minutes >= 480 ? 30000
      : minutes >= 120 ? 15000 : minutes >= 60 ? 10000 : 5000;
    if (!force && Date.now() - thermalLogLastFetch < intervalMs) return;
    const points = minutes >= 480 ? 1400 : minutes >= 120 ? 1000 : 700;
    if (force) {
      thermalLogRecords = [];
      thermalLogTableRecords = [];
      $("#logTempNow").textContent = "—";
      $("#logCount").textContent = "—";
      $("#logSpan").textContent = "—";
      $("#logMeta").textContent = "正在读取板载日志…";
      renderThermalLogTable();
      drawThermalLogChart();
    }
    thermalLogLoading = true;
    thermalLogLastFetch = Date.now();
    try {
      const response = await fetch(
        `/api/thermal/log?minutes=${minutes}&points=${points}`,
        { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      thermalLogRecords = Array.isArray(data.records) ? data.records : [];
      thermalLogTableRecords = Array.isArray(data.recent)
        ? data.recent : thermalLogRecords;
      renderThermalLog(data);
      drawThermalLogChart();
    } catch (e) {
      $("#logMeta").textContent = `读取日志失败：${e.message}`;
    } finally {
      thermalLogLoading = false;
      if (thermalLogPending) {
        thermalLogPending = false;
        loadThermalLog(true);
      }
    }
  }

  async function fetchState() {
    try {
      const response = await fetch("/api/state", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      applyState(await response.json());
    } catch (_) {
      setLinkUI(-1);
    }
  }

  async function fetchHistory() {
    try {
      const response = await fetch("/api/history", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      history = await response.json();
      drawLampChart();
      drawHeatChart();
    } catch (_) {
      /* state polling shows the connection error */
    }
  }

  async function postJson(url, payload) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  function applyEffect() {
    const effect = $("#effectSelect").value;
    const brightness = Number($("#brightness").value);
    postJson("/api/lamp", {
      command: "effect", effect, target: 0x1fff, brightness,
    }).then(applyState).catch((e) => toast(e.message, true));
  }

  function applyPid() {
    // Only physical inputs: the device derives feedforward duty, band and gains.
    const payload = {
      ambient_c: Number($("#ambientInput").value),
      no_heat_junction_c: Number($("#noHeatInput").value),
      setpoint_c: Number($("#setpointInput").value),
      margin_c: Number($("#marginInput").value),
      max_duty: Number($("#maxInput").value),
      enabled: $("#heaterEnable").checked,
    };
    postJson("/api/thermal", payload)
      .then((data) => {
        pidDirty = false;
        applyState({ thermal: data });
        toast("参数已应用，加热策略已自动整定");
      })
      .catch((e) => toast(e.message, true));
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("jlu-theme", theme);
    drawLampChart();
    drawHeatChart();
    drawThermalLogChart();
  }

  buildLampBars();
  const initialTheme = localStorage.getItem("jlu-theme")
    || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  setTheme(initialTheme);

  document.querySelectorAll(".mode[data-view]").forEach((button) => {
    button.addEventListener("click", () => showView(button.dataset.view));
  });
  showView(currentView);

  $("#themeButton").addEventListener("click", () => {
    setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });
  $("#refreshButton").addEventListener("click", () => {
    fetchState();
    fetchHistory();
    if (currentView === "templog") loadThermalLog(true);
    toast("已刷新");
  });

  $("#effectSelect").addEventListener("change", applyEffect);
  $("#kwsButton").addEventListener("click", () => {
    postJson("/api/lamp", { command: "kws" })
      .then(applyState)
      .then(() => toast("已恢复关键词待机"))
      .catch((e) => toast(e.message, true));
  });

  $("#brightness").addEventListener("pointerdown", () => { lampDragging = true; });
  $("#brightness").addEventListener("pointerup", () => { lampDragging = false; });
  $("#brightness").addEventListener("input", () => {
    lampDragging = true;
    $("#brightnessValue").textContent = `${$("#brightness").value}%`;
    clearTimeout(brightnessTimer);
    brightnessTimer = setTimeout(() => {
      lampDragging = false;
      applyEffect();
    }, 140);
  });

  $("#heaterEnable").addEventListener("change", () => {
    postJson("/api/thermal", { enabled: $("#heaterEnable").checked })
      .then((data) => {
        applyState({ thermal: data });
        toast($("#heaterEnable").checked ? "加热已使能" : "加热已关闭");
      })
      .catch((e) => {
        $("#heaterEnable").checked = !$("#heaterEnable").checked;
        toast(e.message, true);
      });
  });

  $("#pidForm").addEventListener("input", () => { pidDirty = true; });
  $("#applyPid").addEventListener("click", applyPid);
  $("#applyWifi").addEventListener("click", applyWifi);
  $("#logLimit").addEventListener("change", () => {
    const selected = $("#logLimit").selectedOptions[0];
    $("#logRangeLabel").textContent = selected ? selected.textContent : "—";
    loadThermalLog(true);
  });
  $("#logRefresh").addEventListener("click", () => loadThermalLog(true));
  $("#logPause").addEventListener("click", () => {
    thermalLogPaused = !thermalLogPaused;
    $("#logPause").textContent = thermalLogPaused ? "继续刷新" : "暂停刷新";
    if (!thermalLogPaused) loadThermalLog(true);
  });
  $("#logRecordToggle").addEventListener("click", async () => {
    const next = !thermalLogRecording;
    $("#logRecordToggle").disabled = true;
    try {
      const data = await postJson("/api/thermal/log", { enabled: next });
      thermalLogRecording = Boolean(data.enabled);
      updateThermalLogRecordingUI();
      toast(next ? "温度日志已恢复记录" : "温度日志已停止记录");
      if (next) loadThermalLog(true);
    } catch (e) {
      toast(e.message, true);
    } finally {
      $("#logRecordToggle").disabled = false;
    }
  });

  window.addEventListener("resize", () => {
    drawLampChart();
    drawHeatChart();
    drawThermalLogChart();
  });

  fetchState().then(fetchHistory);
  // 单核板上 /api/state 要序列化整份状态、/api/history 要序列化数分钟波形，
  // 250 ms 轮询会把 CPU 占满并让 bit-bang SPI 丢帧，这里降到 1 s / 3 s。
  stateTimer = setInterval(fetchState, 1000);
  historyTimer = setInterval(fetchHistory, 3000);
  thermalLogTimer = setInterval(() => loadThermalLog(false), 5000);
  // 设备 IP 常显在左侧栏底部：换热点/换网段时不用翻页或登 shell 就能看到
  fetchWifiMeta();
  wifiTimer = setInterval(fetchWifiMeta, 10000);
})();
