#!/usr/bin/env node
// Load/stress test for POST /api/sync (the hot path every client polls every 5s).
// Spins up: (1) a minimal mock Google Apps Script backend on a local port, standing in
// for the real script.google.com endpoint, and (2) a production Next.js server (next
// build && next start). Runs autocannon against the Next.js proxy route at a few
// concurrency levels and with two upstream latency profiles, then tears both down.
//
// Does NOT touch any real Google account, Vercel, or the internet -- entirely local.
//
// Usage: node scripts/load-test.js

const http = require("http");
const { spawn } = require("child_process");
const autocannon = require("autocannon");

const APP_PORT = 3999;
const MOCK_GAS_PORT = 8901;
const MOCK_GAS_URL = `http://127.0.0.1:${MOCK_GAS_PORT}/exec`;

function startMockGasServer(latencyMs) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            serverTime: new Date().toISOString(),
            serverChanges: [],
          })
        );
      }, latencyMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(MOCK_GAS_PORT, "127.0.0.1", () => resolve(server));
  });
}

function waitForServer(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      http
        .get(url, (res) => {
          res.resume();
          resolve();
        })
        .on("error", () => {
          if (Date.now() > deadline) reject(new Error(`Server at ${url} did not come up in time`));
          else setTimeout(tryOnce, 500);
        });
    };
    tryOnce();
  });
}

function samplePayload(n) {
  const mutations = [];
  for (let i = 0; i < n; i++) {
    mutations.push({
      mutation_id: `load-test-${Date.now()}-${i}`,
      record_id: `DSP-261209-SAB${1000 + i}`,
      action: "INSERT",
      payload: {
        id: `DSP-261209-SAB${1000 + i}`,
        date: "2026-12-09",
        time: "10:00:00",
        type: "বিক্রি",
        amount: 100 + i,
        serial_no: i + 1,
        notes: "লোড টেস্ট এন্ট্রি",
        operator: "ম্যানেজার",
      },
    });
  }
  return JSON.stringify({ endpointUrl: MOCK_GAS_URL, payload: { action: "BATCH_SYNC", mutations, lastSyncTime: "" } });
}

async function runScenario(label, { connections, duration, gasLatencyMs }) {
  const mockServer = await startMockGasServer(gasLatencyMs);
  try {
    const result = await autocannon({
      url: `http://127.0.0.1:${APP_PORT}/api/sync`,
      connections,
      duration,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: samplePayload(3),
    });
    console.log(`\n=== ${label} (connections=${connections}, duration=${duration}s, mock-GAS-latency=${gasLatencyMs}ms) ===`);
    console.log(`Requests/sec: ${result.requests.average.toFixed(1)}  (min ${result.requests.min}, max ${result.requests.max})`);
    console.log(
      `Latency ms: p50=${result.latency.p50} p90=${result.latency.p90} p99=${result.latency.p99} max=${result.latency.max}`
    );
    console.log(`2xx: ${result["2xx"]}  non-2xx: ${result.non2xx}  errors: ${result.errors}  timeouts: ${result.timeouts}`);
    return result;
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
}

async function main() {
  console.log("Building production bundle (next build)...");
  await new Promise((resolve, reject) => {
    const build = spawn("npx", ["next", "build"], { stdio: "inherit", shell: true });
    build.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`next build exited ${code}`))));
  });

  console.log(`Starting production server on port ${APP_PORT}...`);
  const appServer = spawn("npx", ["next", "start", "-p", String(APP_PORT)], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: true,
    // Opt-in-only: lets this server's /api/sync route accept our local mock GAS endpoint.
    // Off everywhere else; see the ALLOW_LOCAL_TEST_ENDPOINT check in src/app/api/sync/route.ts.
    env: { ...process.env, ALLOW_LOCAL_SYNC_ENDPOINT_FOR_LOAD_TEST: "1" },
  });
  let appLog = "";
  appServer.stdout.on("data", (d) => (appLog += d));
  appServer.stderr.on("data", (d) => (appLog += d));

  const results = [];
  try {
    await waitForServer(`http://127.0.0.1:${APP_PORT}/api/sync`, 60000).catch(() => {
      // /api/sync is POST-only so a GET here 404s/405s, which still proves the server is up.
    });

    results.push(await runScenario("Fast upstream, light load", { connections: 10, duration: 5, gasLatencyMs: 50 }));
    results.push(await runScenario("Fast upstream, moderate load", { connections: 50, duration: 5, gasLatencyMs: 50 }));
    results.push(await runScenario("Fast upstream, heavy load", { connections: 100, duration: 5, gasLatencyMs: 50 }));
    results.push(
      await runScenario("Realistic slow Apps Script upstream (~1.2s), moderate load", {
        connections: 50,
        duration: 8,
        gasLatencyMs: 1200,
      })
    );

    console.log("\n=== Summary ===");
    for (const r of results) {
      const errRate = ((r.non2xx + r.errors) / (r.requests.total || 1)) * 100;
      console.log(
        `conns=${r.connections ?? "?"} reqs=${r.requests.total} avg-rps=${r.requests.average.toFixed(
          1
        )} p99=${r.latency.p99}ms errRate=${errRate.toFixed(2)}%`
      );
    }
  } catch (err) {
    console.error("App server log tail:\n", appLog.slice(-4000));
    throw err;
  } finally {
    appServer.kill();
  }
}

main().catch((err) => {
  console.error("Load test failed:", err);
  process.exitCode = 1;
});
