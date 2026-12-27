# IRLShooter server

Run from the repository root:

```bash
npm install
npm start
```

Node.js 20+. Check syntax with `npm run check`.

Render settings: Root Directory blank, Build Command `npm install`, Start Command `npm start`.

Health: `/healthz`; WebSocket: `/ws`; room search: `/api/rooms?q=...`.

A shot sends `game:hit-request` to the other player. The target must answer `game:hit-confirm` with the same `requestId` and `confirmed: true` before 20 points are deducted. `confirmed: false` or no answer within 10 seconds causes no score change. Camera video is never sent to the server.

Rooms are in memory and reset when the server restarts. The client must implement the `game:hit-request` prompt and `game:hit-confirm` response.
