# FaultBench

![FaultBench Resilience Oscilloscope & Chaos Workbench](./assets/screenshot.png)

Retry loops look harmless in code review. Then an upstream LLM or payment API starts throwing `503` errors under load, and three unjittered retries multiply outbound traffic until your entire service falls over.

I built FaultBench for the Silicon Valley Buildathon to give web and AI engineers a physical-style test instrument for distributed failure modes. Instead of guessing timeout numbers in production, you wire resilience guards onto a signal patchboard, inject live traffic spikes or brownouts, watch how tail latency reacts on a dual-trace oscilloscope, and export calibrated TypeScript or Python middleware in one click.

## What Runs on the Workbench

1. **5-Stage Interactive Patchboard**: Toggle Token-Bucket shedding, Exponential Full Jitter, a 3-State Circuit Breaker (`CLOSED`, `OPEN`, `HALF_OPEN`), and Stale/Lite Fallback live while requests stream at 250ms ticks.
2. **Dual-Trace Telemetry Oscilloscope**: Channel A plots `P95` tail latency against your timeout cutoff line; Channel B overlays user-perceived availability (`%`) against upstream retry amplification (`1.0x` to `3.2x`). Hover any tick on the graticule to inspect exact historical counts.
3. **Momentary Fault Injection**: Hit `! 503 Outage Spike`, `! 4x Traffic Surge`, or `! 2.4s Tail Brownout` to stress-test your configuration on demand, with optional synthesized Web Audio relay clicks.
4. **Live Middleware Code Synthesizer**: Every vernier dial update immediately rewrites a zero-dependency `fetchWithResilience.ts` (`AbortController` + jitter + FSM breaker) or `resilient_httpx.py` wrapper ready to drop into your repo.

## What Changed After Our First Test

Zero guesswork survived the first run. When I tested our baseline `3x` fixed retry loop against a `45%` upstream `503` rate, synchronized retries drove upstream load to `2.32x` baseline and pushed `P95` latency past `1,900 ms`. Seeing that cascade led directly to two upgrades: plotting Retry Amplification on Channel B so retry storms jump out immediately, and adding a single-request `HALF_OPEN` canary probe so tripped breakers recover automatically once an upstream heals.

## Quick Start

```bash
git clone https://github.com/arbazk07/faultbench-lab.git
cd faultbench-lab
npm test
npm start
```

Open `http://127.0.0.1:4330` in your browser, flip between the **Aluminum** and **Graphite** chassis finishes, or test the live hosted workbench right away.

- Live Workbench: https://arbazk07.github.io/faultbench-lab/
- License: MIT
