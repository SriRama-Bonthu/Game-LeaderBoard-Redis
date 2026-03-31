const http = require("http");
const request = require("supertest");
const { RedisMemoryServer } = require("redis-memory-server");

const { GLOBAL_LEADERBOARD_KEY, sessionKey, userSessionsKey, gameRoundKey } = require("../src/keys");

jest.setTimeout(60000);

let redisServer;
let app;
let redis;
let connectRedis;
let initializeRealtimeBridge;
let shutdownRealtimeBridge;

beforeAll(async () => {
  redisServer = new RedisMemoryServer();
  const host = await redisServer.getHost();
  const port = await redisServer.getPort();

  process.env.REDIS_URL = `redis://${host}:${port}`;
  process.env.API_PORT = "3000";
  process.env.SSE_CHANNEL = "game-events";
  process.env.SESSION_TTL_SECONDS = "1800";
  process.env.QUIZ_CORRECT_POINTS = "10";

  jest.resetModules();

  ({ app, initializeRealtimeBridge, shutdownRealtimeBridge } = require("../src/server"));
  ({ redis, connectRedis } = require("../src/redis"));

  await connectRedis();
  await redis.flushAll();
  await initializeRealtimeBridge();
});

afterAll(async () => {
  await shutdownRealtimeBridge();
  if (redis && redis.isOpen) {
    await redis.quit();
  }
  if (redisServer) {
    await redisServer.stop();
  }
});

beforeEach(async () => {
  await redis.flushAll();
});

test("creates session hash/set with TTL and atomically invalidates old sessions", async () => {
  const payload = {
    userId: "test-user-123",
    ipAddress: "1.2.3.4",
    deviceType: "desktop"
  };

  const first = await request(app).post("/api/sessions").send(payload).expect(201);
  const firstId = first.body.sessionId;

  const h1 = await redis.hGetAll(sessionKey(firstId));
  expect(h1.userId).toBe(payload.userId);
  expect(h1.ipAddress).toBe(payload.ipAddress);
  expect(h1.deviceType).toBe(payload.deviceType);
  expect(h1.createdAt).toBeDefined();
  expect(h1.lastActive).toBeDefined();

  const ttl = await redis.ttl(sessionKey(firstId));
  expect(ttl).toBeGreaterThan(1700);

  const second = await request(app).post("/api/sessions").send(payload).expect(201);
  const secondId = second.body.sessionId;

  expect(await redis.exists(sessionKey(firstId))).toBe(0);
  expect(await redis.exists(sessionKey(secondId))).toBe(1);

  const sessions = await redis.sMembers(userSessionsKey(payload.userId));
  expect(sessions).toEqual([secondId]);
});

test("increments leaderboard score atomically and returns top + player context", async () => {
  await request(app)
    .post("/api/leaderboard/scores")
    .send({ playerId: "player-alpha", points: 50 })
    .expect(200)
    .expect((res) => {
      expect(res.body.newScore).toBe(50);
    });

  await request(app)
    .post("/api/leaderboard/scores")
    .send({ playerId: "player-alpha", points: 25 })
    .expect(200)
    .expect((res) => {
      expect(res.body.newScore).toBe(75);
    });

  const zscore = Number(await redis.zScore(GLOBAL_LEADERBOARD_KEY, "player-alpha"));
  expect(zscore).toBe(75);

  for (let i = 1; i <= 30; i += 1) {
    await redis.zAdd(GLOBAL_LEADERBOARD_KEY, [{ score: i, value: `p-${i}` }]);
  }

  const top = await request(app).get("/api/leaderboard/top/10").expect(200);
  expect(Array.isArray(top.body)).toBe(true);
  expect(top.body).toHaveLength(10);
  expect(top.body[0]).toHaveProperty("rank", 1);
  expect(top.body[0]).toHaveProperty("playerId");
  expect(top.body[0]).toHaveProperty("score");

  const details = await request(app).get("/api/leaderboard/player/p-15").expect(200);
  expect(details.body.playerId).toBe("p-15");
  expect(typeof details.body.rank).toBe("number");
  expect(typeof details.body.percentile).toBe("number");
  expect(Array.isArray(details.body.nearbyPlayers.above)).toBe(true);
  expect(Array.isArray(details.body.nearbyPlayers.below)).toBe(true);
});

