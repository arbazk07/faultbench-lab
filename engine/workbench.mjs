// FaultBench Distributed Resilience & Chaos Workbench Engine
// Discrete-tick simulator for Token-Bucket Rate Limiting, 3-State Circuit Breakers,
// Exponential Backoff + Full Jitter (vs Naive Retry Storms), and Fallback Routing.

export const PRESET_PROFILES = {
  retry_storm: {
    id: "retry_storm",
    label: "01 / Naive Retry Storm",
    summary: "3x unjittered retries with no circuit breaker during a 45% upstream outage — causes 2.3x load amplification.",
    config: {
      incomingRps: 95,
      baseLatencyMs: 120,
      upstreamFaultPct: 45,
      latencySpikeMs: 650,
      timeoutMs: 1800,
      maxRetries: 3,
      fullJitter: false,
      circuitBreaker: false,
      tripThresholdPct: 40,
      cooldownTicks: 8,
      rateLimitOn: false,
      rateLimitRps: 140,
      fallbackOn: false
    }
  },
  hardened_llm: {
    id: "hardened_llm",
    label: "02 / Hardened AI Gateway",
    summary: "Full-jitter backoff + 35% circuit breaker + cached/lite-model fallback flattens tail latency under outage.",
    config: {
      incomingRps: 95,
      baseLatencyMs: 120,
      upstreamFaultPct: 45,
      latencySpikeMs: 650,
      timeoutMs: 550,
      maxRetries: 2,
      fullJitter: true,
      circuitBreaker: true,
      tripThresholdPct: 35,
      cooldownTicks: 7,
      rateLimitOn: true,
      rateLimitRps: 130,
      fallbackOn: true
    }
  },
  flash_crowd: {
    id: "flash_crowd",
    label: "03 / 4x Flash-Sale Surge",
    summary: "260 RPS traffic spike absorbed by Token-Bucket shedding and fast fallback without melting upstream DB.",
    config: {
      incomingRps: 260,
      baseLatencyMs: 85,
      upstreamFaultPct: 12,
      latencySpikeMs: 240,
      timeoutMs: 600,
      maxRetries: 1,
      fullJitter: true,
      circuitBreaker: true,
      tripThresholdPct: 40,
      cooldownTicks: 6,
      rateLimitOn: true,
      rateLimitRps: 150,
      fallbackOn: true
    }
  },
  brownout_cascade: {
    id: "brownout_cascade",
    label: "04 / Tail-Latency Brownout",
    summary: "Upstream slows to 1,600ms+; 450ms deadline cutoff + Half-Open canary probes prevent thread-pool exhaustion.",
    config: {
      incomingRps: 80,
      baseLatencyMs: 140,
      upstreamFaultPct: 18,
      latencySpikeMs: 1650,
      timeoutMs: 450,
      maxRetries: 1,
      fullJitter: true,
      circuitBreaker: true,
      tripThresholdPct: 30,
      cooldownTicks: 6,
      rateLimitOn: false,
      rateLimitRps: 140,
      fallbackOn: true
    }
  }
};

function createRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

export class WorkbenchSimulator {
  constructor(initialConfig = PRESET_PROFILES.retry_storm.config, { seed = 1337 } = {}) {
    this.config = { ...initialConfig };
    this.rng = createRng(seed);
    this.reset();
  }

  updateConfig(patch) {
    this.config = { ...this.config, ...patch };
    if (!this.config.circuitBreaker) {
      this.circuitState = "CLOSED";
      this.openTimer = 0;
    }
  }

  injectAnomaly(kind) {
    if (kind === "outage_503") {
      this.anomaly = { kind, label: "503 OUTAGE SPIKE", ticksLeft: 18, faultBoost: 55, rpsMul: 1, latBoost: 320 };
    } else if (kind === "traffic_4x") {
      this.anomaly = { kind, label: "4X TRAFFIC SURGE", ticksLeft: 16, faultBoost: 10, rpsMul: 3.2, latBoost: 180 };
    } else if (kind === "brownout_3s") {
      this.anomaly = { kind, label: "2.4S TAIL BROWNOUT", ticksLeft: 18, faultBoost: 15, rpsMul: 1, latBoost: 1950 };
    }
  }

