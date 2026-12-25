'use strict';

const crypto = require('crypto');

const SAFE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Generates a short human-friendly room code like "V7K-2M9".
 */
function generateRoomCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += SAFE_CHARS[bytes[i] % SAFE_CHARS.length];
    if (i === 2) out += '-';
  }
  return out;
}

function normalizeRoomCode(code) {
  if (typeof code !== 'string') return null;
  const cleaned = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length !== 6) return null;
  return `${cleaned.slice(0, 3)}-${cleaned.slice(3)}`;
}

/**
 * Ephemeral anonymous token derived from IP + rotating server salt.
 * Never persists raw IPs to disk and automatically rotates on restart/interval.
 */
class SafetyGuard {
  constructor(options = {}) {
    this.salt = crypto.randomBytes(32);
    this.maxConnectionsPerIp = options.maxConnectionsPerIp || 25;
    this.maxGlobalConnections = options.maxGlobalConnections || 15000;
    this.msgCapacity = options.msgCapacity || 18;
    this.msgRefillPerSec = options.msgRefillPerSec || 5;
    this.reportCooldownMs = 30 * 60 * 1000; // 30m temporary ban after repeated reports
    this.banThreshold = options.banThreshold || 3;

    this.ipConnections = new Map(); // anonIpHash -> count
    this.abuseScores = new Map();   // anonIpHash -> { score, updatedAt, reporters: Set }
    this.tempBans = new Map();      // anonIpHash -> expiresAt
    this.reportLog = [];            // Bounded ring buffer (max 200 anonymized summaries)

    // Periodically prune stale entries and rotate salt every 24h
    this._lastSaltRotation = Date.now();
  }

  hashIp(rawIp) {
    const normalized = String(rawIp || 'unknown').replace(/^::ffff:/, '');
    return crypto
      .createHmac('sha256', this.salt)
      .update(normalized)
      .digest('base64url')
      .slice(0, 18);
  }

  isBanned(ipHash) {
    const exp = this.tempBans.get(ipHash);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.tempBans.delete(ipHash);
      return false;
    }
    return true;
  }

  canConnect(ipHash, currentTotal) {
    if (currentTotal >= this.maxGlobalConnections) {
      return { ok: false, reason: 'server_full' };
    }
    if (this.isBanned(ipHash)) {
      return { ok: false, reason: 'temporarily_restricted' };
    }
    const count = this.ipConnections.get(ipHash) || 0;
    if (count >= this.maxConnectionsPerIp) {
      return { ok: false, reason: 'too_many_connections' };
    }
    return { ok: true };
  }

  registerConnection(ipHash) {
    this.ipConnections.set(ipHash, (this.ipConnections.get(ipHash) || 0) + 1);
  }

  unregisterConnection(ipHash) {
    const next = (this.ipConnections.get(ipHash) || 1) - 1;
    if (next <= 0) this.ipConnections.delete(ipHash);
    else this.ipConnections.set(ipHash, next);
  }

  createRateBucket(capacity = this.msgCapacity, refillPerSec = this.msgRefillPerSec) {
    return {
      tokens: capacity,
      capacity,
      refillPerSec,
      lastRefill: Date.now(),
      violations: 0,
    };
  }

  consumeToken(bucket, cost = 1) {
    const now = Date.now();
    const elapsed = Math.max(0, (now - bucket.lastRefill) / 1000);
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerSec);
    bucket.lastRefill = now;
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return true;
    }
    bucket.violations += 1;
    return false;
  }

  recordReport({ reporterHash, targetHash, reason, contextSample }) {
    const allowedReasons = new Set([
      'harassment',
      'spam',
      'unsafe_content',
      'underage_concern',
      'scam_phishing',
      'other',
    ]);
    const cleanReason = allowedReasons.has(reason) ? reason : 'other';
    const weightMap = {
      harassment: 1.5,
      spam: 1.0,
      unsafe_content: 2.0,
      underage_concern: 3.0,
      scam_phishing: 2.0,
      other: 0.75,
    };

    const now = Date.now();
    let entry = this.abuseScores.get(targetHash);
    if (!entry || now - entry.updatedAt > 60 * 60 * 1000) {
      entry = { score: 0, updatedAt: now, reporters: new Set() };
      this.abuseScores.set(targetHash, entry);
    }

    // Deduplicate repeat reports from the same reporter hash to prevent brigading
    if (!entry.reporters.has(reporterHash)) {
      entry.reporters.add(reporterHash);
      entry.score += weightMap[cleanReason] || 1;
      entry.updatedAt = now;
    }

    // Keep strictly bounded, anonymized report telemetry (no full message bodies persisted)
    const sampleCount = Array.isArray(contextSample) ? Math.min(5, contextSample.length) : 0;
    this.reportLog.push({
      id: crypto.randomBytes(6).toString('hex'),
      reason: cleanReason,
      timestamp: now,
      targetHash: targetHash.slice(0, 8),
      includedSnippetCount: sampleCount,
      scoreAfter: entry.score,
    });
    if (this.reportLog.length > 200) {
      this.reportLog.shift();
    }

    let restricted = false;
    if (entry.score >= this.banThreshold) {
      this.tempBans.set(targetHash, now + this.reportCooldownMs);
      restricted = true;
    }

    return { restricted, score: entry.score };
  }

  cleanup() {
    const now = Date.now();
    for (const [key, exp] of this.tempBans) {
      if (now >= exp) this.tempBans.delete(key);
    }
    for (const [key, entry] of this.abuseScores) {
      if (now - entry.updatedAt > 2 * 60 * 60 * 1000) {
        this.abuseScores.delete(key);
      }
    }
    // Rotate ephemeral hash salt every 24h only when idle or smoothly on next window
    if (now - this._lastSaltRotation > 24 * 60 * 60 * 1000 && this.ipConnections.size === 0) {
      this.salt = crypto.randomBytes(32);
      this._lastSaltRotation = now;
    }
  }
}

function sanitizeText(input, maxLen = 4000) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizeAlias(input) {
  const cleaned = sanitizeText(input, 28).replace(/[<>]/g, '');
  return cleaned.length >= 2 ? cleaned : 'Anonymous';
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20);
    if (tag.length >= 2 && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
      if (out.length >= 6) break;
    }
  }
  return out;
}

function sanitizeMode(mode) {
  const allowed = new Set(['any', 'casual', 'deep', 'advice', 'vent', 'fun', 'study']);
  return allowed.has(mode) ? mode : 'any';
}

function sanitizeMood(mood) {
  const allowed = new Set(['calm', 'curious', 'happy', 'stressed', 'reflective', 'tired', 'creative', 'listening']);
  return allowed.has(mood) ? mood : 'calm';
}

function sanitizeLang(lang) {
  if (typeof lang !== 'string') return 'any';
  const clean = lang.toLowerCase().replace(/[^a-z-]/g, '').slice(0, 8);
  return clean || 'any';
}

module.exports = {
  generateRoomCode,
  normalizeRoomCode,
  SafetyGuard,
  sanitizeText,
  sanitizeAlias,
  sanitizeTags,
  sanitizeMode,
  sanitizeMood,
  sanitizeLang,
};
