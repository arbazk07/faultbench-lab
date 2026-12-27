import test from "node:test";
import assert from "node:assert/strict";
import { PRESET_PROFILES, WorkbenchSimulator, generateResilienceCode } from "../engine/workbench.mjs";

test("Naive retry storm amplifies upstream load >1.8x and suffers elevated P95 latency", () => {
  const sim = new WorkbenchSimulator(PRESET_PROFILES.retry_storm.config, { seed: 99 });
  let maxAmp = 0;
  let maxP95 = 0;
  for (let i = 0; i < 20; i++) {
    const snap = sim.stepTick();
    if (snap.retryAmplification > maxAmp) maxAmp = snap.retryAmplification;
    if (snap.p95Ms > maxP95) maxP95 = snap.p95Ms;
  }
  assert.ok(maxAmp >= 1.8, `Expected retry storm amplification >= 1.8x, got ${maxAmp}`);
  assert.ok(maxP95 >= 1200, `Expected high tail latency >= 1200ms, got ${maxP95}`);
});

test("Hardened gateway trips circuit breaker OPEN and preserves >=95% user success via fallback", () => {
  const sim = new WorkbenchSimulator(PRESET_PROFILES.hardened_llm.config, { seed: 99 });
  let sawOpen = false;
  let minSuccess = 100;
  for (let i = 0; i < 24; i++) {
    const snap = sim.stepTick();
    if (snap.circuitState === "OPEN") sawOpen = true;
    if (snap.clientSuccessPct < minSuccess) minSuccess = snap.clientSuccessPct;
  }
  assert.equal(sawOpen, true, "Expected circuit breaker to trip OPEN during 45% fault rate");
  assert.ok(minSuccess >= 95, `Expected fallback to keep availability >=95%, got ${minSuccess}%`);
});

test("Half-open canary probe closes circuit automatically once upstream heals", () => {
  const sim = new WorkbenchSimulator(PRESET_PROFILES.hardened_llm.config, { seed: 123 });
  for (let i = 0; i < 8; i++) sim.stepTick();
  assert.equal(sim.circuitState, "OPEN");

  // Heal upstream completely
  sim.updateConfig({ upstreamFaultPct: 0, latencySpikeMs: 20 });
  let closedAgain = false;
  for (let i = 0; i < 16; i++) {
    const snap = sim.stepTick();
    if (snap.circuitState === "CLOSED") closedAgain = true;
  }
  assert.equal(closedAgain, true, "Expected HALF_OPEN canary probe to recover circuit to CLOSED");
});

test("Code synthesizer emits calibrated TypeScript and Python resilience wrappers", () => {
  const cfg = PRESET_PROFILES.hardened_llm.config;
  const ts = generateResilienceCode(cfg, "typescript");
  const py = generateResilienceCode(cfg, "python");
  assert.match(ts, /fetchWithResilience/);
  assert.match(ts, /AbortController/);
  assert.match(py, /request_with_resilience/);
  assert.match(py, /CircuitBreakerGate/);
});
