/** Token bucket: `burst` actions at once, refilled at `perSecond`. */
class Bucket {
  constructor({ burst, perSecond }, now = Date.now()) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.tokens = burst;
    this.at = now;
  }
  take(now = Date.now()) {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  isFull(now = Date.now()) {
    return this.tokens + ((now - this.at) / 1000) * this.perSecond >= this.burst;
  }
}

/** Buckets shared by key (for example an IP address). Call sweep() now and then. */
class KeyedLimiter {
  constructor(rule) {
    this.rule = rule;
    this.buckets = new Map();
  }
  take(key, now = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket) this.buckets.set(key, (bucket = new Bucket(this.rule, now)));
    return bucket.take(now);
  }
  sweep(now = Date.now()) {
    for (const [key, bucket] of this.buckets) if (bucket.isFull(now)) this.buckets.delete(key);
  }
}

// Per-connection budgets, by kind of action.
const RULES = {
  chat: { burst: 6, perSecond: 1 },
  reaction: { burst: 12, perSecond: 4 },
  queue: { burst: 20, perSecond: 1 },
  control: { burst: 15, perSecond: 3 },
  session: { burst: 8, perSecond: 0.2 },
  read: { burst: 15, perSecond: 2 },
  ticket: { burst: 2, perSecond: 1 / 1800 },
};

module.exports = { Bucket, KeyedLimiter, RULES };
