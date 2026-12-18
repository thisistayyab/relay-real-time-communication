<div align="center">
  <img src="public/favicon.svg" alt="Relay logo" width="72" height="72" />
  <h1>Relay - Real-Time Text &amp; Peer-to-Peer File Transfer</h1>
  <p><strong>A private wire between screens.</strong><br />
  Open a room, share a 6-character code, write in one live notepad, and send files directly browser to browser. No accounts. No cloud drive. The server never keeps your files.</p>

  [![Node](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
  [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
  [![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
  [![Socket.IO](https://img.shields.io/badge/Socket.IO-4-010101?logo=socket.io&logoColor=white)](https://socket.io/)
  [![WebRTC](https://img.shields.io/badge/WebRTC-P2P-333333?logo=webrtc&logoColor=white)](https://webrtc.org/)
  [![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
</div>

---

## Why Relay?

Most file-sharing tools upload your file to a server, create an account, or make you wait for an email link. Relay takes a different path.

- **One shared notepad, live.** Everyone in the room sees the same text as you type. Sync is debounced at 80 ms over Socket.IO.
- **Files go device to device.** File bytes use WebRTC data channels directly between browsers. The server stores only name, size, type and owner metadata.
- **No sign-up, no install, no app store.** Open the page, pick a code, share the invite link.
- **Private by default.** Six-character rooms, `noindex` room pages, `robots.txt` disallows `/r/`, and room state expires in memory.
- **Built for real networks.** STUN plus TURN relay support, automatic peer retry, reference-counted ICE candidates, and backpressure control during large transfers.
- **Hardened for production.** Strict TypeScript, per-IP rate limits, origin checks, CSP, request guards, bounded memory, and sender-owned file records. See [audit.md](audit.md) for the full security review.

> **Live demo:** [https://relay.thisistayyab.dev/](https://relay.thisistayyab.dev/)

---

## Table of Contents

- [Features](#features)
- [How It Works](#how-it-works)
- [File Transfer Protocol](#file-transfer-protocol)
- [Tech Stack](#tech-stack)
- [Quick Start](#quick-start)
- [Environment Variables](#environment-variables)
- [Security Model](#security-model)
- [Limits and Capacity](#limits-and-capacity)
- [Deployment on Render](#deployment-on-render)
- [Troubleshooting](#troubleshooting)
- [Project Structure](#project-structure)
- [Scripts](#scripts)
- [FAQ](#faq)
- [Security Audit](#security-audit)

---

## Features

### Real-Time Shared Notepad

- One text document per room, synchronized over Socket.IO.
- Local typing is instant. Updates are debounced and sent after 80 ms of idle typing.
- 100,000-character limit enforced on both the client and the server.
- Disabled while disconnected so no edits are silently lost.

### Peer-to-Peer File Transfer

- Drag and drop or click to choose files. Multiple files are supported.
- Up to 100 MB per file and up to 40 files per room.
- Files are split into 16 KB chunks, framed with a 38-byte binary header, and sent over ordered, reliable WebRTC data channels.
- Backpressure handling: the sender waits when `bufferedAmount` passes 8 MB and resumes below 1 MB.
- Progress bars, status chips (`uploading`, `downloading`, `completed`, `error`), Save links and Remove buttons.
- Files queued before a peer arrives are kept locally and sent automatically when a peer channel opens.
- New peers receive the sender's local files automatically when their data channel opens.

### Rooms That Stay Simple

- Six-character room codes from an unbiased cryptographic random generator (`A-Z`, `0-9`).
- Invite link copy button with a "Link copied" confirmation.
- One-click "Open a room" or join with an existing code.
- Room page sets `noindex, nofollow` and restores the page metadata on leave.
- Invalid room codes show a friendly error screen instead of connecting.

### Network Resilience

- Socket.IO reconnect with a 5-second maximum delay and clear status messages.
- Peer link retry: on ICE failure the connection is rebuilt up to 3 times with backoff.
- Glare avoidance: the peer with the larger socket id creates the offer, so both sides never offer at once.
- Early ICE candidates are queued and flushed after the remote description is set.
- Stale peer links are reset on socket reconnect so recovery works without a page reload.

### Responsible Defaults

- Security headers on every response: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, HSTS behind HTTPS proxies, and a strict production CSP.
- Server-side validation of room codes, text length, file metadata and signaling payloads.
- Per-IP sliding-window rate limits on join, text, file and signaling events.
- Per-IP connection cap, per-room socket cap and per-sender file cap.
- File metadata is whitelisted before storage and broadcast; extra client fields are dropped.
- Received file bytes are verified against declared size and owner before a blob is created.

---

## How It Works

Relay has **two independent connections**:

```text
┌──────────────────────┐        Socket.IO (text, room state, signaling)        ┌──────────────────────┐
│     Browser A        │ ◄───────────────────────────────────────────────────► │  Node + Socket.IO    │
│  React + WebRTCMesh  │                                                       │  Express + Vite      │
└──────────┬───────────┘                                                       └──────────────────────┘
           │                                                                             ▲
           │  WebRTC data channel (file bytes, P2P)                                      │
           ▼                                                                             │
┌──────────────────────┐        Socket.IO (text, room state, signaling)                │
│     Browser B        │ ◄──────────────────────────────────────────────────────────────┘
│  React + WebRTCMesh  │
└──────────────────────┘
```

1. **Socket connection (browser to server).** Used for room membership, shared text, file metadata, moderation events and WebRTC signaling (`offer`, `answer`, ICE candidates).
2. **Peer connection (browser to browser).** Used only for file bytes over a WebRTC `RTCDataChannel`. The server never receives file content.

### Server lifecycle

- Express serves the built client from `dist/` in production. In development it mounts Vite in middleware mode on the same HTTP server and port (5173). There is no second dev process.
- Socket.IO attaches to the same HTTP server.
- Rooms live in an in-memory `RoomStore`: `{ text, files, sockets, lastActivity }`.
- A timer prunes rate-limit windows and empty rooms every 60 seconds.
- The `/health` endpoint returns uptime and status for Render and uptime pingers.

### Room lifecycle

1. A browser opens `/r/CODE`. The page normalizes the code and validates it against `^[A-Z0-9]{6}$`.
2. The client connects, emits `join-room(CODE)` and receives `room-state` with the current text, file metadata and peer list.
3. Other members receive `user-joined`. Existing peers and the new peer establish WebRTC links using the room's signaling relay.
4. Text edits emit `text-update` after an 80 ms debounce. The server stores the text and broadcasts it to other room members.
5. File uploads emit `file-metadata`, then send bytes over open data channels. Receivers create a Blob URL when all bytes arrive.
6. On leave or disconnect, the socket leaves the room and remaining peers receive `user-left`. Empty rooms are removed after 10 minutes.

---

## File Transfer Protocol

Relay uses a tiny custom protocol on top of a reliable, ordered WebRTC data channel.

### Control messages (JSON strings)

```json
{ "type": "metadata", "metadata": { "id": "uuid", "name": "photo.jpg", "size": 123456, "type": "image/jpeg", "senderSocketId": "socket-id" } }
```

```json
{ "type": "complete", "fileId": "uuid" }
```

### Binary chunks (`ArrayBuffer`)

Each chunk has a fixed 38-byte header followed by up to 16 KB of file data:

| Offset | Size | Meaning |
| --- | --- | --- |
| `0` | 1 byte | Protocol version (`1`) |
| `1` | 36 bytes | File id, space padded |
| `37` | 1 byte | Sender progress hint (`0-100`) |
| `38` | N bytes | Raw file bytes |

The receiver ignores the sender progress hint and calculates progress from bytes received. A `complete` message is accepted only when the received byte count equals the announced size and the metadata owner matches the sending peer.

### Sending rules

- Chunks are sent in order. The channel is reliable and ordered.
- The sender waits when the data channel buffer passes 8 MB and resumes when `bufferedamountlow` fires at 1 MB.
- A file id is sent to a peer at most once at a time. Concurrent requests join the same in-flight promise.
- `sendFile` returns the peer ids that actually received the complete message; failed peers stay undelivered for a later retry.

---

## Tech Stack

| Layer | Choice | Why |
| --- | --- | --- |
| UI | React 19 + React Router 7 | Small, fast, predictable SPA |
| Language | TypeScript 6 (strict) | Shared safety across client and server |
| Build | Vite 8 + `@vitejs/plugin-react` | Fast dev server, middleware mode, inlined TURN env |
| Styling | Tailwind CSS 4 + custom CSS variables | Tiny bundle, dark theme, responsive layout |
| Font | Urbanist via `@fontsource/urbanist` | Self-hosted, no external font request |
| Server | Node.js 20+, Express 5 | Minimal HTTP layer and static serving |
| Realtime | Socket.IO 4 | Rooms, reconnection, signaling relay |
| File transfer | WebRTC data channels | True peer-to-peer file bytes |
| Lint | oxlint | Fast static checks |
| Tests | Not configured | See [audit.md](audit.md) item 22 |

---

## Quick Start

### Requirements

- Node.js 20 or newer
- A modern browser with WebSocket and WebRTC support

### Development

```bash
npm install
npm run dev
```

Open **http://127.0.0.1:5173**. The custom server listens there and mounts Vite in middleware mode. To test file transfer, open the room URL in a second browser window or another device on your network. For another device, bind to your LAN address:

```bash
BIND_HOST=0.0.0.0 npm run dev
```

### Production build

```bash
npm run build
NODE_ENV=production BIND_HOST=0.0.0.0 npm start
```

`PORT` defaults to 5173 when unset. Hosts like Render set it for you.

### Lint

```bash
npm run lint
```

---

## Environment Variables

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | HTTP and Socket.IO listen port | `5173` |
| `BIND_HOST` / `LISTEN_HOST` | Bind address | `127.0.0.1` in dev, `0.0.0.0` in production |
| `NODE_ENV` | `production` serves `dist/` and enables strict CSP and origin checks | unset (development) |
| `CORS_ORIGIN` | Comma-separated allowed origins, or `*` | unset: same-origin in production, echo origin in dev |
| `VITE_TURN_URL` | Dedicated TURN URL(s), comma separated | unset: falls back to public Open Relay TURN |
| `VITE_TURN_USERNAME` | TURN username (optional) | unset |
| `VITE_TURN_CREDENTIAL` | TURN credential (optional) | unset |

> **Build-time note:** Vite inlines `VITE_*` variables into the client bundle at build time. Change them, then rebuild. Because they are in the public bundle, use **short-lived TURN credentials** from your provider when possible.

### TURN and NAT traversal

STUN alone cannot connect two peers behind symmetric NAT or carrier-grade NAT. Relay ships with a best-effort free public TURN (`openrelay.metered.ca`) so transfers work out of the box. For reliable production transfers, set `VITE_TURN_URL` to a managed TURN service such as Metered, Cloudflare Realtime TURN or Twilio NTSB, then rebuild.

---

## Security Model

Relay is built for ephemeral sharing, not for confidential government secrets.

| Area | Behavior |
| --- | --- |
| Accounts | None. Anyone with the room code is a member. |
| Text | Stored in server memory while the room lives. The server can read it. Last write wins. |
| Files | Never stored on the server. Bytes travel over WebRTC data channels with DTLS encryption. |
| Metadata | File id, name, size, type and sender socket id are stored in memory and visible to the room. |
| Room codes | Six characters from a 36-character alphabet (about 2.18 billion combinations), generated with rejection sampling. |
| Search engines | Room pages set `noindex, nofollow`; `robots.txt` disallows `/r/`. |
| Rate limits | Per-IP sliding windows: joins, text, file events, signaling, plus connection caps. |
| Origin checks | Socket.IO handshake rejects browser origins that do not match the configured list or the request host. |
| Production CSP | `default-src 'self'`, `script-src 'self'` with only the JSON-LD hash, `connect-src 'self'`, `frame-ancestors 'none'`. |
| File ownership | A file entry can be removed by its sender while the sender is connected; stale entries can be cleaned up after the sender leaves. |
| Transfer integrity | Receiver checks metadata owner, declared byte size, per-file cap and total buffer cap before completing a download. |

**Not encrypted end to end for text.** Text and metadata are relayed and stored in memory on the server. Files are peer to peer and encrypted in transit by WebRTC (DTLS), but a malicious room member can send you a file or overwrite the shared notepad. Use Relay only with people you trust, and do not put secrets in room codes.

Full findings and remediation details: **[audit.md](audit.md)**.

---

## Limits and Capacity

| Limit | Value |
| --- | --- |
| Room code | 6 characters, `A-Z` and `0-9` |
| Shared text | 100,000 characters |
| File size | 100 MB per file |
| Files per room | 40 |
| Files per sender per room | 20 |
| File name | 255 characters, no control characters |
| File id | 36 characters (UUID) |
| Max rooms in memory | 5,000 |
| Max sockets per room | 50 |
| Max connections per IP | 30 |
| Empty room TTL | 10 minutes |
| Join rate | 120 per minute per IP |
| Text update rate | 1,500 per minute per IP |
| File event rate | 240 per minute per IP |
| Signaling rate | 1,500 per minute per IP |
| Socket.IO message size | 512 KB |
| Chunk size | 16 KB file data + 38-byte header |
| Channel backpressure | Wait above 8 MB, resume at 1 MB |
| Peer retry | 3 attempts, 1.5 s × attempt backoff |
| Total receive buffer cap per browser | 400 MB |

---

## Deployment on Render

This repository includes `render.yaml`:

```yaml
services:
  - type: web
    name: relay-app
    env: node
    plan: free
    buildCommand: npm install --include=dev && npm run build
    startCommand: npm start
    envVars:
      - key: NODE_ENV        # production
      - key: BIND_HOST       # 0.0.0.0
      - key: PORT            # 10000
      - key: VITE_TURN_URL   # optional
```

Steps:

1. Create a new Web Service on Render from this repository. Render reads `render.yaml`.
2. Keep `NODE_ENV=production` and `BIND_HOST=0.0.0.0`.
3. Optionally set `CORS_ORIGIN` to your public origin(s) or leave it unset for same-origin only.
4. Optionally set `VITE_TURN_*` and trigger a rebuild.
5. Health check path is `/health`.

### Free-tier notes

Render free web services sleep after about 15 minutes without inbound traffic and take about a minute to wake. During that time requests return 503, the socket shows "Reconnecting…", and **in-memory rooms vanish on restart**. To reduce sleep:

- Point a free uptime pinger (cron-job.org, UptimeRobot) at `https://your-app.onrender.com/health` every 10 minutes.
- Or upgrade to a paid instance that does not sleep.

Free-tier WebRTC may also be limited by low memory, shared CPU and NAT restrictions.

---

## Troubleshooting

### The peer dot stays on "connecting"

1. Check the socket dot. If it is yellow or the status says "Reconnecting…", the server is asleep or unreachable. Wait up to a minute for the free instance to wake.
2. If the socket is green but the peer dot stays "connecting", ICE could not find a path. This is common on mobile carriers and symmetric NAT. Configure a dedicated TURN server with `VITE_TURN_URL`, then rebuild.

### "Lost contact with the relay server"

The Socket.IO connection dropped. The client retries automatically. If the server restarted, the old room is gone; create a new room or refresh after the server is back.

### Files do not transfer between networks

Confirm both browsers are in the same room and both peer dots are green. If the socket is connected but ICE keeps failing, the public TURN relay may be blocked on your network. Add your own TURN credentials and rebuild.

### A room shows "Room is full"

The room reached 50 connected members. Open a new room.

### Text stops updating

You are likely over the 100,000-character limit, or the server pruned the room (it no longer does this while members are connected). Check the error line above the workspace.

---

## Project Structure

```text
.
├── server/
│   ├── index.ts        HTTP server, Socket.IO setup, security headers, Vite/static serving, origin check
│   ├── config.ts       Limits, rate limits, port/host/origin env handling
│   ├── rooms.ts        In-memory RoomStore, metadata validation, pruning
│   ├── sockets.ts      All socket event handlers, payload guards, signaling relay
│   └── rate-limit.ts   Sliding-window limiter
├── src/
│   ├── App.tsx         Routes: /, /r/:code, /r redirect, 404
│   ├── main.tsx        React root + StrictMode
│   ├── types.ts        Shared client constants and file types
│   ├── index.css       Theme, layout and responsive styles
│   ├── components/
│   │   └── Brand.tsx
│   ├── hooks/
│   │   └── useShareRoom.ts   Room state, socket wiring, file receive/send orchestration
│   ├── lib/
│   │   ├── webrtc-mesh.ts    Peer connections, data channels, chunk protocol, retries
│   │   ├── room-code.ts      Code generation, normalization, file ids
│   │   ├── ice-servers.ts    STUN/TURN selection
│   │   └── format.ts         File size formatting
│   └── pages/
│       ├── HomePage.tsx
│       ├── RoomPage.tsx
│       └── NotFoundPage.tsx
├── public/
│   ├── favicon.svg
│   ├── manifest.json
│   ├── og-image.jpg
│   ├── robots.txt
│   └── sitemap.xml
├── audit.md            Security and race-condition audit with fix status
├── render.yaml         Render deployment blueprint
├── index.html          SEO, Open Graph, Twitter Card and JSON-LD metadata
├── package.json
├── tsconfig*.json
└── vite.config.ts
```

---

## Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `npm run dev` | `tsx watch server/index.ts` | Start the server with Vite middleware mode |
| `npm run build` | `tsc -b && vite build` | Type-check with strict mode and build the client |
| `npm start` | `tsx server/index.ts` | Start the production server |
| `npm run lint` | `oxlint .` | Run fast static lint |

---

## FAQ

### Is Relay free?

Yes. Open a room and share the link. You can also self-host it on Node.js 20+ or deploy it with the included `render.yaml`.

### Do my files go through the server?

No. File bytes use WebRTC data channels directly between browsers. The server stores only file metadata (name, size, type, sender) in memory and relays WebRTC signaling messages.

### Are files encrypted?

WebRTC data channels use DTLS encryption in transit. A TURN relay forwards encrypted packets and cannot read file contents. However, anyone you send a file to can save it, and a malicious room member can send you unwanted content. Only share rooms with people you trust.

### Are rooms private?

Rooms are private in the sense that they have no listing, set `noindex, nofollow`, and are protected by a random six-character code. They are not authenticated. Anyone who learns the code can join, read the shared text and see file metadata.

### Is the shared text encrypted?

No. The shared notepad is synchronized through Socket.IO and stored in server memory while the room exists. Do not use it for passwords, keys or other secrets.

### How large can files be?

Up to 100 MB per file, with up to 40 files per room and 20 files per sender per room. Very large files depend on available browser memory and the quality of the peer connection.

### Does Relay work behind NAT, mobile networks or symmetric NAT?

Yes, with TURN. STUN handles most home and office networks. For symmetric NAT or carrier-grade NAT, set `VITE_TURN_URL` (and credentials) to a managed TURN service and rebuild. A best-effort public TURN fallback is included.

### Does Relay work on mobile browsers?

Yes. The UI is responsive and the networking uses standard WebSocket and WebRTC APIs supported by modern mobile browsers. Free-tier hosting and mobile carrier NAT can make peer connections slower.

### What happens when everyone leaves a room?

The room stays in memory for 10 minutes after the last member leaves. After that it is pruned and the text and metadata are gone. Files never lived on the server.

### Why did my room disappear?

If the server restarted or a free Render instance went to sleep, all in-memory rooms are lost. Create a new room. Keep the free instance awake with a health-check pinger or use paid hosting for persistent uptime.

### Can I use my own domain?

Yes. Set your proxy or host to forward to `PORT`, keep `BIND_HOST=0.0.0.0`, and leave `CORS_ORIGIN` unset for same-origin only or set it to your exact public origin. Update the canonical URL, Open Graph tags, `sitemap.xml`, `robots.txt` and `manifest.json` if you want full SEO for your domain.

### Is there an API or bot support?

Not yet. The real-time protocol is Socket.IO events documented in the source and in this README. A bot would join a room, listen for `room-state` and `text-update`, and could relay metadata and signaling.

### How do I report a security issue?

Please review [audit.md](audit.md) first. If you find a new issue, open a private report with the repository owner instead of a public exploit post.

---

## Security Audit

All critical, high, medium and low findings from the deep review, including the null-payload crash fix, IP-based rate limits, file ownership checks, CSP tightening, reconnect state reset, duplicate-send race fix and strict TypeScript. All are documented with status in [audit.md](audit.md).

---

<div align="center">
  <strong>Relay</strong>: real-time text, peer-to-peer files, zero accounts.<br />
  <sub>Built with React, Vite, Socket.IO, Express and WebRTC.</sub>
</div>
