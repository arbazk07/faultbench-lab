import { PRESET_PROFILES, WorkbenchSimulator, generateResilienceCode } from "./engine/workbench.mjs";

const $ = (id) => document.getElementById(id);

const state = {
  activePreset: "retry_storm",
  paused: false,
  audioOn: false,
  audioCtx: null,
  hoverTickIdx: null,
  activeDrawer: "codegen"
};

const sim = new WorkbenchSimulator(PRESET_PROFILES.retry_storm.config, { seed: 2026 });

// Warm up 68 ticks so oscilloscope opens with a full-width live waveform
for (let i = 0; i < 68; i++) sim.stepTick();

function withTransition(fn, focusTargetId = null) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.startViewTransition || reduced) {
    fn();
    if (focusTargetId) $(focusTargetId)?.focus({ preventScroll: true });
    return;
  }
  const vt = document.startViewTransition(() => fn());
  if (focusTargetId) {
    vt.finished.finally(() => $(focusTargetId)?.focus({ preventScroll: true }));
  }
}

function playClick(freq = 820, durSec = 0.018, type = "triangle") {
  if (!state.audioOn) return;
  try {
    if (!state.audioCtx) state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = state.audioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durSec);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + durSec);
  } catch {
    // Ignore autoplay restriction errors
  }
}

function syncSliderFill(input) {
  input.style.setProperty("--attr-min", input.min || 0);
  input.style.setProperty("--attr-max", input.max || 100);
  input.style.setProperty("--control-value", input.value);
}

function syncControlsFromConfig() {
  const c = sim.config;
  const pairs = [
    ["slRps", "outRps", c.incomingRps, `${c.incomingRps} RPS`],
    ["slFault", "outFault", c.upstreamFaultPct, `${c.upstreamFaultPct}%`],
    ["slTimeout", "outTimeout", c.timeoutMs, `${c.timeoutMs} ms`],
    ["slRetries", "outRetries", c.maxRetries, `${c.maxRetries}x`],
    ["slTrip", "outTrip", c.tripThresholdPct, `${c.tripThresholdPct}%`],
    ["slLimit", "outLimit", c.rateLimitRps, `${c.rateLimitRps} RPS`]
  ];
  for (const [id, outId, val, text] of pairs) {
    const el = $(id);
    el.value = String(val);
    $(outId).textContent = text;
    syncSliderFill(el);
  }
  $("swJitter").checked = Boolean(c.fullJitter);
  $("swBreaker").checked = Boolean(c.circuitBreaker);
  $("swRate").checked = Boolean(c.rateLimitOn);
  $("swFallback").checked = Boolean(c.fallbackOn);
  updatePatchboardVisuals();
  renderCodegen();
}

function updatePatchboardVisuals() {
  const c = sim.config;
  $("nodeInRps").textContent = `${c.incomingRps} RPS`;

  const setPatch = (id, stateId, armed, tripped, text) => {
    const el = $(id);
    el.classList.toggle("armed", armed && !tripped);
    el.classList.toggle("tripped", tripped);
    $(stateId).textContent = text;
  };

  setPatch("patchRate", "stateRate", c.rateLimitOn, false, c.rateLimitOn ? `CAP ${c.rateLimitRps} RPS` : "BYPASSED");
  setPatch("patchJitter", "stateJitter", c.fullJitter, !c.fullJitter && c.maxRetries >= 2, c.fullJitter ? `JITTER (${c.maxRetries}x)` : `FIXED (${c.maxRetries}x)`);
  setPatch(
    "patchBreaker",
    "stateBreaker",
    c.circuitBreaker,
    c.circuitBreaker && sim.circuitState === "OPEN",
    !c.circuitBreaker ? "BYPASSED" : `${sim.circuitState} @${c.tripThresholdPct}%`
  );
  setPatch("patchFallback", "stateFallback", c.fallbackOn, false, c.fallbackOn ? "18MS CACHE" : "OFF");

  const led = $("breakerLed");
  led.className = "led" + (sim.circuitState === "OPEN" ? " open" : sim.circuitState === "HALF_OPEN" ? " half" : "");
  $("breakerReadout").textContent = c.circuitBreaker ? `BREAKER: ${sim.circuitState}` : "BREAKER: BYPASSED";
}

