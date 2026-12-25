'use strict';

/**
 * High-Scale Multi-Factor Matchmaking Engine (`server/matcher.js`)
 *
 * Designed to stay fast and accurate from 2 users up to tens of thousands of
 * waiting peers without O(N^2) scans:
 *
 * 1. Sharded inverted indexes:
 *    - `byTag` (tag -> Set<sessionId>) for exact/IDF-weighted tag overlap
 *    - `byLangMode` (`${lang}|${mode}` -> Set<sessionId>) for fast shard lookup
 *    - `byLang` (`lang` -> Set<sessionId>) for relaxed mode fallback
 *    - `allWaiting` (insertion-ordered Map) for anti-starvation & global fallback
 * 2. Two-stage retrieval:
 *    - Stage 1 (Recall): Gather a bounded candidate pool (<= MAX_CANDIDATES)
 *    - Stage 2 (Rank): Score candidates using:
 *        * IDF-weighted tag similarity (rare tags score higher than common tags)
 *        * Cosine similarity of anonymous 8-dim client-side ML style vectors
 *        * Mode & Mood complementarity matrix (e.g. `vent` <-> `listening`)
 *        * Smooth anti-starvation wait-time bonus + progressive pool expansion
 *        * Mutual blocklist + immediate-rematch avoidance + session quality prior
 * 3. Batch mutual-best-pair sweep (`runBatchMatch`) for high-traffic spikes.
 */

const VECTOR_DIM = 8;
const MAX_CANDIDATES = 72;
const RELAX_MODE_MS = 5000;
const EXPAND_GLOBAL_MS = 10000;

// Complementarity matrix: which moods/modes pair harmoniously
const MODE_AFFINITY = {
  any:    { any: 0.6, casual: 0.6, deep: 0.55, advice: 0.55, vent: 0.5, fun: 0.6, study: 0.55 },
  casual: { any: 0.65, casual: 1.0, deep: 0.5, advice: 0.45, vent: 0.35, fun: 0.85, study: 0.4 },
  deep:   { any: 0.55, casual: 0.5, deep: 1.0, advice: 0.75, vent: 0.65, fun: 0.35, study: 0.45 },
  advice: { any: 0.55, casual: 0.45, deep: 0.75, advice: 0.8, vent: 0.9, fun: 0.3, study: 0.55 },
  vent:   { any: 0.5, casual: 0.4, deep: 0.7, advice: 0.92, vent: 0.72, fun: 0.2, study: 0.15 },
  fun:    { any: 0.65, casual: 0.85, deep: 0.35, advice: 0.3, vent: 0.2, fun: 1.0, study: 0.3 },
  study:  { any: 0.5, casual: 0.35, deep: 0.45, advice: 0.5, vent: 0.15, fun: 0.3, study: 1.0 },
};

const MOOD_MODE_BONUS = {
  listening: { vent: 0.18, advice: 0.16, deep: 0.1 },
  calm:      { vent: 0.12, deep: 0.1, stressed: 0.12 },
  curious:   { deep: 0.12, fun: 0.1, study: 0.08 },
  reflective:{ deep: 0.16, advice: 0.1 },
  creative:  { fun: 0.12, deep: 0.1, casual: 0.08 },
  happy:     { fun: 0.14, casual: 0.12 },
};

/**
 * Validates and L2-normalizes an anonymous 8-dimensional ML preference vector.
 * Returns null if missing/invalid.
 */
function sanitizeVector(raw) {
  if (!Array.isArray(raw) || raw.length !== VECTOR_DIM) return null;
  const vec = new Float32Array(VECTOR_DIM);
  let normSq = 0;
  for (let i = 0; i < VECTOR_DIM; i++) {
    const val = Number(raw[i]);
    if (!Number.isFinite(val)) return null;
    const clamped = Math.max(0, Math.min(1, val));
    vec[i] = clamped;
    normSq += clamped * clamped;
  }
  if (normSq < 1e-6) return null;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < VECTOR_DIM; i++) {
    vec[i] *= invNorm;
  }
  return vec;
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  // Both vectors are already L2-normalized and non-negative -> [0, 1]
  return Math.max(0, Math.min(1, dot));
}

function addToIndex(indexMap, key, id) {
  let set = indexMap.get(key);
  if (!set) {
    set = new Set();
    indexMap.set(key, set);
  }
  set.add(id);
}

function removeFromIndex(indexMap, key, id) {
  const set = indexMap.get(key);
  if (!set) return;
  set.delete(id);
  if (set.size === 0) indexMap.delete(key);
}

