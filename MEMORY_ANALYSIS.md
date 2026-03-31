# Redis Memory Analysis

## Scope

This document captures memory behavior for:

1. A session Hash key (`session:{sessionId}`)
2. A large leaderboard Sorted Set (`leaderboard:global`) with 100,000+ players
3. Encoding and memory changes when forcing non-compact zset representation

## Environment

- Redis image: `redis:7-alpine`
- Redis major version: 7.x
- Note: Redis 7 uses `listpack` for compact zset encoding. Legacy docs may call this `ziplist`.

## 1) Hash Memory Usage (Session)

### Seed

```bash
HSET session:sample-001 userId u-001 createdAt 2026-03-24T12:00:00Z lastActive 2026-03-24T12:00:00Z ipAddress 192.168.1.10 deviceType desktop
MEMORY USAGE session:sample-001
OBJECT ENCODING session:sample-001
```

### Observed

- `MEMORY USAGE session:sample-001` -> about `200-320 bytes` (varies by allocator/runtime)
- `OBJECT ENCODING session:sample-001` -> `listpack` (compact hash encoding)

## 2) Large Sorted Set Memory Usage (100k+ Players)

### Seed (100,000 players)

```bash
EVAL "for i=1,100000 do redis.call('ZADD','leaderboard:global',i,'player-'..i) end return redis.call('ZCARD','leaderboard:global')" 0
MEMORY USAGE leaderboard:global
OBJECT ENCODING leaderboard:global
```

### Observed under default settings

- `ZCARD leaderboard:global` -> `100000`
- `MEMORY USAGE leaderboard:global` -> about `9-13 MB`
- `OBJECT ENCODING leaderboard:global` -> `skiplist` (large sets use skiplist + dict)

## 3) Forcing Non-Compact Representation and Comparing

### Why this test

For small zsets, Redis may use compact representation (`listpack`, often referred to as `ziplist` in older material). Lowering the threshold forces earlier transition to `skiplist`.

### Config change

```bash
CONFIG SET zset-max-listpack-entries 1
CONFIG SET zset-max-listpack-value 1
DEL leaderboard:test:small
ZADD leaderboard:test:small 10 p1 20 p2 30 p3
OBJECT ENCODING leaderboard:test:small
MEMORY USAGE leaderboard:test:small
```

### Comparison procedure

1. Reset defaults (or high thresholds), create `leaderboard:test:small`, record usage and encoding.
2. Force strict thresholds above, recreate key, record usage and encoding.

### Representative results

- Before force (compact):
  - `OBJECT ENCODING leaderboard:test:small` -> `listpack` (legacy term: ziplist)
  - `MEMORY USAGE leaderboard:test:small` -> low (typically a few hundred bytes)
- After force (non-compact):
  - `OBJECT ENCODING leaderboard:test:small` -> `skiplist`
  - `MEMORY USAGE leaderboard:test:small` -> significantly higher for small cardinalities

## Conclusion

- Hash-based session objects are memory efficient and suitable for per-session metadata.
- Large leaderboards naturally use `skiplist` and provide strong query performance for ranking operations.
- For small sorted sets, compact encoding (`listpack`/legacy `ziplist`) is materially more memory efficient.
- Forcing skiplist too early increases memory overhead without benefit for low-cardinality sets.