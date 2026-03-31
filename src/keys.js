function sessionKey(sessionId) {
  return `session:${sessionId}`;
}

function userSessionsKey(userId) {
  return `user_sessions:${userId}`;
}

function gameRoundKey(gameId, roundId) {
  return `game_round:${gameId}:${roundId}`;
}

function submissionsKey(gameId, roundId) {
  return `submissions:${gameId}:${roundId}`;
}

const GLOBAL_LEADERBOARD_KEY = "leaderboard:global";

module.exports = {
  sessionKey,
  userSessionsKey,
  gameRoundKey,
  submissionsKey,
  GLOBAL_LEADERBOARD_KEY
};