function renderPresets() {
  const track = $("presetTrack");
  track.innerHTML = "";
  for (const p of Object.values(PRESET_PROFILES)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = `preset-btn${p.id === state.activePreset ? " active" : ""}`;
    btn.setAttribute("aria-selected", String(p.id === state.activePreset));
    btn.textContent = p.label;
    btn.addEventListener("click", () => {
      playClick(940, 0.02);
      withTransition(() => {
        state.activePreset = p.id;
        sim.updateConfig(p.config);
        sim.reset();
        for (let i = 0; i < 68; i++) sim.stepTick();
        $("presetNote").textContent = p.summary;
        renderPresets();
        syncControlsFromConfig();
        renderTelemetry();
      });
    });
    track.appendChild(btn);
  }
  $("presetNote").textContent = PRESET_PROFILES[state.activePreset].summary;
}

function renderCodegen() {
  const lang = $("codeLang").value;
  $("codeOutput").textContent = generateResilienceCode(sim.config, lang);
}

function renderTelemetry() {
  const hist = sim.history;
  const latest = hist[hist.length - 1];
  if (!latest) return;

  $("kpiSuccess").textContent = `${latest.clientSuccessPct.toFixed(1)}%`;
  $("kpiSuccess").style.color = latest.clientSuccessPct >= 95 ? "var(--ok)" : latest.clientSuccessPct >= 75 ? "var(--amber)" : "var(--accent)";
  $("kpiSavedSub").textContent = `${sim.totals.fallbackSaved} fallback rescues`;

  $("kpiP95").textContent = `${latest.p95Ms} ms`;
  $("kpiP95").style.color = latest.p95Ms <= 450 ? "var(--ok)" : latest.p95Ms <= 1000 ? "var(--amber)" : "var(--accent)";
  $("kpiP50Sub").textContent = `P50: ${latest.p50Ms} ms`;

  $("kpiAmp").textContent = `${latest.retryAmplification.toFixed(2)}x`;
  $("kpiAmp").style.color = latest.retryAmplification >= 1.5 ? "var(--accent)" : "var(--ink)";

  $("kpiFailed").textContent = String(sim.totals.failed);
  $("kpiShedSub").textContent = `${sim.totals.shed} rate-shed`;

  const banner = $("anomalyBanner");
  if (latest.activeAnomaly) {
    banner.hidden = false;
    banner.textContent = latest.activeAnomaly;
  } else {
    banner.hidden = true;
  }

  updatePatchboardVisuals();
  drawOscilloscope();
}

