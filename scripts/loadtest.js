'use strict';

/**
 * Lightweight concurrent WebSocket load benchmark for VeilChat.
 * Spawns N simulated users, pairs them in real time, exchanges encrypted-shaped
 * envelopes, and reports latency, throughput, and server memory usage.
 *
 * Usage:
 *   node scripts/loadtest.js [clients=200] [messagesPerPair=10] [url=ws://localhost:3000/ws]
 */

const CLIENTS = Number(process.argv[2]) || 200;
const MSGS_PER_PAIR = Number(process.argv[3]) || 10;
const WS_URL = process.argv[4] || 'ws://127.0.0.1:3000/ws';

const TAGS = ['music', 'tech', 'books', 'gaming', 'travel', 'study'];

async function run() {
  console.log(`\nStarting VeilChat load test: ${CLIENTS} clients, ${MSGS_PER_PAIR} msgs/pair -> ${WS_URL}`);
  const t0 = Date.now();
  const sockets = [];
  let connected = 0;
  let matched = 0;
  let sent = 0;
  let received = 0;
  let errors = 0;
  const latencies = [];

  const donePromises = [];

  for (let i = 0; i < CLIENTS; i++) {
    const ws = new WebSocket(WS_URL);
    sockets.push(ws);

    const p = new Promise((resolve) => {
      let role = null;
      let pairDone = false;
      const timer = setTimeout(() => {
        if (!pairDone) resolve();
      }, 20000);

      ws.addEventListener('open', () => {
        connected++;
        const tag = TAGS[i % TAGS.length];
        ws.send(JSON.stringify({
          type: 'find_match',
          alias: `Bench${i}`,
          tags: [tag],
          mode: 'any',
          expandAll: true,
        }));
      });

      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'matched') {
          matched++;
          role = msg.role;
          if (role === 'initiator') {
            for (let m = 0; m < MSGS_PER_PAIR; m++) {
              sent++;
              ws.send(JSON.stringify({
                type: 'chat_e2ee',
                id: `bench-${i}-${m}`,
                encrypted: true,
                iv: 'AAAAAAAAAAAAAAAA',
                ciphertext: Buffer.from(`t:${Date.now()}:${m}`).toString('base64'),
              }));
            }
          }
        } else if (msg.type === 'chat_e2ee') {
          received++;
          try {
            const decoded = Buffer.from(msg.ciphertext, 'base64').toString('utf8');
            const sentAt = Number(decoded.split(':')[1]);
            if (Number.isFinite(sentAt)) {
              latencies.push(Date.now() - sentAt);
            }
          } catch {}
          if (received >= Math.floor(CLIENTS / 2) * MSGS_PER_PAIR) {
            pairDone = true;
            clearTimeout(timer);
            resolve();
          }
        } else if (msg.type === 'error') {
          errors++;
        }
      });

      ws.addEventListener('error', () => {
        errors++;
        clearTimeout(timer);
        resolve();
      });
    });

    donePromises.push(p);
  }

  await Promise.race([
    Promise.all(donePromises),
    new Promise((r) => setTimeout(r, 15000)),
  ]);

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;

  console.log('\n--- Load Test Results ---');
  console.log(`  Connected:    ${connected}/${CLIENTS}`);
  console.log(`  Matched:      ${matched}/${CLIENTS} (${Math.floor(matched / 2)} pairs)`);
  console.log(`  Messages:     sent=${sent}, received=${received}`);
  console.log(`  Relay latency: p50=${p50}ms, p95=${p95}ms`);
  console.log(`  Errors:       ${errors}`);
  console.log(`  Elapsed:      ${elapsedSec}s`);

  for (const ws of sockets) {
    try { ws.close(); } catch {}
  }

  try {
    const httpUrl = WS_URL.replace(/^ws/, 'http').replace(/\/ws$/, '/api/health');
    const health = await fetch(httpUrl).then((r) => r.json());
    console.log(`  Server RSS:   ${health.runtime.rssMb} MB, Heap: ${health.runtime.heapUsedMb} MB, Lag: ${health.runtime.eventLoopLagMs}ms\n`);
  } catch {
    console.log('');
  }
}

run();