/**
 * Sample up to `limit` elements from a Set efficiently (head-biased for FIFO fairness).
 */
function sampleSet(set, excludeId, target, limit) {
  if (!set) return;
  for (const id of set) {
    if (id === excludeId) continue;
    target.add(id);
    if (target.size >= limit) return;
  }
}

class MatchmakingEngine {
  constructor() {
    this.entries = new Map();     // sessionId -> Entry
    this.byTag = new Map();       // tag -> Set<sessionId>
    this.byLangMode = new Map();  // `${lang}|${mode}` -> Set<sessionId>
    this.byLang = new Map();      // lang -> Set<sessionId>
    this.byMode = new Map();      // mode -> Set<sessionId>

    // Rolling document frequencies for IDF weighting across active + recent tags
    this.tagCounts = new Map();
    this.totalIndexed = 0;

    // Telemetry
    this.lastBatchPairs = 0;
    this.lastSearchTimeMs = 0;
  }

  get size() {
    return this.entries.size;
  }

  has(sessionId) {
    return this.entries.has(sessionId);
  }

  get(sessionId) {
    return this.entries.get(sessionId);
  }

  keys() {
    return this.entries.keys();
  }

  add(sessionId, rawEntry) {
    this.remove(sessionId);
    const entry = {
      sessionId,
      joinedAt: rawEntry.joinedAt || Date.now(),
      tags: Array.isArray(rawEntry.tags) ? rawEntry.tags : [],
      mode: rawEntry.mode || 'any',
      mood: rawEntry.mood || 'calm',
      lang: rawEntry.lang || 'any',
      expandAll: Boolean(rawEntry.expandAll),
      vector: sanitizeVector(rawEntry.vector),
      qualityPrior: typeof rawEntry.qualityPrior === 'number' ? rawEntry.qualityPrior : 0.7,
    };

    this.entries.set(sessionId, entry);
    this.totalIndexed += 1;

    addToIndex(this.byLangMode, `${entry.lang}|${entry.mode}`, sessionId);
    addToIndex(this.byLang, entry.lang, sessionId);
    addToIndex(this.byMode, entry.mode, sessionId);

    for (const tag of entry.tags) {
      addToIndex(this.byTag, tag, sessionId);
      this.tagCounts.set(tag, (this.tagCounts.get(tag) || 0) + 1);
    }

    return entry;
  }

  remove(sessionId) {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    this.entries.delete(sessionId);
    this.totalIndexed = Math.max(0, this.totalIndexed - 1);

    removeFromIndex(this.byLangMode, `${entry.lang}|${entry.mode}`, sessionId);
    removeFromIndex(this.byLang, entry.lang, sessionId);
    removeFromIndex(this.byMode, entry.mode, sessionId);

    for (const tag of entry.tags) {
      removeFromIndex(this.byTag, tag, sessionId);
      const next = (this.tagCounts.get(tag) || 1) - 1;
      if (next <= 0) this.tagCounts.delete(tag);
      else this.tagCounts.set(tag, next);
    }
    return true;
  }

  clear() {
    this.entries.clear();
    this.byTag.clear();
    this.byLangMode.clear();
    this.byLang.clear();
    this.byMode.clear();
    this.tagCounts.clear();
    this.totalIndexed = 0;
  }

  tagIdf(tag) {
    const n = Math.max(2, this.totalIndexed);
    const df = this.tagCounts.get(tag) || 1;
    return Math.log(1 + (n + 1) / (df + 1));
  }