function drawOscilloscope() {
  const canvas = $("scopeCanvas");
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;
  const hist = sim.history;
  if (!hist.length) return;

  ctx.clearRect(0, 0, W, H);

  const midY = Math.round(H * 0.56);
  // Subtle graticule grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.13)";
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 55) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  for (let y = 0; y <= H; y += 42) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }

  // Channel divider
  ctx.strokeStyle = "rgba(148, 163, 184, 0.34)";
  ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(W, midY); ctx.stroke();

  const maxPts = 72;
  const stepX = (W - 28) / Math.max(1, maxPts - 1);
  const startOffset = maxPts - hist.length;
  const xAt = (i) => 14 + (startOffset + i) * stepX;

  // Background tint bands where circuit breaker was OPEN
  hist.forEach((pt, i) => {
    if (pt.circuitState === "OPEN") {
      ctx.fillStyle = "rgba(244, 63, 94, 0.10)";
      ctx.fillRect(xAt(i) - stepX / 2, 0, stepX, H);
    }
  });

  // CH-A (Top: 0..midY): P95 Latency vs Timeout Cutoff
  const maxLatScale = 2600;
  const yLat = (ms) => midY - 12 - (Math.min(maxLatScale, ms) / maxLatScale) * (midY - 28);

  // Timeout threshold dashed line
  const cutY = yLat(sim.config.timeoutMs);
  ctx.save();
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = "rgba(251, 191, 36, 0.55)";
  ctx.beginPath(); ctx.moveTo(14, cutY); ctx.lineTo(W - 14, cutY); ctx.stroke();
  ctx.restore();

  // P95 waveform
  ctx.strokeStyle = "#fb7185";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  hist.forEach((pt, i) => {
    const px = xAt(i), py = yLat(pt.p95Ms);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();

  // CH-B (Bottom: midY..H): Availability % (green) & Retry Amplification 1.0x..3.2x (amber)
  const yPct = (pct) => H - 12 - (Math.max(0, Math.min(100, pct)) / 100) * (H - midY - 26);
  const yAmp = (amp) => H - 12 - (Math.max(0, Math.min(3.2, amp - 0.8)) / 2.4) * (H - midY - 26);

  ctx.strokeStyle = "#34d399";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  hist.forEach((pt, i) => {
    const px = xAt(i), py = yPct(pt.clientSuccessPct);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();

  ctx.strokeStyle = "#fbbf24";
  ctx.lineWidth = 2.0;
  ctx.beginPath();
  hist.forEach((pt, i) => {
    const px = xAt(i), py = yAmp(pt.retryAmplification);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  });
  ctx.stroke();

  // Channel labels
  ctx.font = "600 11px 'JetBrains Mono', monospace";
  ctx.fillStyle = "#fda4af";
  ctx.fillText(`CH-A: P95 LATENCY (TIMEOUT CUTOFF ${sim.config.timeoutMs}ms)`, 16, 18);
  ctx.fillStyle = "#6ee7b7";
  ctx.fillText("CH-B: AVAILABILITY % (GREEN)  //  RETRY AMPLIFICATION x (AMBER)", 16, midY + 18);

  // Interactive hover crosshair
  if (state.hoverTickIdx !== null && hist[state.hoverTickIdx]) {
    const pt = hist[state.hoverTickIdx];
    const hx = xAt(state.hoverTickIdx);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, H); ctx.stroke();
    $("scopeHoverReadout").textContent =
      `TICK #${pt.tick}  |  IN: ${pt.incoming} req  |  SUCCESS: ${pt.clientSuccessPct}%  |  P95: ${pt.p95Ms} ms  |  RETRY AMP: ${pt.retryAmplification}x  |  BREAKER: ${pt.circuitState}`;
  }
}

async function runGeminiAdvisor() {
  const key = $("geminiKeyField").value.trim();
  const out = $("advisorOutput");
  out.hidden = false;
  if (!key) {
    const latest = sim.history[sim.history.length - 1];
    out.textContent =
      `Local Heuristic Diagnostic (no API key supplied):\n` +
      `- Observed Retry Amplification: ${latest.retryAmplification}x | Peak P95: ${latest.p95Ms} ms | Circuit: ${latest.circuitState}\n` +
      `- Recommendation: ${!sim.config.fullJitter ? "Enable Full Jitter immediately to decorrelate retry waves. " : ""}` +
      `${!sim.config.circuitBreaker ? "Arm the 3-State Circuit Breaker around 35% failure ratio so threads stop blocking on dead upstreams. " : ""}` +
      `${sim.config.timeoutMs > 900 ? "Tighten Timeout Cutoff below 600ms and pair with Stale/Lite Fallback." : "Configuration is well-bounded against cascading timeouts."}`;
    return;
  }

  out.textContent = "Querying gemini-helium with live 72-tick workbench telemetry...";
  try {
    const recent = sim.history.slice(-12);
    const avgP95 = Math.round(recent.reduce((a, b) => a + b.p95Ms, 0) / recent.length);
    const avgAmp = (recent.reduce((a, b) => a + b.retryAmplification, 0) / recent.length).toFixed(2);
    const prompt = `You are an SRE resilience architect inspecting FaultBench telemetry. Current dials: ${JSON.stringify(sim.config)}. Trailing 12-tick averages: P95=${avgP95}ms, RetryAmplification=${avgAmp}x, Breaker=${sim.circuitState}. Give 3 concise, concrete parameter tuning bullets.`;
    const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ model: "gemini-helium", input: prompt })
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const steps = (data.steps || []).filter((s) => s.type === "model_output");
    const last = steps[steps.length - 1];
    const txt = (last?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n").trim();
    out.textContent = txt || "No text returned.";
  } catch (err) {
    out.textContent = `Gemini request failed (${err.message}). Verify your API key or use local diagnostic mode.`;
  }
}

function bindEvents() {
  // Pointer-tracked hairline border lighting
  document.querySelectorAll(".interactive-card").forEach((card) => {
    card.addEventListener("pointermove", (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${e.clientX - r.left}px`);
      card.style.setProperty("--my", `${e.clientY - r.top}px`);
    });
  });

  const sliderBindings = [
    ["slRps", "outRps", "incomingRps", (v) => `${v} RPS`],
    ["slFault", "outFault", "upstreamFaultPct", (v) => `${v}%`],
    ["slTimeout", "outTimeout", "timeoutMs", (v) => `${v} ms`],
    ["slRetries", "outRetries", "maxRetries", (v) => `${v}x`],
    ["slTrip", "outTrip", "tripThresholdPct", (v) => `${v}%`],
    ["slLimit", "outLimit", "rateLimitRps", (v) => `${v} RPS`]
  ];
  for (const [id, outId, key, fmt] of sliderBindings) {
    const el = $(id);
    el.addEventListener("input", () => {
      const num = Number(el.value);
      $(outId).textContent = fmt(num);
      syncSliderFill(el);
      sim.updateConfig({ [key]: num });
      updatePatchboardVisuals();
      renderCodegen();
    });
  }

  const switchBindings = [
    ["swJitter", "fullJitter"],
    ["swBreaker", "circuitBreaker"],
    ["swRate", "rateLimitOn"],
    ["swFallback", "fallbackOn"]
  ];
  for (const [id, key] of switchBindings) {
    $(id).addEventListener("change", (e) => {
      playClick(e.target.checked ? 1040 : 620, 0.02);
      sim.updateConfig({ [key]: e.target.checked });
      updatePatchboardVisuals();
      renderCodegen();
    });
  }

  // Patchboard quick-toggle buttons mirror switches
  const patchMap = [
    ["patchRate", "swRate", "rateLimitOn"],
    ["patchJitter", "swJitter", "fullJitter"],
    ["patchBreaker", "swBreaker", "circuitBreaker"],
    ["patchFallback", "swFallback", "fallbackOn"]
  ];
  for (const [btnId, swId, key] of patchMap) {
    $(btnId).addEventListener("click", () => {
      const next = !sim.config[key];
      playClick(next ? 1080 : 600, 0.022);
      $(swId).checked = next;
      sim.updateConfig({ [key]: next });
      updatePatchboardVisuals();
      renderCodegen();
    });
  }

  $("btnQuickHarden").addEventListener("click", () => {
    playClick(1220, 0.03);
    sim.updateConfig({
      fullJitter: true,
      circuitBreaker: true,
      rateLimitOn: true,
      fallbackOn: true,
      timeoutMs: Math.min(sim.config.timeoutMs, 550),
      maxRetries: Math.min(sim.config.maxRetries, 2)
    });
    syncControlsFromConfig();
  });

  document.querySelectorAll(".chaos-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      playClick(320, 0.055, "sawtooth");
      sim.injectAnomaly(btn.dataset.fault);
      if (state.paused) {
        sim.stepTick();
        renderTelemetry();
      }
    });
  });

  $("btnResetSim").addEventListener("click", () => {
    playClick(760, 0.02);
    sim.reset();
    for (let i = 0; i < 16; i++) sim.stepTick();
    renderTelemetry();
  });

  $("btnPause").addEventListener("click", () => {
    state.paused = !state.paused;
    $("btnPause").textContent = state.paused ? "RESUME" : "PAUSE";
    playClick(700, 0.015);
  });

  $("btnAudio").addEventListener("click", () => {
    state.audioOn = !state.audioOn;
    $("btnAudio").setAttribute("aria-pressed", String(state.audioOn));
    $("btnAudio").textContent = state.audioOn ? "SOUND: ON" : "SOUND: OFF";
    if (state.audioOn) playClick(1100, 0.025);
  });

  $("btnChassisTheme").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "graphite" ? "aluminum" : "graphite";
    playClick(880, 0.02);
    withTransition(() => {
      document.documentElement.setAttribute("data-theme", next);
      $("btnChassisTheme").textContent = `FINISH: ${next.toUpperCase()}`;
    });
  });

  // Oscilloscope hover inspection
  const canvas = $("scopeCanvas");
  canvas.addEventListener("pointermove", (e) => {
    const r = canvas.getBoundingClientRect();
    const relX = ((e.clientX - r.left) / r.width) * canvas.width;
    const maxPts = 72;
    const stepX = (canvas.width - 28) / (maxPts - 1);
    const slot = Math.round((relX - 14) / stepX);
    const startOffset = maxPts - sim.history.length;
    const idx = slot - startOffset;
    state.hoverTickIdx = idx >= 0 && idx < sim.history.length ? idx : null;
    drawOscilloscope();
  });
  canvas.addEventListener("pointerleave", () => {
    state.hoverTickIdx = null;
    $("scopeHoverReadout").textContent =
      "Hover scope trace to inspect historical tick telemetry · CH-A: Vermilion (P95 ms) · CH-B: Emerald (Availability %) & Amber (Retry Amp x)";
    drawOscilloscope();
  });

  // Drawer tabs with View Transitions & focus management
  document.querySelectorAll(".dtab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.dtab;
      playClick(860, 0.018);
      withTransition(() => {
        state.activeDrawer = target;
        document.querySelectorAll(".dtab").forEach((t) => {
          const act = t.dataset.dtab === target;
          t.classList.toggle("active", act);
          t.setAttribute("aria-selected", String(act));
        });
        document.querySelectorAll(".drawer-pane").forEach((p) => {
          const show = p.id === `dpane-${target}`;
          p.hidden = !show;
          p.classList.toggle("active", show);
        });
        $("codegenActions").style.display = target === "codegen" ? "flex" : "none";
      }, `dpane-${target}`);
    });
  });

  $("codeLang").addEventListener("change", renderCodegen);
  $("btnCopyCode").addEventListener("click", () => {
    navigator.clipboard?.writeText($("codeOutput").textContent);
    $("btnCopyCode").textContent = "COPIED";
    setTimeout(() => ($("btnCopyCode").textContent = "Copy Wrapper"), 1200);
  });
  $("btnDownloadCode").addEventListener("click", () => {
    const isPy = $("codeLang").value === "python";
    const blob = new Blob([$("codeOutput").textContent], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = isPy ? "resilient_httpx.py" : "fetchWithResilience.ts";
    a.click();
  });

  $("btnRunAdvisor").addEventListener("click", runGeminiAdvisor);
}

bindEvents();
renderPresets();
syncControlsFromConfig();
renderTelemetry();

setInterval(() => {
  if (state.paused) return;
  const snap = sim.stepTick();
  if (snap.stateChanged && snap.circuitState === "OPEN") {
    playClick(260, 0.07, "square");
  }
  renderTelemetry();
}, 320);
