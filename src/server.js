const express = require("express");
const { v4: uuidv4 } = require("uuid");
const config = require("./config");
const { redis, connectRedis } = require("./redis");
const { invalidateUserSessionsScript, submitGameAnswerScript } = require("./lua");
const { SseHub, startPubSubBridge } = require("./sse");
const {
  sessionKey,
  userSessionsKey,
  gameRoundKey,
  submissionsKey,
  GLOBAL_LEADERBOARD_KEY
} = require("./keys");

const app = express();
app.use(express.json());

const sseHub = new SseHub();
let pubSubSubscriber;

function toIsoNow() {
  return new Date().toISOString();
}

function parseScoreValue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  return Number(value);
}

function normalizeTopEntries(zrangePairs, startRank) {
  const result = [];
  for (let i = 0; i < zrangePairs.length; i += 2) {
    result.push({
      rank: startRank + i / 2,
      playerId: zrangePairs[i],
      score: Number(zrangePairs[i + 1])
    });
  }
  return result;
}

async function publishEvent(event, data) {
  await redis.publish(config.sseChannel, JSON.stringify({ event, data }));
}

async function initializeRealtimeBridge() {
  if (!pubSubSubscriber || !pubSubSubscriber.isOpen) {
    pubSubSubscriber = await startPubSubBridge(redis, sseHub);
  }
  return pubSubSubscriber;
}

async function shutdownRealtimeBridge() {
  if (pubSubSubscriber && pubSubSubscriber.isOpen) {
    await pubSubSubscriber.unsubscribe(config.sseChannel);
    await pubSubSubscriber.quit();
  }
  pubSubSubscriber = undefined;
}

app.get("/health", async (_req, res) => {
  try {
    const pong = await redis.ping();
    if (pong !== "PONG") {
      return res.status(503).json({ status: "UNHEALTHY" });
    }
    return res.status(200).json({ status: "OK" });
  } catch (error) {
    return res.status(503).json({ status: "UNHEALTHY", error: error.message });
  }
});

app.post("/api/sessions", async (req, res) => {
  try {
    const { userId, ipAddress, deviceType } = req.body || {};
    if (!userId || !ipAddress || !deviceType) {
      return res.status(400).json({ error: "userId, ipAddress, and deviceType are required" });
    }

    const sessionId = uuidv4();
    const skey = sessionKey(sessionId);
    const uSessionsKey = userSessionsKey(userId);
    const nowIso = toIsoNow();

    await redis.eval(invalidateUserSessionsScript, {
      keys: [uSessionsKey],
      arguments: ["session:", sessionId]
    });

    await redis.hSet(skey, {
      userId,
      createdAt: nowIso,
      lastActive: nowIso,
      ipAddress,
      deviceType
    });
    await redis.expire(skey, config.sessionTtlSeconds);

    return res.status(201).json({ sessionId });
  } catch (error) {
    console.error("Failed to create session", error);
    return res.status(500).json({ error: "Failed to create session" });
  }
});

app.post("/api/leaderboard/scores", async (req, res) => {
  try {
    const { playerId, points } = req.body || {};
    if (!playerId || typeof points !== "number") {
      return res.status(400).json({ error: "playerId and numeric points are required" });
    }

    const newScoreRaw = await redis.zIncrBy(GLOBAL_LEADERBOARD_KEY, points, playerId);
    const newScore = Number(newScoreRaw);

    await publishEvent("leaderboard_updated", { playerId, newScore });

    return res.status(200).json({ playerId, newScore });
  } catch (error) {
    console.error("Failed to update leaderboard score", error);
    return res.status(500).json({ error: "Failed to update leaderboard score" });
  }
});