  /**
   * Stage 1: Fast bounded candidate retrieval from inverted indexes.
   */
  retrieveCandidates(entry) {
    const candidates = new Set();

    // 1. Tag inverted index (highest recall signal; sort rarest tags first!)
    if (entry.tags.length > 0) {
      const sortedTags = [...entry.tags].sort(
        (a, b) => (this.tagCounts.get(a) || 999) - (this.tagCounts.get(b) || 999)
      );
      for (const tag of sortedTags) {
        sampleSet(this.byTag.get(tag), entry.sessionId, candidates, MAX_CANDIDATES);
        if (candidates.size >= MAX_CANDIDATES) return candidates;
      }
    }

    // 2. Exact lang + mode shard
    sampleSet(
      this.byLangMode.get(`${entry.lang}|${entry.mode}`),
      entry.sessionId,
      candidates,
      MAX_CANDIDATES
    );
    if (entry.lang !== 'any') {
      sampleSet(
        this.byLangMode.get(`any|${entry.mode}`),
        entry.sessionId,
        candidates,
        MAX_CANDIDATES
      );
    }
    if (entry.mode !== 'any') {
      sampleSet(
        this.byLangMode.get(`${entry.lang}|any`),
        entry.sessionId,
        candidates,
        MAX_CANDIDATES
      );
    }
    if (candidates.size >= MAX_CANDIDATES) return candidates;

    // 3. Same language or same mode
    sampleSet(this.byLang.get(entry.lang), entry.sessionId, candidates, MAX_CANDIDATES);
    sampleSet(this.byMode.get(entry.mode), entry.sessionId, candidates, MAX_CANDIDATES);
    if (candidates.size >= MAX_CANDIDATES) return candidates;

    // 4. Oldest waiters in global queue for anti-starvation fairness
    sampleSet(this.entries.keys(), entry.sessionId, candidates, MAX_CANDIDATES);
    return candidates;
  }

  /**
   * Stage 2: Multi-factor compatibility score in [0..100+].
   */
  scorePair(a, b, now) {
    // Hard language gate
    const langCompatible =
      a.lang === 'any' || b.lang === 'any' || a.lang === b.lang;
    if (!langCompatible) return null;

    const waitA = Math.max(0, now - a.joinedAt);
    const waitB = Math.max(0, now - b.joinedAt);
    const maxWait = Math.max(waitA, waitB);

    const relaxedMode = a.expandAll || b.expandAll || maxWait >= RELAX_MODE_MS;
    const globalExpand = a.expandAll || b.expandAll || maxWait >= EXPAND_GLOBAL_MS;

    const modeAffinity =
      (MODE_AFFINITY[a.mode] && MODE_AFFINITY[a.mode][b.mode]) ?? 0.5;
    const exactMode = a.mode !== 'any' && a.mode === b.mode;

    if (!relaxedMode && a.mode !== 'any' && b.mode !== 'any' && modeAffinity < 0.6) {
      return null;
    }

    // IDF-weighted tag similarity
    let sharedTags = [];
    let tagScore = 0;
    if (a.tags.length > 0 && b.tags.length > 0) {
      const setB = new Set(b.tags);
      let sharedIdf = 0;
      let unionIdf = 0;
      const seen = new Set();
      for (const t of a.tags) {
        const w = this.tagIdf(t);
        unionIdf += w;
        seen.add(t);
        if (setB.has(t)) {
          sharedTags.push(t);
          sharedIdf += w;
        }
      }
      for (const t of b.tags) {
        if (!seen.has(t)) unionIdf += this.tagIdf(t);
      }
      const idfJaccard = unionIdf > 0 ? sharedIdf / unionIdf : 0;
      // Blend Jaccard with absolute IDF weight so rare exact overlaps shine
      tagScore = Math.min(1, idfJaccard * 0.72 + Math.min(1, sharedIdf / 4.5) * 0.28);

      if (sharedTags.length === 0 && !globalExpand) {
        return null;
      }
    }

    // ML 8-dim style vector cosine similarity
    let mlSim = null;
    let mlScore = 0.5;
    if (a.vector && b.vector) {
      mlSim = cosineSimilarity(a.vector, b.vector);
      mlScore = mlSim;
    }

    // Mood complementarity bonus (e.g. listening <-> vent)
    const moodBonusA = (MOOD_MODE_BONUS[a.mood] && MOOD_MODE_BONUS[a.mood][b.mode]) || 0;
    const moodBonusB = (MOOD_MODE_BONUS[b.mood] && MOOD_MODE_BONUS[b.mood][a.mode]) || 0;
    const moodBonus = Math.min(0.25, moodBonusA + moodBonusB);

    // Language exact bonus
    const langBonus = a.lang !== 'any' && a.lang === b.lang ? 0.08 : 0;

    // Anti-starvation wait fairness (smooth ramp up to 16 pts)
    const waitBonus = Math.min(16, (waitA + waitB) / 1500);

    // Mutual session quality prior (gentle weight so good vibes cluster)
    const qualityAvg = (a.qualityPrior + b.qualityPrior) * 0.5;

    // Weighted total
    const hasTags = a.tags.length > 0 || b.tags.length > 0;
    const hasVec = mlSim !== null;

    let rawTotal;
    if (hasTags && hasVec) {
      rawTotal = tagScore * 40 + mlScore * 28 + modeAffinity * 16 + moodBonus * 14 + qualityAvg * 6 + langBonus * 10;
    } else if (hasTags) {
      rawTotal = tagScore * 52 + modeAffinity * 24 + moodBonus * 18 + qualityAvg * 6 + langBonus * 10;
    } else if (hasVec) {
      rawTotal = mlScore * 48 + modeAffinity * 26 + moodBonus * 18 + qualityAvg * 8 + langBonus * 10;
    } else {
      rawTotal = modeAffinity * 55 + moodBonus * 25 + qualityAvg * 12 + langBonus * 10;
    }

    if (exactMode) rawTotal += 6;
    const total = rawTotal + waitBonus;

    // Friendly normalized compatibility percentage for UI transparency
    const matchPct = Math.round(
      Math.max(45, Math.min(99, 48 + rawTotal * 0.55))
    );

    const reasons = [];
    if (sharedTags.length > 0) reasons.push('tags');
    if (mlSim !== null && mlSim >= 0.68) reasons.push('style');
    if (exactMode) reasons.push('mode');
    if (moodBonus >= 0.12) reasons.push('mood');
    if (reasons.length === 0) reasons.push(globalExpand ? 'expanded' : 'compatible');

    return {
      score: total,
      sharedTags,
      mlSimilarity: mlSim !== null ? Math.round(mlSim * 100) : null,
      matchPct,
      reasons,
    };
  }

