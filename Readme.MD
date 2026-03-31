# Game Leaderboard Redis

Redis-powered backend for game sessions, leaderboard scoring, round submissions, and real-time updates via Server-Sent Events (SSE).

## What This Project Demonstrates

- Atomic Redis operations using Lua scripts
- Session management with forced single active session per user
- Leaderboard scoring and rank queries with Redis Sorted Sets
- Timed game rounds with atomic duplicate/expiry checks
- Pub/Sub to SSE bridge for real-time leaderboard updates
- Integration tests using in-memory Redis
- Redis memory analysis for hash and sorted set encodings

## Tech Stack

- Node.js (CommonJS)
- Express
- Redis 7
- Jest + Supertest
- Docker / Docker Compose

## Project Structure

- `src/server.js` - Express routes and app startup
- `src/redis.js` - Redis client and connection helper
- `src/lua.js` - Lua scripts for atomic operations
- `src/keys.js` - Redis key naming helpers
- `src/sse.js` - SSE hub + Redis Pub/Sub bridge
- `src/config.js` - Environment configuration
- `test/integration.test.js` - End-to-end integration tests
- `MEMORY_ANALYSIS.md` - Redis memory/encoding observations

## Prerequisites

- Node.js 20+
- npm
- Docker (optional, for containerized run)

## Configuration

Copy the example environment file and adjust values if needed:

```bash
cp .env.example .env
```

Environment variables:

- `REDIS_URL` (default: `redis://localhost:6379`)
- `API_PORT` (default: `3000`)
- `SESSION_TTL_SECONDS` (default: `1800`)
- `SSE_CHANNEL` (default: `game-events`)
- `QUIZ_CORRECT_POINTS` (default: `10`)

## Run Locally (Node + Redis)

1. Start a Redis server (local or container).
2. Install dependencies:

```bash
npm install
```

3. Start the API:

```bash
npm run start
```

Health check:

```bash
curl http://localhost:3000/health
```

## Run with Docker Compose

```bash
docker compose up --build
```

Services:

- API: `http://localhost:3000`
- Redis: `localhost:6379`

## API Endpoints

### Health

- `GET /health`

### Sessions

- `POST /api/sessions`
  - Body: `{ "userId": "u1", "ipAddress": "1.2.3.4", "deviceType": "desktop" }`
  - Creates a new session and atomically invalidates previous sessions for that user.

### Leaderboard

- `POST /api/leaderboard/scores`
  - Body: `{ "playerId": "p1", "points": 25 }`
  - Atomically increments player score.

- `GET /api/leaderboard/top/:count`
  - Returns top players with rank and score.

- `GET /api/leaderboard/player/:playerId`
  - Returns player score, rank, percentile, and nearby players.

### Game Rounds and Submissions

- `POST /api/game/rounds`
  - Body: `{ "gameId": "g1", "roundId": "r1", "durationMs": 60000 }`
  - Creates a timed round.

- `POST /api/game/submit`
  - Body: `{ "gameId": "g1", "roundId": "r1", "playerId": "p1", "answer": "A" }`
  - Atomically enforces:
    - round exists
    - round not expired
    - no duplicate submission per player
  - On success, updates leaderboard score.

### SSE Events

- `GET /api/events`
  - Opens an SSE stream.
  - Event types emitted include:
    - `connected`
    - `leaderboard_updated`
    - `answer_processed`

### Admin Sessions

- `GET /api/admin/sessions/user/:userId`
  - Lists active sessions for a user.

- `DELETE /api/admin/sessions/:sessionId`
  - Invalidates a specific session.

## Example Requests

Create session:

```bash
curl -X POST http://localhost:3000/api/sessions \
  -H "Content-Type: application/json" \
  -d '{"userId":"u1","ipAddress":"10.0.0.2","deviceType":"mobile"}'
```

Increment score:

```bash
curl -X POST http://localhost:3000/api/leaderboard/scores \
  -H "Content-Type: application/json" \
  -d '{"playerId":"player-1","points":10}'
```

Get top 10:

```bash
curl http://localhost:3000/api/leaderboard/top/10
```

Stream SSE:

```bash
curl -N http://localhost:3000/api/events
```

## Testing

Run integration tests:

```bash
npm test
```

The test suite covers:

- Session creation + invalidation behavior
- Leaderboard score updates and rank queries
- Round submission success/duplicate/expired flows
- Admin session listing/deletion
- Redis Pub/Sub forwarding to SSE clients

## Redis Memory Analysis

See `MEMORY_ANALYSIS.md` for measurements and conclusions on:

- Hash memory footprint (`session:{id}`)
- Large sorted set memory usage (`leaderboard:global` with 100k players)
- Encoding differences (`listpack` vs `skiplist`) and memory trade-offs

## Notes

- This API currently does not perform authentication/authorization.
- Input validation is intentionally lightweight for demonstration purposes.
- Error responses are standardized where practical for testability.