app.get("/api/leaderboard/top/:count", async (req, res) => {
  try {
    const count = Number(req.params.count);
    if (!Number.isInteger(count) || count <= 0) {
      return res.status(400).json({ error: "count must be a positive integer" });
    }

    const topEntries = await redis.sendCommand([
      "ZREVRANGE",
      GLOBAL_LEADERBOARD_KEY,
      "0",
      String(count - 1),
      "WITHSCORES"
    ]);

    return res.status(200).json(normalizeTopEntries(topEntries, 1));
  } catch (error) {
    console.error("Failed to fetch top leaderboard entries", error);
    return res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

app.get("/api/leaderboard/player/:playerId", async (req, res) => {
  try {
    const { playerId } = req.params;
    const score = parseScoreValue(await redis.zScore(GLOBAL_LEADERBOARD_KEY, playerId));
    if (score === null) {
      return res.status(404).json({ error: "Player not found" });
    }

    const rankZeroBased = await redis.zRevRank(GLOBAL_LEADERBOARD_KEY, playerId);
    const totalPlayers = Number(await redis.zCard(GLOBAL_LEADERBOARD_KEY));
    const rank = Number(rankZeroBased) + 1;
    const percentile = Number((((totalPlayers - rank) / totalPlayers) * 100).toFixed(2));

    const aboveStart = Math.max(0, rank - 3);
    const aboveEnd = rank - 2;
    const belowStart = rank;
    const belowEnd = rank + 1;

    const [abovePairs, belowPairs] = await Promise.all([
      aboveEnd >= aboveStart
        ? redis.sendCommand([
            "ZREVRANGE",
            GLOBAL_LEADERBOARD_KEY,
            String(aboveStart),
            String(aboveEnd),
            "WITHSCORES"
          ])
        : Promise.resolve([]),
      redis.sendCommand([
        "ZREVRANGE",
        GLOBAL_LEADERBOARD_KEY,
        String(belowStart),
        String(belowEnd),
        "WITHSCORES"
      ])
    ]);

    return res.status(200).json({
      playerId,
      score,
      rank,
      percentile,
      nearbyPlayers: {
        above: normalizeTopEntries(abovePairs, aboveStart + 1),
        below: normalizeTopEntries(belowPairs, belowStart + 1)
      }
    });
  } catch (error) {
    console.error("Failed to fetch player leaderboard context", error);
    return res.status(500).json({ error: "Failed to fetch player details" });
  }
});

app.post("/api/game/rounds", async (req, res) => {
  try {
    const { gameId, roundId, durationMs } = req.body || {};
    if (!gameId || !roundId || typeof durationMs !== "number" || durationMs <= 0) {
      return res
        .status(400)
        .json({ error: "gameId, roundId, and positive numeric durationMs are required" });
    }

    const nowMs = Date.now();
    const endTime = nowMs + durationMs;
    const rKey = gameRoundKey(gameId, roundId);

    await redis.hSet(rKey, {
      gameId,
      roundId,
      createdAt: String(nowMs),
      endTime: String(endTime)
    });
    await redis.expire(rKey, Math.ceil(durationMs / 1000) + 60);

    return res.status(201).json({ gameId, roundId, endTime });
  } catch (error) {
    console.error("Failed to create game round", error);
    return res.status(500).json({ error: "Failed to create game round" });
  }
});

app.post("/api/game/submit", async (req, res) => {
  try {
    const { gameId, roundId, playerId, answer } = req.body || {};
    if (!gameId || !roundId || !playerId || !answer) {
      return res.status(400).json({ error: "gameId, roundId, playerId, and answer are required" });
    }

    const rKey = gameRoundKey(gameId, roundId);
    const sKey = submissionsKey(gameId, roundId);
    const result = await redis.eval(submitGameAnswerScript, {
      keys: [rKey, sKey, GLOBAL_LEADERBOARD_KEY],
      arguments: [playerId, String(Date.now()), String(config.quizCorrectPoints)]
    });

    const [status, value] = result;

    if (status === "ERROR") {
      if (value === "DUPLICATE_SUBMISSION") {
        return res.status(400).json({ status: "ERROR", code: value });
      }
      if (value === "ROUND_EXPIRED") {
        return res.status(403).json({ status: "ERROR", code: value });
      }
      if (value === "ROUND_NOT_FOUND") {
        return res.status(404).json({ status: "ERROR", code: value });
      }
      return res.status(400).json({ status: "ERROR", code: value || "UNKNOWN_ERROR" });
    }

    const newScore = Number(value);
    await publishEvent("leaderboard_updated", { playerId, newScore });
    await publishEvent("answer_processed", { gameId, roundId, playerId, status: "SUCCESS" });

    return res.status(200).json({ status: "SUCCESS", newScore });
  } catch (error) {
    console.error("Failed to submit answer", error);
    return res.status(500).json({ error: "Failed to submit answer" });
  }
});

app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  res.write(`event: connected\ndata: ${JSON.stringify({ clients: sseHub.clientCount() + 1 })}\n\n`);
  sseHub.addClient(res);

  const keepAlive = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    sseHub.removeClient(res);
  });
});

app.get("/api/admin/sessions/user/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    const uSessionsKey = userSessionsKey(userId);
    const ids = await redis.sMembers(uSessionsKey);

    const sessionObjects = [];
    for (const sid of ids) {
      const sessionData = await redis.hGetAll(sessionKey(sid));
      if (Object.keys(sessionData).length === 0) {
        await redis.sRem(uSessionsKey, sid);
        continue;
      }
      sessionObjects.push({
        sessionId: sid,
        ipAddress: sessionData.ipAddress,
        lastActive: sessionData.lastActive,
        deviceType: sessionData.deviceType
      });
    }

    return res.status(200).json(sessionObjects);
  } catch (error) {
    console.error("Failed to fetch admin sessions", error);
    return res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

app.delete("/api/admin/sessions/:sessionId", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const skey = sessionKey(sessionId);
    const userId = await redis.hGet(skey, "userId");

    await redis.del(skey);
    if (userId) {
      await redis.sRem(userSessionsKey(userId), sessionId);
    }

    return res.status(204).send();
  } catch (error) {
    console.error("Failed to delete session", error);
    return res.status(500).json({ error: "Failed to delete session" });
  }
});

async function start() {
  await connectRedis();
  await initializeRealtimeBridge();

  const server = app.listen(config.apiPort, () => {
    console.log(`API listening on port ${config.apiPort}`);
  });

  return server;
}

if (require.main === module) {
  start().catch((error) => {
    console.error("Failed to start server", error);
    process.exit(1);
  });
}

module.exports = {
  app,
  start,
  publishEvent,
  sseHub,
  initializeRealtimeBridge,
  shutdownRealtimeBridge
};