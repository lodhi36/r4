/**
 * High-performance Multi-Tier (L1 In-Memory + L2 Redis) Cache for RideHub Backend
 * Provides microsecond (<1ms) response times for read-heavy operations:
 * - Store Profiles & Locations
 * - Customer Details
 * - Active Bookings
 * - Menu Items
 */

const Redis = require('ioredis');

class MultiTierCacheService {
  constructor() {
    this.memoryCache = new Map();
    this.redisClient = null;
    this.isRedisConnected = false;

    // Connect to Redis on localhost:6379
    try {
      this.redisClient = new Redis({
        host: process.env.REDIS_HOST || '127.0.0.1',
        port: Number(process.env.REDIS_PORT || 6379),
        lazyConnect: false,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
        retryStrategy: (times) => {
          if (times > 3) return null; // Stop reconnecting after 3 tries to prevent log noise
          return Math.min(times * 200, 2000);
        },
      });

      this.redisClient.on('connect', () => {
        this.isRedisConnected = true;
        console.log('⚡ [REDIS CACHE] Connected to Redis service successfully.');
      });

      this.redisClient.on('error', (err) => {
        this.isRedisConnected = false;
        // Graceful error handling - L1 memory cache continues seamlessly
      });
    } catch (err) {
      this.isRedisConnected = false;
    }

    // Periodic cleanup of expired L1 entries
    this.cleanupInterval = setInterval(() => this.cleanupExpired(), 3 * 60 * 1000);
    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }
  }

  // Synchronous L1 Fast Read (<0.01ms)
  get(key) {
    const entry = this.memoryCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.memoryCache.delete(key);
      return null;
    }
    return entry.value;
  }

  // Synchronous L1 Fast Write (<0.01ms) + async L2 Redis background sync
  set(key, value, ttlMs = 60 * 1000) {
    this.memoryCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });

    if (this.isRedisConnected && this.redisClient) {
      const ttlSec = Math.max(1, Math.round(ttlMs / 1000));
      this.redisClient.set(key, JSON.stringify(value), 'EX', ttlSec).catch(() => {});
    }
  }

  // Async Multi-tier Read (L1 -> L2 Redis)
  async getAsync(key) {
    const l1Val = this.get(key);
    if (l1Val !== null) return l1Val;

    if (this.isRedisConnected && this.redisClient) {
      try {
        const raw = await this.redisClient.get(key);
        if (raw) {
          const parsed = JSON.parse(raw);
          // Populate L1 cache for subsequent instant hits
          this.set(key, parsed, 30 * 1000);
          return parsed;
        }
      } catch (_) {}
    }
    return null;
  }

  // Async Multi-tier Write
  async setAsync(key, value, ttlMs = 60 * 1000) {
    this.set(key, value, ttlMs);
  }

  del(key) {
    this.memoryCache.delete(key);
    if (this.isRedisConnected && this.redisClient) {
      this.redisClient.del(key).catch(() => {});
    }
  }

  clearPrefix(prefix) {
    const p = String(prefix);
    for (const key of this.memoryCache.keys()) {
      if (key.startsWith(p)) {
        this.memoryCache.delete(key);
      }
    }
    if (this.isRedisConnected && this.redisClient) {
      this.redisClient.keys(`${p}*`).then((keys) => {
        if (keys && keys.length > 0) {
          this.redisClient.del(...keys).catch(() => {});
        }
      }).catch(() => {});
    }
  }

  flushAll() {
    this.memoryCache.clear();
    if (this.isRedisConnected && this.redisClient) {
      this.redisClient.flushdb().catch(() => {});
    }
  }

  cleanupExpired() {
    const now = Date.now();
    for (const [key, entry] of this.memoryCache.entries()) {
      if (now > entry.expiresAt) {
        this.memoryCache.delete(key);
      }
    }
  }
}

const cacheService = new MultiTierCacheService();
module.exports = cacheService;
