const dotenv = require("dotenv");

dotenv.config();

module.exports = {
  apiPort: Number(process.env.API_PORT || 3000),
  redisUrl: process.env.REDIS_URL || "redis://localhost:6379",
  sessionTtlSeconds: Number(process.env.SESSION_TTL_SECONDS || 1800),
  sseChannel: process.env.SSE_CHANNEL || "game-events",
  quizCorrectPoints: Number(process.env.QUIZ_CORRECT_POINTS || 10)
};