  /**
   * Find the single best partner for an incoming user entry.
   */
  findBestMatch(entry, canPairFn) {
    if (this.entries.size === 0) return null;
    const t0 = performance.now();
    const now = Date.now();
    const candidateIds = this.retrieveCandidates(entry);

    let best = null;
    for (const candId of candidateIds) {
      const peerEntry = this.entries.get(candId);
      if (!peerEntry) continue;
      if (canPairFn && !canPairFn(entry.sessionId, candId)) continue;

      const scored = this.scorePair(entry, peerEntry, now);
      if (!scored) continue;

      if (!best || scored.score > best.score) {
        best = {
          peerId: candId,
          ...scored,
        };
      }
    }

    this.lastSearchTimeMs = Math.round((performance.now() - t0) * 1000) / 1000;
    return best;
  }

  /**
   * High-volume batch mutual-best-pair matching sweep.
   * Collects top-scoring edges across waiting peers and greedily assigns
   * disjoint pairs from highest compatibility downward — fast even at thousands
   * of waiting users because each node only inspects <= MAX_CANDIDATES neighbors.
   */
  runBatchMatch(canPairFn, maxPairs = 500) {
    if (this.entries.size < 2) return [];
    const t0 = performance.now();
    const now = Date.now();

    const edges = [];
    const seenPairs = new Set();

    // Limit sweep slice to keep event loop ultra-responsive on huge bursts
    let inspectedNodes = 0;
    const nodeLimit = Math.min(this.entries.size, 600);

    for (const entry of this.entries.values()) {
      const cands = this.retrieveCandidates(entry);
      for (const candId of cands) {
        const pairKey = entry.sessionId < candId
          ? `${entry.sessionId}|${candId}`
          : `${candId}|${entry.sessionId}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const peerEntry = this.entries.get(candId);
        if (!peerEntry) continue;
        if (canPairFn && !canPairFn(entry.sessionId, candId)) continue;

        const scored = this.scorePair(entry, peerEntry, now);
        if (!scored) continue;
        edges.push({
          a: entry.sessionId,
          b: candId,
          ...scored,
        });
      }
      if (++inspectedNodes >= nodeLimit) break;
    }

    // Sort descending by global compatibility score
    edges.sort((x, y) => y.score - x.score);

    const used = new Set();
    const pairs = [];
    for (const edge of edges) {
      if (used.has(edge.a) || used.has(edge.b)) continue;
      used.add(edge.a);
      used.add(edge.b);
      pairs.push(edge);
      if (pairs.length >= maxPairs) break;
    }

    this.lastBatchPairs = pairs.length;
    this.lastSearchTimeMs = Math.round((performance.now() - t0) * 1000) / 1000;
    return pairs;
  }

  getDiagnostics() {
    return {
      waiting: this.entries.size,
      indexedTags: this.byTag.size,
      langModeShards: this.byLangMode.size,
      lastBatchPairs: this.lastBatchPairs,
      lastSearchTimeMs: this.lastSearchTimeMs,
    };
  }
}

module.exports = {
  MatchmakingEngine,
  sanitizeVector,
  cosineSimilarity,
  VECTOR_DIM,
};