  reset() {
    this.tickIndex = 0;
    this.circuitState = "CLOSED"; // CLOSED | OPEN | HALF_OPEN
    this.openTimer = 0;
    this.recentFailRates = [];
    this.tokens = this.config.rateLimitRps * 1.25;
    this.anomaly = null;
    this.history = [];
    this.totals = {
      incoming: 0,
      succeeded: 0,
      fallbackSaved: 0,
      failed: 0,
      shed: 0,
      upstreamCalls: 0
    };
  }

  stepTick() {
    this.tickIndex += 1;
    const cfg = this.config;
    const anom = this.anomaly;
    if (anom) {
      anom.ticksLeft -= 1;
      if (anom.ticksLeft <= 0) this.anomaly = null;
    }

    const rpsMul = anom ? anom.rpsMul : 1;
    const faultPct = Math.min(98, cfg.upstreamFaultPct + (anom ? anom.faultBoost : 0));
    const spikeMs = cfg.latencySpikeMs + (anom ? anom.latBoost : 0);

    // Incoming requests in this 250ms simulation slice (scaled smoothly for clear telemetry)
    const jitterWave = 0.9 + this.rng() * 0.22;
    const incoming = Math.max(4, Math.round((cfg.incomingRps * rpsMul * jitterWave) / 2));

    // Token bucket refill
    const capacity = Math.max(10, Math.round((cfg.rateLimitRps / 2) * 1.3));
    this.tokens = Math.min(capacity, this.tokens + cfg.rateLimitRps / 2);

    const prevState = this.circuitState;
    if (cfg.circuitBreaker && this.circuitState === "OPEN") {
      this.openTimer -= 1;
      if (this.openTimer <= 0) {
        this.circuitState = "HALF_OPEN";
      }
    }

    let succeeded = 0;
    let fallbackSaved = 0;
    let failed = 0;
    let shed = 0;
    let upstreamCalls = 0;
    let upstreamFailures = 0;
    let halfOpenProbed = false;
    const latencies = [];

    // Retry amplification factor increases upstream congestion when unjittered!
    const stormCongestionMul = (!cfg.fullJitter && cfg.maxRetries >= 2 && faultPct >= 25) ? 1.55 : 1.0;

    for (let r = 0; r < incoming; r++) {
      // 1. Rate limiter check
      if (cfg.rateLimitOn) {
        if (this.tokens >= 1) {
          this.tokens -= 1;
        } else {
          shed += 1;
          if (cfg.fallbackOn) {
            fallbackSaved += 1;
            latencies.push(14 + Math.round(this.rng() * 8));
          } else {
            failed += 1;
            latencies.push(4);
          }
          continue;
        }
      }

      // 2. Circuit breaker fast-fail / Half-Open canary gate
      if (cfg.circuitBreaker && this.circuitState === "OPEN") {
        if (cfg.fallbackOn) {
          fallbackSaved += 1;
          latencies.push(16 + Math.round(this.rng() * 9));
        } else {
          failed += 1;
          latencies.push(3);
        }
        continue;
      }

      if (cfg.circuitBreaker && this.circuitState === "HALF_OPEN" && halfOpenProbed) {
        if (cfg.fallbackOn) {
          fallbackSaved += 1;
          latencies.push(18);
        } else {
          failed += 1;
          latencies.push(3);
        }
        continue;
      }

      // 3. Execute upstream request + retries
      const isCanary = cfg.circuitBreaker && this.circuitState === "HALF_OPEN" && !halfOpenProbed;
      if (isCanary) halfOpenProbed = true;

      const maxAttempts = isCanary ? 1 : 1 + cfg.maxRetries;
      let reqTotalMs = 0;
      let delivered = false;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) {
          const rawBackoff = Math.min(800, 65 * Math.pow(2, attempt - 1));
          const backoffMs = cfg.fullJitter ? Math.round(this.rng() * rawBackoff) : rawBackoff;
          reqTotalMs += backoffMs;
        }

        upstreamCalls += 1;
        const tailDraw = this.rng();
        const rawUpstreamMs = Math.round(
          cfg.baseLatencyMs * stormCongestionMul * (0.82 + this.rng() * 0.45) +
          (tailDraw > 0.72 ? spikeMs * (0.55 + this.rng() * 0.75) * stormCongestionMul : 0)
        );

        const timedOut = rawUpstreamMs > cfg.timeoutMs;
        const effectiveFaultProb = Math.min(0.97, (faultPct / 100) * (attempt > 0 && !cfg.fullJitter ? 1.18 : 1.0));
        const errored = this.rng() < effectiveFaultProb;

        reqTotalMs += timedOut ? cfg.timeoutMs : rawUpstreamMs;

        if (!timedOut && !errored) {
          delivered = true;
          break;
        } else {
          upstreamFailures += 1;
        }
      }

