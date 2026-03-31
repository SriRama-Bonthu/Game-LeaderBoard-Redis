const invalidateUserSessionsScript = `
local userSessionsKey = KEYS[1]
local sessionPrefix = ARGV[1]
local newSessionId = ARGV[2]

local existingSessionIds = redis.call('SMEMBERS', userSessionsKey)
for _, sid in ipairs(existingSessionIds) do
  redis.call('DEL', sessionPrefix .. sid)
end

redis.call('DEL', userSessionsKey)
redis.call('SADD', userSessionsKey, newSessionId)

return #existingSessionIds
`;

const submitGameAnswerScript = `
local roundKey = KEYS[1]
local submissionsKey = KEYS[2]
local leaderboardKey = KEYS[3]

local playerId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local points = tonumber(ARGV[3])

local endTime = redis.call('HGET', roundKey, 'endTime')
if not endTime then
  return {'ERROR', 'ROUND_NOT_FOUND'}
end

if nowMs >= tonumber(endTime) then
  return {'ERROR', 'ROUND_EXPIRED'}
end

if redis.call('SISMEMBER', submissionsKey, playerId) == 1 then
  return {'ERROR', 'DUPLICATE_SUBMISSION'}
end

redis.call('SADD', submissionsKey, playerId)
local newScore = redis.call('ZINCRBY', leaderboardKey, points, playerId)

return {'SUCCESS', tostring(newScore)}
`;

module.exports = {
  invalidateUserSessionsScript,
  submitGameAnswerScript
};