# VeilChat — Safe, Anonymous, E2EE Peer Chat

A fast, mobile-responsive, zero-dependency anonymous peer chatting web application designed for simplicity, safety, and high concurrency.

## Highlights

- **Zero external dependencies**: Pure Node.js HTTP + custom RFC 6455 WebSocket server (`server/ws.js`). Starts in milliseconds with tiny memory footprint.
- **Zero-signup anonymous identity**: Random friendly alias + deterministic minimal geometric SVG avatar + live mood badge, rerollable anytime.
- **End-to-End Encryption (1-on-1)**: Browser-native **ECDH P-256 + AES-256-GCM** negotiated directly between matched peers, with a verifiable **4-emoji + hex Safety Fingerprint** and optional **WebRTC Direct P2P DataChannel** upgrade.
- **Smart high-concurrency matchmaker**: O(1) tag-indexed queues (`waitingByTag`) scoring shared interests, conversation vibe (`Casual`, `Deep Talk`, `Advice`, `Vent`, `Fun`, `Study`), language preference, and wait-time fairness with automatic fallback expansion.
- **Three seamless ways to talk**:
  1. **1-on-1 Random Match** (tag + vibe matching)
  2. **Private Ephemeral Rooms** (shareable 6-character code & `#room=` invite link, optional passcode, auto-destroyed when empty)
  3. **Safe Topic Circles** (curated lightweight group spaces with bounded in-memory history)
- **Built-in safety suite**:
  - **PII Leak Guard** (warns before sending phone numbers, emails, IDs, or `@handles`)
  - **Safe Mode filter** (blurs flagged profanity & suspicious links until tapped)
  - **Quick Exit / Panic Mode** (top-bar button or double-tap `Esc` wipes keys, disconnects, and opens a plain Notes decoy screen)
  - **Mutual Block & Consent-Based Reporting** (prevents rematching and enforces temporary cooldowns via deduplicated report scoring)
  - **Automatic EXIF Metadata Stripping** (images are re-encoded on canvas before encryption)
  - **Server-side Token-Bucket Rate Limiting, Backpressure Protection, Heartbeat Reaper & Strict CSP**
- **Rich interactive features**:
  - Disappearing / burn-after-reading message timers (`10s`, `30s`, `2m`, `5m`)
  - Blur-to-reveal spoilers (`||secret||` or toggle)
  - Reply quoting, emoji reactions, edit/unsend (1-on-1), typing indicators, and toggleable read receipts
  - Curated **Icebreaker Prompt Deck**
  - **Live Anonymous Micro-Polls**
  - **Ephemeral Sketchpad** (touch/mouse canvas drawing with undo & brush controls)
  - **Compressed Voice Clips** (1-on-1 E2EE)
  - **Calm Ambient Audio** (Web Audio API soft rain / warm drone, zero audio files)
  - **Local Transcript Export** (`.txt`, never touches the server)
- **Mobile-first & PWA-ready**: Uses `100dvh`, `env(safe-area-inset-*)`, bottom-sheet modals on narrow viewports, 40px+ tap targets, light & dark modes, and an installable web manifest.

## Quick Start

```bash
node server.js
```

Open [http://localhost:3000](http://localhost:3000) in two tabs or windows to test instant peer matching, E2EE key negotiation, and all interactive features.

### Commands

- `npm start` — Run the production server (default port `3000`)
- `npm run dev` — Run with Node watch mode
- `npm test` — Run automated integration tests (`tests/server.test.js`)
- `npm run loadtest` — Benchmark concurrent WebSocket users (e.g., `node scripts/loadtest.js 200 10`)

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WS listening port |
| `HOST` | `0.0.0.0` | Bind interface |
| `NODE_ENV` | `development` | Set `production` to enable in-memory gzip static file caching |
| `TRUST_PROXY` | `0` | Set `1` behind Nginx/Cloudflare/load balancer to respect `X-Forwarded-For` |
| `ALLOWED_ORIGIN` | *(unset)* | Optional strict Origin check for WebSocket upgrades |

## Health & Scaling

- `GET /api/health` — Live online connections, peak count, active pairs, queue depth, messages/sec, event-loop lag, and RSS/heap memory.
- `GET /api/stats` — Public room counts and aggregate match statistics.

### Horizontal Scaling Note

Each single Node.js instance handles thousands of concurrent WebSocket sockets efficiently with O(1) Map lookups, throttled stats broadcasts (every 2.5s), strict frame size caps, and automatic slow-consumer backpressure disconnects. To scale across multiple instances behind a load balancer, replace the in-memory `waitingQueue` / room broadcast calls inside `server/broker.js` with a Redis Pub/Sub adapter and sticky WebSocket routing (or shared session pub/sub channels).

> **Note on E2EE over LAN HTTP:** Browsers only expose `window.crypto.subtle` (Web Crypto API) on `localhost` and `https://` origins. When deploying publicly, terminate TLS (HTTPS/WSS) in front of the app so every mobile and desktop peer gets full ECDH P-256 + AES-256-GCM encryption.