      if (isCanary) {
        if (delivered) {
          this.circuitState = "CLOSED";
          this.recentFailRates = [];
        } else {
          this.circuitState = "OPEN";
          this.openTimer = cfg.cooldownTicks;
        }
      }

      if (delivered) {
        succeeded += 1;
        latencies.push(reqTotalMs);
      } else if (cfg.fallbackOn) {
        fallbackSaved += 1;
        latencies.push(reqTotalMs + 18);
      } else {
        failed += 1;
        latencies.push(reqTotalMs);
      }
    }

    // Update rolling failure window & trip CLOSED -> OPEN if needed
    if (cfg.circuitBreaker && this.circuitState === "CLOSED" && upstreamCalls >= 4) {
      const obsFailPct = (upstreamFailures / upstreamCalls) * 100;
      this.recentFailRates.push(obsFailPct);
      if (this.recentFailRates.length > 4) this.recentFailRates.shift();
      const avgFailPct = this.recentFailRates.reduce((a, b) => a + b, 0) / this.recentFailRates.length;
      if (avgFailPct >= cfg.tripThresholdPct) {
        this.circuitState = "OPEN";
        this.openTimer = cfg.cooldownTicks;
      }
    }

    latencies.sort((a, b) => a - b);
    const userServed = succeeded + fallbackSaved;
    const clientSuccessPct = Number(((userServed / incoming) * 100).toFixed(1));
    const retryAmplification = Number((upstreamCalls / incoming).toFixed(2));

    this.totals.incoming += incoming;
    this.totals.succeeded += succeeded;
    this.totals.fallbackSaved += fallbackSaved;
    this.totals.failed += failed;
    this.totals.shed += shed;
    this.totals.upstreamCalls += upstreamCalls;

    const snap = {
      tick: this.tickIndex,
      incoming,
      succeeded,
      fallbackSaved,
      failed,
      shed,
      upstreamCalls,
      clientSuccessPct,
      retryAmplification,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      p99Ms: percentile(latencies, 99),
      circuitState: this.circuitState,
      stateChanged: prevState !== this.circuitState,
      activeAnomaly: anom ? anom.label : null
    };

    this.history.push(snap);
    if (this.history.length > 72) this.history.shift();
    return snap;
  }
}

