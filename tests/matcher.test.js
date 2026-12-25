'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MatchmakingEngine, cosineSimilarity, sanitizeVector } = require('../server/matcher');

describe('High-scale MatchmakingEngine', () => {
  it('prioritizes rare IDF-weighted tags over common tags', () => {
    const engine = new MatchmakingEngine();
    // Seed 30 users with common tag "music"
    for (let i = 0; i < 30; i++) {
      engine.add(`common-${i}`, {
        tags: ['music'],
        mode: 'casual',
        lang: 'en',
        joinedAt: Date.now(),
      });
    }
    // Seed 1 niche user with "music" + rare "rustlang"
    engine.add('niche-peer', {
      tags: ['music', 'rustlang'],
      mode: 'casual',
      lang: 'en',
      joinedAt: Date.now(),
    });

    const seeker = engine.add('seeker', {
      tags: ['music', 'rustlang'],
      mode: 'casual',
      lang: 'en',
      joinedAt: Date.now(),
    });
    engine.remove('seeker');

    const match = engine.findBestMatch(seeker);
    assert.ok(match);
    assert.equal(match.peerId, 'niche-peer');
    assert.deepEqual(match.sharedTags, ['music', 'rustlang']);
  });

  it('matches peers by 8-dim ML style vector cosine similarity', () => {
    const engine = new MatchmakingEngine();
    // Peer A: Tech + Deep
    engine.add('peer-tech', {
      tags: [],
      mode: 'any',
      lang: 'en',
      vector: [0.9, 0.1, 0.8, 0.1, 0.1, 0.1, 0.3, 0.5],
    });
    // Peer B: Humor + Casual
    engine.add('peer-fun', {
      tags: [],
      mode: 'any',
      lang: 'en',
      vector: [0.05, 0.2, 0.05, 0.95, 0.1, 0.8, 0.05, 0.2],
    });

    const seeker = {
      sessionId: 'seeker-tech',
      joinedAt: Date.now(),
      tags: [],
      mode: 'any',
      mood: 'curious',
      lang: 'en',
      expandAll: false,
      vector: sanitizeVector([0.85, 0.1, 0.75, 0.1, 0.1, 0.1, 0.2, 0.4]),
      qualityPrior: 0.7,
    };

    const match = engine.findBestMatch(seeker);
    assert.ok(match);
    assert.equal(match.peerId, 'peer-tech');
    assert.ok(match.mlSimilarity >= 90);
    assert.ok(cosineSimilarity(seeker.vector, engine.get('peer-tech').vector) > 0.95);
  });

  it('runs batch mutual-best-pair matching on 1,000 waiting users quickly', () => {
    const engine = new MatchmakingEngine();
    const modes = ['casual', 'deep', 'advice', 'fun', 'study'];
    const langs = ['en', 'en', 'en', 'es', 'fr'];
    const tags = ['music', 'coding', 'books', 'gaming', 'travel', 'art', 'philosophy', 'coffee'];

    for (let i = 0; i < 1000; i++) {
      const vec = Array.from({ length: 8 }, (_, k) => ((i * 7 + k * 13) % 10) / 10 + 0.05);
      engine.add(`u-${i}`, {
        tags: [tags[i % tags.length], tags[(i + 3) % tags.length]],
        mode: modes[i % modes.length],
        lang: langs[i % langs.length],
        mood: 'calm',
        vector: vec,
        joinedAt: Date.now() - (i % 15) * 1000,
      });
    }

    const t0 = performance.now();
    const pairs = engine.runBatchMatch(null, 500);
    const elapsedMs = performance.now() - t0;

    assert.ok(pairs.length >= 220, `Expected >= 220 batch pairs, got ${pairs.length}`);
    assert.ok(elapsedMs < 1000, `Batch match took too long: ${elapsedMs.toFixed(1)}ms`);

    // Ensure every matched user appears at most once
    const seen = new Set();
    for (const p of pairs) {
      assert.ok(!seen.has(p.a));
      assert.ok(!seen.has(p.b));
      seen.add(p.a);
      seen.add(p.b);
    }
  });
});