test("processes game submissions atomically with success, duplicate and expired checks", async () => {
  const gameId = "g-501";
  const roundId = "r-3";

  await request(app)
    .post("/api/game/rounds")
    .send({ gameId, roundId, durationMs: 60000 })
    .expect(201);

  const success = await request(app)
    .post("/api/game/submit")
    .send({ gameId, roundId, playerId: "player-1", answer: "A" })
    .expect(200);
  expect(success.body.status).toBe("SUCCESS");
  expect(success.body.newScore).toBe(10);

  await request(app)
    .post("/api/game/submit")
    .send({ gameId, roundId, playerId: "player-1", answer: "A" })
    .expect(400)
    .expect((res) => {
      expect(res.body).toEqual({ status: "ERROR", code: "DUPLICATE_SUBMISSION" });
    });

  const expiredGameId = "g-501";
  const expiredRoundId = "r-9";
  const rKey = gameRoundKey(expiredGameId, expiredRoundId);
  await redis.hSet(rKey, {
    gameId: expiredGameId,
    roundId: expiredRoundId,
    createdAt: String(Date.now() - 10000),
    endTime: String(Date.now() - 1000)
  });

  await request(app)
    .post("/api/game/submit")
    .send({ gameId: expiredGameId, roundId: expiredRoundId, playerId: "player-2", answer: "B" })
    .expect(403)
    .expect((res) => {
      expect(res.body).toEqual({ status: "ERROR", code: "ROUND_EXPIRED" });
    });
});

test("lists and invalidates user sessions through admin endpoints", async () => {
  const userId = "admin-user-1";

  const created = await request(app)
    .post("/api/sessions")
    .send({ userId, ipAddress: "5.6.7.8", deviceType: "mobile" })
    .expect(201);
  const sid = created.body.sessionId;

  const listRes = await request(app).get(`/api/admin/sessions/user/${userId}`).expect(200);
  expect(listRes.body).toHaveLength(1);
  expect(listRes.body[0]).toMatchObject({
    sessionId: sid,
    ipAddress: "5.6.7.8",
    deviceType: "mobile"
  });

  await request(app).delete(`/api/admin/sessions/${sid}`).expect(204);

  expect(await redis.exists(sessionKey(sid))).toBe(0);
  expect(await redis.sIsMember(userSessionsKey(userId), sid)).toBe(false);
});

test("forwards Redis PubSub leaderboard updates to SSE clients", async () => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const receivedChunks = [];

  let sseReq;
  let sseRes;
  let connectedResolve;
  let updateResolve;

  const connected = new Promise((resolve) => {
    connectedResolve = resolve;
  });

  const update = new Promise((resolve, reject) => {
    updateResolve = resolve;
  });

  await new Promise((resolve, reject) => {
    sseReq = http.request(`${baseUrl}/api/events`, { method: "GET" }, (res) => {
      sseRes = res;
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        receivedChunks.push(chunk);
        const all = receivedChunks.join("");
        if (all.includes("event: connected")) {
          connectedResolve();
        }
        if (all.includes("event: leaderboard_updated") && all.includes('"playerId":"player-sse"')) {
          updateResolve();
        }
      });
      resolve();
    });

    sseReq.on("error", reject);
    sseReq.end();
  });

  await Promise.race([
    connected,
    new Promise((_, reject) => setTimeout(() => reject(new Error("SSE connect timeout")), 2500))
  ]);

  await request(server)
    .post("/api/leaderboard/scores")
    .send({ playerId: "player-sse", points: 15 })
    .expect(200);

  await Promise.race([
    update,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for SSE leaderboard_updated event")), 2500))
  ]);

  if (sseRes) {
    sseRes.destroy();
  }
  if (sseReq) {
    sseReq.destroy();
  }

  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});