export function generateResilienceCode(cfg, language = "typescript") {
  if (language === "python") {
    return `# Auto-calibrated by FaultBench Resilience Workbench
import random
import time
import httpx

class CircuitBreakerGate:
    def __init__(self, trip_pct=${cfg.tripThresholdPct}, cooldown_s=${(cfg.cooldownTicks * 0.5).toFixed(1)}):
        self.trip_pct = trip_pct
        self.cooldown_s = cooldown_s
        self.state = "CLOSED"
        self.opened_at = 0.0
        self.window = []

    def allow(self) -> bool:
        if not ${cfg.circuitBreaker ? "True" : "False"}:
            return True
        if self.state == "OPEN":
            if time.monotonic() - self.opened_at >= self.cooldown_s:
                self.state = "HALF_OPEN"
                return True
            return False
        return True

    def record(self, ok: bool) -> None:
        if self.state == "HALF_OPEN":
            self.state = "CLOSED" if ok else "OPEN"
            if not ok:
                self.opened_at = time.monotonic()
            return
        self.window.append(0 if ok else 100)
        self.window = self.window[-20:]
        if len(self.window) >= 6 and (sum(self.window) / len(self.window)) >= self.trip_pct:
            self.state = "OPEN"
            self.opened_at = time.monotonic()

breaker = CircuitBreakerGate()

def request_with_resilience(url: str, fallback_fn=None):
    if not breaker.allow():
        if ${cfg.fallbackOn ? "True" : "False"} and fallback_fn:
            return fallback_fn()
        raise RuntimeError("Circuit breaker OPEN - failing fast")

    last_err = None
    for attempt in range(${1 + cfg.maxRetries}):
        if attempt > 0:
            cap_s = min(0.8, 0.065 * (2 ** (attempt - 1)))
            sleep_s = random.uniform(0, cap_s) if ${cfg.fullJitter ? "True" : "False"} else cap_s
            time.sleep(sleep_s)
        try:
            resp = httpx.get(url, timeout=${(cfg.timeoutMs / 1000).toFixed(2)})
            resp.raise_for_status()
            breaker.record(True)
            return resp.json()
        except Exception as exc:
            last_err = exc
            breaker.record(False)

    if ${cfg.fallbackOn ? "True" : "False"} and fallback_fn:
        return fallback_fn()
    raise last_err
`;
  }

  return `// Auto-calibrated by FaultBench Resilience Workbench
export interface ResilienceOptions<T> {
  fallback?: () => Promise<T> | T;
}

type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

class CircuitBreaker {
  private state: BreakerState = "CLOSED";
  private openedAt = 0;
  private window: number[] = [];

  allow(): boolean {
    if (!${cfg.circuitBreaker}) return true;
    if (this.state === "OPEN") {
      if (Date.now() - this.openedAt >= ${cfg.cooldownTicks * 500}) {
        this.state = "HALF_OPEN";
        return true;
      }
      return false;
    }
    return true;
  }

  record(ok: boolean): void {
    if (this.state === "HALF_OPEN") {
      this.state = ok ? "CLOSED" : "OPEN";
      if (!ok) this.openedAt = Date.now();
      return;
    }
    this.window.push(ok ? 0 : 100);
    if (this.window.length > 20) this.window.shift();
    const avgFail = this.window.reduce((a, b) => a + b, 0) / this.window.length;
    if (this.window.length >= 6 && avgFail >= ${cfg.tripThresholdPct}) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }
}

const breaker = new CircuitBreaker();

export async function fetchWithResilience<T = unknown>(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: ResilienceOptions<T> = {}
): Promise<T> {
  if (!breaker.allow()) {
    if (${cfg.fallbackOn} && options.fallback) return await options.fallback();
    throw new Error("FaultBench CircuitBreaker OPEN: fast-failing upstream call");
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= ${cfg.maxRetries}; attempt++) {
    if (attempt > 0) {
      const capMs = Math.min(800, 65 * 2 ** (attempt - 1));
      const delayMs = ${cfg.fullJitter} ? Math.floor(Math.random() * capMs) : capMs;
      await new Promise((r) => setTimeout(r, delayMs));
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ${cfg.timeoutMs});
    try {
      const res = await fetch(input, { ...init, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(\`Upstream HTTP \${res.status}\`);
      breaker.record(true);
      return (await res.json()) as T;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      breaker.record(false);
    }
  }

  if (${cfg.fallbackOn} && options.fallback) return await options.fallback();
  throw lastError;
}
`;
}
