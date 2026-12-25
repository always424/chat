'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createAppServer } = require('../server');

function createTestClient(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const queue = [];
    const waiters = [];

    ws.addEventListener('open', () => {
      resolve({
        ws,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        next(predicate = () => true, timeoutMs = 4000) {
          const idx = queue.findIndex(predicate);
          if (idx >= 0) {
            return Promise.resolve(queue.splice(idx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wi = waiters.findIndex((w) => w.timer === timer);
              if (wi >= 0) waiters.splice(wi, 1);
              rej(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
            }, timeoutMs);
            waiters.push({ predicate, res, timer });
          });
        },
        close() {
          try { ws.close(); } catch {}
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx >= 0) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.res(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.addEventListener('error', reject);
  });
}

describe('VeilChat server integration tests', () => {
  let app;
  let port;

  before(async () => {
    app = createAppServer({
      broker: {
        safety: {
          maxConnectionsPerIp: 200,
          msgCapacity: 12,
          msgRefillPerSec: 2,
          banThreshold: 3,
        },
      },
    });
    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        port = app.server.address().port;
        resolve();
      });
    });
  });

  after(() => {
    app.closeAll();
  });

  it('serves index.html with privacy & security headers', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.ok(res.headers.get('content-security-policy'));
    const html = await res.text();
    assert.match(html, /VeilChat/);
  });

  it('exposes live /api/health and /api/stats endpoints', async () => {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.status, 'ok');
    assert.ok(health.connections);
    assert.ok(health.runtime.nodeVersion);

    const stats = await fetch(`http://127.0.0.1:${port}/api/stats`).then((r) => r.json());
    assert.ok(Array.isArray(stats.circles));
    assert.ok(stats.circles.length >= 4);
  });

  it('matches two peers by shared interest tags and relays opaque E2EE envelopes', async () => {
    const a = await createTestClient(port);
    const b = await createTestClient(port);

    const wa = await a.next((m) => m.type === 'welcome');
    const wb = await b.next((m) => m.type === 'welcome');
    assert.ok(wa.sessionId && wb.sessionId);

    a.send({ type: 'find_match', alias: 'QuietFox', tags: ['music', 'coding'], mode: 'deep' });
    const qa = await a.next((m) => m.type === 'queued');
    assert.equal(qa.mode, 'deep');

    b.send({ type: 'find_match', alias: 'SilverOwl', tags: ['coding', 'books'], mode: 'deep' });
    const [ma, mb] = await Promise.all([
      a.next((m) => m.type === 'matched'),
      b.next((m) => m.type === 'matched'),
    ]);

    assert.equal(ma.chatId, mb.chatId);
    assert.deepEqual(ma.sharedTags, ['coding']);
    assert.equal(ma.peer.alias, 'SilverOwl');
    assert.equal(mb.peer.alias, 'QuietFox');

    // Relay opaque E2EE ciphertext untouched
    a.send({ type: 'chat_e2ee', id: 'm1', encrypted: true, iv: 'abc123', ciphertext: 'OPAQUE_BASE64' });
    const got = await b.next((m) => m.type === 'chat_e2ee');
    assert.equal(got.ciphertext, 'OPAQUE_BASE64');
    assert.equal(got.iv, 'abc123');
    assert.equal(got.id, 'm1');

    // Typing relay
    b.send({ type: 'typing', isTyping: true });
    const typ = await a.next((m) => m.type === 'typing');
    assert.equal(typ.isTyping, true);

    // Leaving notifies partner
    a.send({ type: 'leave_chat' });
    const left = await b.next((m) => m.type === 'peer_left');
    assert.equal(left.reason, 'left');

    a.close();
    b.close();
  });

  it('supports private passcode rooms, polls, reactions, and auto-destroys when empty', async () => {
    const host = await createTestClient(port);
    const guest = await createTestClient(port);
    await host.next((m) => m.type === 'welcome');
    await guest.next((m) => m.type === 'welcome');

    host.send({ type: 'create_room', name: 'Study Room', passcode: 'secret1', alias: 'Host' });
    const created = await host.next((m) => m.type === 'room_joined');
    const roomId = created.room.id;
    assert.match(roomId, /^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
    assert.equal(created.room.hasPasscode, true);

    // Wrong passcode rejected
    guest.send({ type: 'join_room', roomId, passcode: 'wrong', alias: 'Guest' });
    const err = await guest.next((m) => m.type === 'error');
    assert.equal(err.code, 'bad_passcode');

    // Correct passcode joins
    guest.send({ type: 'join_room', roomId, passcode: 'secret1', alias: 'Guest' });
    const joined = await guest.next((m) => m.type === 'room_joined');
    assert.equal(joined.room.id, roomId);
    assert.equal(joined.room.memberCount, 2);

    // Create poll & vote
    host.send({
      type: 'room_message',
      id: 'poll-1',
      kind: 'poll',
      poll: { question: 'Coffee or tea?', options: ['Coffee', 'Tea'] },
    });
    const pollMsg = await guest.next((m) => m.type === 'room_message');
    assert.equal(pollMsg.message.kind, 'poll');

    guest.send({ type: 'room_vote', messageId: 'poll-1', optionIndex: 1 });
    const vote = await host.next((m) => m.type === 'room_vote');
    assert.equal(vote.optionIndex, 1);

    // Reaction broadcast
    guest.send({ type: 'room_react', messageId: 'poll-1', reaction: '👍' });
    const react = await host.next((m) => m.type === 'room_react');
    assert.equal(react.reaction, '👍');

    // Leave both -> private room must vanish
    host.send({ type: 'leave_chat' });
    guest.send({ type: 'leave_chat' });
    await host.next((m) => m.type === 'left_chat');
    await guest.next((m) => m.type === 'left_chat');

    // Attempt rejoin -> room_not_found
    guest.send({ type: 'join_room', roomId, passcode: 'secret1' });
    const gone = await guest.next((m) => m.type === 'error');
    assert.equal(gone.code, 'room_not_found');

    host.close();
    guest.close();
  });

  it('prevents rematch after blocking and enforces rate limiting', async () => {
    const a = await createTestClient(port);
    const b = await createTestClient(port);
    await a.next((m) => m.type === 'welcome');
    await b.next((m) => m.type === 'welcome');

    a.send({ type: 'find_match', alias: 'A', tags: ['blocktest'], mode: 'any' });
    b.send({ type: 'find_match', alias: 'B', tags: ['blocktest'], mode: 'any' });
    await a.next((m) => m.type === 'matched');
    await b.next((m) => m.type === 'matched');

    // Block peer
    a.send({ type: 'block_peer' });
    await a.next((m) => m.type === 'peer_blocked');
    await b.next((m) => m.type === 'peer_left');

    // Try matching again -> should stay queued (not rematch blocked peer)
    a.send({ type: 'find_match', alias: 'A', tags: ['blocktest'], mode: 'any', expandAll: true });
    b.send({ type: 'find_match', alias: 'B', tags: ['blocktest'], mode: 'any', expandAll: true });
    const qa = await a.next((m) => m.type === 'queued');
    const qb = await b.next((m) => m.type === 'queued');
    assert.equal(qa.type, 'queued');
    assert.equal(qb.type, 'queued');

    // Flood protection triggers rate_limited
    for (let i = 0; i < 20; i++) {
      a.send({ type: 'chat_e2ee', id: `spam-${i}`, encrypted: true, iv: 'x', ciphertext: 'y' });
    }
    const limited = await a.next((m) => m.type === 'error' && m.code === 'rate_limited');
    assert.equal(limited.code, 'rate_limited');

    a.close();
    b.close();
  });
});
