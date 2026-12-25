'use strict';

const crypto = require('crypto');
const {
  generateRoomCode,
  normalizeRoomCode,
  SafetyGuard,
  sanitizeText,
  sanitizeAlias,
  sanitizeTags,
  sanitizeMode,
  sanitizeMood,
  sanitizeLang,
} = require('./safety');
const { TOPIC_CIRCLES, SUGGESTED_TAGS, ICEBREAKERS } = require('./topics');
const { MatchmakingEngine, sanitizeVector } = require('./matcher');

const MAX_PRIVATE_ROOM_MEMBERS = 8;
const MAX_ROOM_HISTORY = 30;
const FALLBACK_EXPAND_MS = 10000;
const BATCH_MATCH_THRESHOLD = 6;
const STATS_BROADCAST_INTERVAL_MS = 2500;
const ALLOWED_ENCRYPTED_TYPES = new Set([
  'key_exchange',
  'chat_e2ee',
  'webrtc_signal',
  'msg_edit',
  'msg_delete',
  'msg_react',
  'msg_read',
  'msg_burn',
  'typing',
  'poll_vote',
  'mood_update',
  'icebreaker',
  'call_signal',
  'game_move',
  'breathe_sync',
]);

/**
 * High-concurrency in-memory broker for matchmaking, zero-knowledge 1-on-1 relay,
 * private invite rooms, and ephemeral safe topic circles.
 *
 * Designed with an explicit publish/room abstraction so a Redis Pub/Sub adapter
 * can be plugged in for multi-instance horizontal scaling behind a load balancer.
 */
class ChatBroker {
  constructor(options = {}) {
    this.safety = new SafetyGuard(options.safety);
    this.matcher = new MatchmakingEngine();
    this.sessions = new Map();       // sessionId -> Session
    this.rooms = new Map();          // roomId -> Room

    // Metrics
    this.startedAt = Date.now();
    this.totalMatches = 0;
    this.totalMessagesRelayed = 0;
    this.messagesLastWindow = 0;
    this.messagesPerSec = 0;
    this.peakConnections = 0;
    this._statsDirty = false;
    this._lastStatsWindowAt = Date.now();
    this._eventLoopLagMs = 0;

    // Seed curated safe topic circles
    for (const circle of TOPIC_CIRCLES) {
      this.rooms.set(circle.id, {
        id: circle.id,
        type: 'circle',
        name: circle.name,
        description: circle.description,
        category: circle.category,
        icon: circle.icon,
        maxMembers: circle.maxMembers,
        members: new Map(), // sessionId -> Session
        history: [],        // Bounded ring buffer (RAM only)
        passHash: null,
        createdAt: Date.now(),
      });
    }

    // Throttled stats broadcast & queue fallback matcher
    this._tickTimer = setInterval(() => this._tick(), 1000);
    this._statsTimer = setInterval(() => {
      this._updateRates();
      if (this._statsDirty) {
        this._statsDirty = false;
        this._broadcastStats();
      }
    }, STATS_BROADCAST_INTERVAL_MS);

    // Event loop lag probe
    this._lastProbe = process.hrtime.bigint();
    this._lagTimer = setInterval(() => {
      const now = process.hrtime.bigint();
      const elapsedMs = Number(now - this._lastProbe) / 1e6;
      this._eventLoopLagMs = Math.max(0, Math.round((elapsedMs - 1000) * 10) / 10);
      this._lastProbe = now;
    }, 1000);
    if (this._tickTimer.unref) this._tickTimer.unref();
    if (this._statsTimer.unref) this._statsTimer.unref();
    if (this._lagTimer.unref) this._lagTimer.unref();
  }

  destroy() {
    clearInterval(this._tickTimer);
    clearInterval(this._statsTimer);
    clearInterval(this._lagTimer);
    for (const session of this.sessions.values()) {
      session.ws.close(1001, 'server shutting down');
    }
    this.sessions.clear();
    this.matcher.clear();
  }

  addConnection(ws) {
    const ipHash = this.safety.hashIp(ws.remoteIp);
    const guard = this.safety.canConnect(ipHash, this.sessions.size);
    if (!guard.ok) {
      ws.sendJSON({ type: 'error', code: guard.reason, message: this._errorMessage(guard.reason) });
      ws.close(1008, guard.reason);
      return null;
    }

    const session = {
      id: ws.id,
      ws,
      ipHash,
      alias: 'Anonymous',
      avatarSeed: crypto.randomBytes(4).toString('hex'),
      mood: 'calm',
      state: 'idle', // idle | queue | paired | room
      partnerId: null,
      roomId: null,
      blockedHashes: new Set(),
      blockedSessions: new Set(),
      lastPartnerId: null,
      lastPartnerHash: null,
      lastSkipAt: 0,
      matchStartedAt: 0,
      qualityPrior: 0.7,
      connectedAt: Date.now(),
      msgBucket: this.safety.createRateBucket(18, 5),
      signalBucket: this.safety.createRateBucket(100, 30),
      ctrlBucket: this.safety.createRateBucket(12, 2),
      profile: {
        tags: [],
        mode: 'any',
        lang: 'any',
        vector: null,
      },
    };

    this.sessions.set(session.id, session);
    this.safety.registerConnection(ipHash);
    if (this.sessions.size > this.peakConnections) {
      this.peakConnections = this.sessions.size;
    }
    this._statsDirty = true;

    ws.on('message', (raw) => this._handleMessage(session, raw));
    ws.on('close', () => this._handleDisconnect(session));

    ws.sendJSON({
      type: 'welcome',
      sessionId: session.id,
      stats: this.getPublicStats(),
      circles: this.getCircleSummaries(),
      suggestedTags: SUGGESTED_TAGS,
      icebreakers: ICEBREAKERS,
    });

    return session;
  }

  getPublicStats() {
    const circleCounts = {};
    for (const circle of TOPIC_CIRCLES) {
      const room = this.rooms.get(circle.id);
      circleCounts[circle.id] = room ? room.members.size : 0;
    }
    return {
      online: this.sessions.size,
      waiting: this.matcher.size,
      paired: this._countState('paired'),
      inRooms: this._countState('room'),
      circleCounts,
      totalMatches: this.totalMatches,
    };
  }

  getHealthMetrics() {
    const mem = process.memoryUsage();
    return {
      status: 'ok',
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      connections: {
        online: this.sessions.size,
        peak: this.peakConnections,
        waiting: this.matcher.size,
        activePairs: Math.floor(this._countState('paired') / 2),
        activeRooms: this.rooms.size,
      },
      matcher: this.matcher.getDiagnostics(),
      throughput: {
        totalMatches: this.totalMatches,
        totalMessagesRelayed: this.totalMessagesRelayed,
        messagesPerSec: this.messagesPerSec,
      },
      runtime: {
        nodeVersion: process.version,
        eventLoopLagMs: this._eventLoopLagMs,
        rssMb: Math.round((mem.rss / 1048576) * 10) / 10,
        heapUsedMb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      },
    };
  }

  getCircleSummaries() {
    return TOPIC_CIRCLES.map((c) => {
      const room = this.rooms.get(c.id);
      return {
        ...c,
        memberCount: room ? room.members.size : 0,
      };
    });
  }

  _countState(state) {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.state === state) n++;
    }
    return n;
  }

  _updateRates() {
    const now = Date.now();
    const elapsedSec = Math.max(0.5, (now - this._lastStatsWindowAt) / 1000);
    this.messagesPerSec = Math.round((this.messagesLastWindow / elapsedSec) * 10) / 10;
    this.messagesLastWindow = 0;
    this._lastStatsWindowAt = now;
    this.safety.cleanup();
  }

  _broadcastStats() {
    if (this.sessions.size === 0) return;
    const payload = JSON.stringify({
      type: 'stats',
      stats: this.getPublicStats(),
    });
    for (const s of this.sessions.values()) {
      // Only send periodic stats to idle/queued/room users or throttled to everyone
      if (!s.ws.closed) {
        s.ws.sendText(payload);
      }
    }
  }

  _errorMessage(code) {
    switch (code) {
      case 'server_full':
        return 'Server is currently at capacity. Please retry in a moment.';
      case 'temporarily_restricted':
        return 'Your session is temporarily restricted due to safety reports.';
      case 'too_many_connections':
        return 'Too many active tabs from your network. Close an unused tab and retry.';
      case 'rate_limited':
        return 'You are sending messages too quickly. Please slow down slightly.';
      default:
        return 'Unable to process request.';
    }
  }

  _handleMessage(session, raw) {
    if (session.ws.closed) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      session.ws.sendJSON({ type: 'error', code: 'bad_json', message: 'Invalid message format.' });
      return;
    }

    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    const type = msg.type;

    // Fast path: 1-on-1 zero-knowledge encrypted relay & WebRTC signaling
    if (ALLOWED_ENCRYPTED_TYPES.has(type)) {
      const isSignal = type === 'webrtc_signal' || type === 'call_signal';
      const bucket = isSignal ? session.signalBucket : session.msgBucket;
      if (type !== 'typing' && type !== 'msg_read' && !this.safety.consumeToken(bucket)) {
        if (!isSignal) {
          session.ws.sendJSON({ type: 'error', code: 'rate_limited', message: this._errorMessage('rate_limited') });
          if (session.msgBucket.violations > 25) {
            session.ws.close(1008, 'flooding');
          }
        }
        return;
      }
      this._relayToPartner(session, msg);
      return;
    }

    // Control plane rate limit
    if (!this.safety.consumeToken(session.ctrlBucket)) {
      session.ws.sendJSON({ type: 'error', code: 'rate_limited', message: 'Please wait a moment before trying again.' });
      return;
    }

    switch (type) {
      case 'ping':
        session.ws.sendJSON({ type: 'pong', ts: Date.now() });
        break;
      case 'set_profile':
        this._handleSetProfile(session, msg);
        break;
      case 'find_match':
        this._handleFindMatch(session, msg);
        break;
      case 'expand_match':
        this._handleExpandMatch(session);
        break;
      case 'cancel_match':
        this._removeFromQueue(session);
        session.state = 'idle';
        session.ws.sendJSON({ type: 'match_cancelled' });
        this._statsDirty = true;
        break;
      case 'leave_chat':
        this._leaveCurrentContext(session, 'left');
        session.ws.sendJSON({ type: 'left_chat' });
        break;
      case 'next_peer':
        this._handleNextPeer(session, msg);
        break;
      case 'block_peer':
        this._handleBlockPeer(session);
        break;
      case 'report_peer':
        this._handleReportPeer(session, msg);
        break;
      case 'chat_feedback':
        this._handleChatFeedback(session, msg);
        break;
      case 'create_room':
        this._handleCreateRoom(session, msg);
        break;
      case 'join_room':
        this._handleJoinRoom(session, msg);
        break;
      case 'room_message':
        this._handleRoomMessage(session, msg);
        break;
      case 'room_typing':
        this._handleRoomTyping(session, msg);
        break;
      case 'room_react':
        this._handleRoomReact(session, msg);
        break;
      case 'room_vote':
        this._handleRoomVote(session, msg);
        break;
      case 'panic_wipe':
        this._leaveCurrentContext(session, 'left');
        session.blockedSessions.clear();
        session.lastPartnerId = null;
        session.ws.sendJSON({ type: 'panic_ack' });
        break;
      default:
        break;
    }
  }

  _handleSetProfile(session, msg) {
    if (msg.alias !== undefined) session.alias = sanitizeAlias(msg.alias);
    if (typeof msg.avatarSeed === 'string') {
      session.avatarSeed = msg.avatarSeed.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || session.avatarSeed;
    }
    if (msg.mood !== undefined) session.mood = sanitizeMood(msg.mood);
    if (msg.tags !== undefined) session.profile.tags = sanitizeTags(msg.tags);
    if (msg.mode !== undefined) session.profile.mode = sanitizeMode(msg.mode);
    if (msg.lang !== undefined) session.profile.lang = sanitizeLang(msg.lang);
    if (msg.vector !== undefined) {
      session.profile.vector = sanitizeVector(msg.vector);
    }

    // Notify current room/partner if mood or alias changed
    if (session.state === 'room' && session.roomId) {
      this._broadcastRoomMembers(session.roomId);
    } else if (session.state === 'paired' && session.partnerId) {
      const partner = this.sessions.get(session.partnerId);
      if (partner) {
        partner.ws.sendJSON({
          type: 'peer_profile',
          alias: session.alias,
          avatarSeed: session.avatarSeed,
          mood: session.mood,
        });
      }
    }
  }

  _handleFindMatch(session, msg) {
    this._handleSetProfile(session, msg);
    this._leaveCurrentContext(session, 'left');

    const entry = {
      sessionId: session.id,
      joinedAt: Date.now(),
      tags: session.profile.tags,
      mode: session.profile.mode,
      mood: session.mood,
      lang: session.profile.lang,
      expandAll: Boolean(msg.expandAll),
      vector: session.profile.vector,
      qualityPrior: session.qualityPrior,
    };

    const match = this._findBestCandidate(session, entry);
    if (match) {
      this._pairSessions(session, match.peer, match);
      return;
    }

    this._addToQueue(session, entry);
    session.ws.sendJSON({
      type: 'queued',
      waiting: this.matcher.size,
      tags: entry.tags,
      mode: entry.mode,
      expandAfterMs: FALLBACK_EXPAND_MS,
      usingMlVector: Boolean(entry.vector),
    });
    this._statsDirty = true;
  }

  _handleExpandMatch(session) {
    const entry = this.matcher.get(session.id);
    if (!entry) return;
    entry.expandAll = true;
    const match = this._findBestCandidate(session, entry);
    if (match) {
      this._pairSessions(session, match.peer, match);
    }
  }

  _handleNextPeer(session, msg) {
    const now = Date.now();
    // Subtle anti-skip-spam guard (400ms cooldown)
    if (now - session.lastSkipAt < 400) return;
    // Rapid skip signal (< 10s chat) gently lowers ephemeral quality prior
    if (session.state === 'paired' && session.matchStartedAt && now - session.matchStartedAt < 10000) {
      session.qualityPrior = Math.max(0.25, session.qualityPrior * 0.96);
    }
    session.lastSkipAt = now;
    this._handleFindMatch(session, msg || {});
  }

  _handleChatFeedback(session, msg) {
    const liked = Boolean(msg.liked);
    const targetId = session.lastPartnerId;
    const partner = targetId ? this.sessions.get(targetId) : null;
    if (partner) {
      const target = liked ? 1.0 : 0.35;
      partner.qualityPrior = Math.max(0.2, Math.min(1.0, partner.qualityPrior * 0.85 + target * 0.15));
    }
    session.ws.sendJSON({ type: 'feedback_ack', liked });
  }

  _addToQueue(session, entry) {
    session.state = 'queue';
    this.matcher.add(session.id, entry);
  }

  _removeFromQueue(session) {
    this.matcher.remove(session.id);
  }

  _isBlocked(a, b) {
    return (
      a.blockedSessions.has(b.id) ||
      b.blockedSessions.has(a.id) ||
      a.blockedHashes.has(b.ipHash) ||
      b.blockedHashes.has(a.ipHash)
    );
  }

  _canPairIds(idA, idB) {
    const a = this.sessions.get(idA);
    const b = this.sessions.get(idB);
    if (!a || !b || a.ws.closed || b.ws.closed) return false;
    if (a.state !== 'queue' && a.id !== idA) return false;
    if (b.state !== 'queue') return false;
    if (this._isBlocked(a, b)) return false;
    if (a.lastPartnerId === b.id && this.matcher.size > 1) return false;
    return true;
  }

  _findBestCandidate(session, entry) {
    if (this.matcher.size === 0) return null;
    const result = this.matcher.findBestMatch(entry, (idA, idB) => {
      const peer = this.sessions.get(idB);
      if (!peer || peer.ws.closed || peer.state !== 'queue') return false;
      if (this._isBlocked(session, peer)) return false;
      if (session.lastPartnerId === peer.id && this.matcher.size > 1) return false;
      return true;
    });
    if (!result) return null;
    const peer = this.sessions.get(result.peerId);
    if (!peer) return null;
    return {
      peer,
      sharedTags: result.sharedTags,
      mlSimilarity: result.mlSimilarity,
      matchPct: result.matchPct,
      reasons: result.reasons,
    };
  }

  _pairSessions(a, b, meta = {}) {
    this._removeFromQueue(a);
    this._removeFromQueue(b);

    const now = Date.now();
    const chatId = crypto.randomBytes(10).toString('base64url');
    a.state = 'paired';
    b.state = 'paired';
    a.partnerId = b.id;
    b.partnerId = a.id;
    a.lastPartnerId = b.id;
    b.lastPartnerId = a.id;
    a.lastPartnerHash = b.ipHash;
    b.lastPartnerHash = a.ipHash;
    a.matchStartedAt = now;
    b.matchStartedAt = now;
    a.roomId = null;
    b.roomId = null;

    this.totalMatches += 1;
    this._statsDirty = true;

    const matchMeta = {
      sharedTags: meta.sharedTags || [],
      mlSimilarity: meta.mlSimilarity ?? null,
      matchPct: meta.matchPct ?? null,
      reasons: meta.reasons || [],
    };

    // Assign deterministic initiator role for ECDH & WebRTC offer
    a.ws.sendJSON({
      type: 'matched',
      chatId,
      role: 'initiator',
      ...matchMeta,
      peer: {
        alias: b.alias,
        avatarSeed: b.avatarSeed,
        mood: b.mood,
        mode: b.profile.mode,
      },
    });

    b.ws.sendJSON({
      type: 'matched',
      chatId,
      role: 'responder',
      ...matchMeta,
      peer: {
        alias: a.alias,
        avatarSeed: a.avatarSeed,
        mood: a.mood,
        mode: a.profile.mode,
      },
    });
  }

  _relayToPartner(session, msg) {
    if (session.state !== 'paired' || !session.partnerId) return;
    const partner = this.sessions.get(session.partnerId);
    if (!partner || partner.ws.closed || partner.partnerId !== session.id) return;

    // Forward strictly opaque envelope with validated type + bounded metadata
    const relay = {
      type: msg.type,
      ts: Date.now(),
    };
    if (typeof msg.id === 'string') relay.id = msg.id.slice(0, 48);
    if (typeof msg.iv === 'string') relay.iv = msg.iv.slice(0, 64);
    if (typeof msg.ciphertext === 'string') relay.ciphertext = msg.ciphertext.slice(0, 220000);
    if (typeof msg.publicKey === 'object' && msg.publicKey !== null) relay.publicKey = msg.publicKey;
    if (typeof msg.signal === 'object' && msg.signal !== null) relay.signal = msg.signal;
    if (typeof msg.isTyping === 'boolean') relay.isTyping = msg.isTyping;
    if (typeof msg.reaction === 'string') relay.reaction = msg.reaction.slice(0, 12);
    if (typeof msg.mood === 'string') relay.mood = sanitizeMood(msg.mood);
    if (typeof msg.optionIndex === 'number' && Number.isInteger(msg.optionIndex)) {
      relay.optionIndex = msg.optionIndex;
    }
    if (typeof msg.encrypted === 'boolean') relay.encrypted = msg.encrypted;
    if (typeof msg.plainPayload === 'object' && msg.plainPayload !== null) {
      // Used ONLY when browser environment cannot run Web Crypto (e.g. non-localhost HTTP LAN)
      relay.plainPayload = msg.plainPayload;
    }

    if (msg.type === 'chat_e2ee') {
      this.totalMessagesRelayed += 1;
      this.messagesLastWindow += 1;
    }

    partner.ws.sendJSON(relay);
  }

  _handleBlockPeer(session) {
    const targetId = session.partnerId || session.lastPartnerId;
    const targetHash = targetId
      ? (this.sessions.get(targetId)?.ipHash || session.lastPartnerHash)
      : session.lastPartnerHash;

    if (targetId) session.blockedSessions.add(targetId);
    if (targetHash && targetHash !== session.ipHash) {
      session.blockedHashes.add(targetHash);
    }

    if (session.state === 'paired') {
      this._leaveCurrentContext(session, 'blocked');
    }
    session.ws.sendJSON({ type: 'peer_blocked' });
  }

  _handleReportPeer(session, msg) {
    const targetId = session.partnerId || session.lastPartnerId;
    const targetSession = targetId ? this.sessions.get(targetId) : null;
    const targetHash = targetSession ? targetSession.ipHash : session.lastPartnerHash;

    if (!targetHash) {
      session.ws.sendJSON({ type: 'report_ack', restricted: false });
      return;
    }

    if (targetId) session.blockedSessions.add(targetId);
    if (targetHash !== session.ipHash) session.blockedHashes.add(targetHash);

    const contextSample = Array.isArray(msg.contextSample)
      ? msg.contextSample.slice(-5).map((s) => sanitizeText(s, 300))
      : [];

    const result = this.safety.recordReport({
      reporterHash: session.ipHash,
      targetHash,
      reason: sanitizeText(msg.reason, 40),
      contextSample,
    });

    if (session.state === 'paired') {
      this._leaveCurrentContext(session, 'ended');
    }

    if (result.restricted && targetSession && !targetSession.ws.closed) {
      this._leaveCurrentContext(targetSession, 'ended');
      targetSession.ws.sendJSON({
        type: 'error',
        code: 'temporarily_restricted',
        message: 'Your session has been temporarily restricted following safety reports.',
      });
      targetSession.ws.close(1008, 'safety_restriction');
    }

    session.ws.sendJSON({ type: 'report_ack', restricted: result.restricted });
  }

  _handleCreateRoom(session, msg) {
    this._handleSetProfile(session, msg);
    this._leaveCurrentContext(session, 'left');

    let code = generateRoomCode();
    let tries = 0;
    while (this.rooms.has(code) && tries < 10) {
      code = generateRoomCode();
      tries++;
    }

    const name = sanitizeText(msg.name, 36) || `Room ${code}`;
    const pass = typeof msg.passcode === 'string' && msg.passcode.trim().length > 0
      ? crypto.createHash('sha256').update(`${code}:${msg.passcode.trim()}`).digest('hex')
      : null;

    const room = {
      id: code,
      type: 'private',
      name,
      description: 'Private ephemeral room — wiped automatically when empty.',
      category: 'Private',
      icon: 'lock',
      maxMembers: MAX_PRIVATE_ROOM_MEMBERS,
      members: new Map(),
      history: [],
      passHash: pass,
      createdAt: Date.now(),
    };

    this.rooms.set(code, room);
    this._joinRoomInstance(session, room);
  }

  _handleJoinRoom(session, msg) {
    this._handleSetProfile(session, msg);
    const rawId = typeof msg.roomId === 'string' ? msg.roomId.trim() : '';
    let room = this.rooms.get(rawId);

    if (!room) {
      const normalized = normalizeRoomCode(rawId);
      if (normalized) room = this.rooms.get(normalized);
    }

    if (!room) {
      session.ws.sendJSON({ type: 'error', code: 'room_not_found', message: 'Room not found or has already expired.' });
      return;
    }

    if (room.members.size >= room.maxMembers && !room.members.has(session.id)) {
      session.ws.sendJSON({ type: 'error', code: 'room_full', message: 'This room is currently full.' });
      return;
    }

    if (room.passHash) {
      const candidate = typeof msg.passcode === 'string'
        ? crypto.createHash('sha256').update(`${room.id}:${msg.passcode.trim()}`).digest('hex')
        : '';
      if (candidate !== room.passHash) {
        session.ws.sendJSON({ type: 'error', code: 'bad_passcode', message: 'Incorrect room passcode.' });
        return;
      }
    }

    this._leaveCurrentContext(session, 'left');
    this._joinRoomInstance(session, room);
  }

  _joinRoomInstance(session, room) {
    session.state = 'room';
    session.roomId = room.id;
    room.members.set(session.id, session);
    this._statsDirty = true;

    session.ws.sendJSON({
      type: 'room_joined',
      room: {
        id: room.id,
        type: room.type,
        name: room.name,
        description: room.description,
        category: room.category,
        hasPasscode: Boolean(room.passHash),
        maxMembers: room.maxMembers,
        memberCount: room.members.size,
      },
      members: this._roomMembersList(room),
      history: room.history,
    });

    this._broadcastToRoom(room, {
      type: 'room_event',
      roomId: room.id,
      kind: 'join',
      alias: session.alias,
      memberCount: room.members.size,
      ts: Date.now(),
    }, session.id);

    this._broadcastRoomMembers(room.id);
  }

  _handleRoomMessage(session, msg) {
    if (session.state !== 'room' || !session.roomId) return;
    const room = this.rooms.get(session.roomId);
    if (!room) return;

    if (!this.safety.consumeToken(session.msgBucket)) {
      session.ws.sendJSON({ type: 'error', code: 'rate_limited', message: this._errorMessage('rate_limited') });
      return;
    }

    const kind = ['text', 'spoiler', 'icebreaker', 'poll', 'sketch'].includes(msg.kind)
      ? msg.kind
      : 'text';

    const message = {
      id: typeof msg.id === 'string' ? msg.id.slice(0, 48) : crypto.randomBytes(8).toString('hex'),
      roomId: room.id,
      kind,
      senderId: session.id,
      senderAlias: session.alias,
      senderAvatar: session.avatarSeed,
      senderMood: session.mood,
      text: sanitizeText(msg.text, 2000),
      replyTo: msg.replyTo && typeof msg.replyTo === 'object'
        ? {
            id: sanitizeText(msg.replyTo.id, 48),
            alias: sanitizeAlias(msg.replyTo.alias),
            snippet: sanitizeText(msg.replyTo.snippet, 90),
          }
        : null,
      spoiler: Boolean(msg.spoiler),
      burnAfterSec: Number.isFinite(msg.burnAfterSec) && msg.burnAfterSec > 0
        ? Math.min(300, Math.floor(msg.burnAfterSec))
        : 0,
      poll: kind === 'poll' && msg.poll && Array.isArray(msg.poll.options)
        ? {
            question: sanitizeText(msg.poll.question, 160),
            options: msg.poll.options.slice(0, 4).map((o) => sanitizeText(o, 80)).filter(Boolean),
            votes: {},
          }
        : null,
      sketchData: kind === 'sketch' && typeof msg.sketchData === 'string' && msg.sketchData.startsWith('data:image/')
        ? msg.sketchData.slice(0, 205000)
        : null,
      reactions: {},
      ts: Date.now(),
    };

    if (kind === 'text' && !message.text) return;
    if (kind === 'poll' && (!message.poll || message.poll.options.length < 2)) return;
    if (kind === 'sketch' && !message.sketchData) return;

    // Only keep non-burning messages in short in-memory history
    if (!message.burnAfterSec) {
      room.history.push(message);
      if (room.history.length > MAX_ROOM_HISTORY) {
        room.history.shift();
      }
    }

    this.totalMessagesRelayed += 1;
    this.messagesLastWindow += 1;

    this._broadcastToRoom(room, {
      type: 'room_message',
      message,
    });
  }

  _handleRoomTyping(session, msg) {
    if (session.state !== 'room' || !session.roomId) return;
    const room = this.rooms.get(session.roomId);
    if (!room) return;
    this._broadcastToRoom(room, {
      type: 'room_typing',
      senderId: session.id,
      alias: session.alias,
      isTyping: Boolean(msg.isTyping),
    }, session.id);
  }

  _handleRoomReact(session, msg) {
    if (session.state !== 'room' || !session.roomId) return;
    const room = this.rooms.get(session.roomId);
    if (!room) return;
    const messageId = sanitizeText(msg.messageId, 48);
    const emoji = sanitizeText(msg.reaction, 12);
    if (!messageId || !emoji) return;

    const target = room.history.find((m) => m.id === messageId);
    if (target) {
      if (!target.reactions[emoji]) target.reactions[emoji] = [];
      const idx = target.reactions[emoji].indexOf(session.id);
      if (idx >= 0) target.reactions[emoji].splice(idx, 1);
      else target.reactions[emoji].push(session.id);
      if (target.reactions[emoji].length === 0) delete target.reactions[emoji];
    }

    this._broadcastToRoom(room, {
      type: 'room_react',
      messageId,
      reaction: emoji,
      senderId: session.id,
    });
  }

  _handleRoomVote(session, msg) {
    if (session.state !== 'room' || !session.roomId) return;
    const room = this.rooms.get(session.roomId);
    if (!room) return;
    const messageId = sanitizeText(msg.messageId, 48);
    const optIdx = Number(msg.optionIndex);
    if (!messageId || !Number.isInteger(optIdx) || optIdx < 0 || optIdx > 3) return;

    const target = room.history.find((m) => m.id === messageId && m.kind === 'poll' && m.poll);
    if (target && optIdx < target.poll.options.length) {
      target.poll.votes[session.id] = optIdx;
    }

    this._broadcastToRoom(room, {
      type: 'room_vote',
      messageId,
      optionIndex: optIdx,
      senderId: session.id,
    });
  }

  _roomMembersList(room) {
    const out = [];
    for (const m of room.members.values()) {
      out.push({
        id: m.id,
        alias: m.alias,
        avatarSeed: m.avatarSeed,
        mood: m.mood,
      });
    }
    return out;
  }

  _broadcastRoomMembers(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this._broadcastToRoom(room, {
      type: 'room_members',
      roomId,
      members: this._roomMembersList(room),
      memberCount: room.members.size,
    });
  }

  _broadcastToRoom(room, payload, excludeId = null) {
    const text = JSON.stringify(payload);
    for (const member of room.members.values()) {
      if (excludeId && member.id === excludeId) continue;
      if (!member.ws.closed) member.ws.sendText(text);
    }
  }

  _leaveCurrentContext(session, reason = 'left') {
    if (session.state === 'queue') {
      this._removeFromQueue(session);
      this._statsDirty = true;
    }

    if (session.state === 'paired' && session.partnerId) {
      const partner = this.sessions.get(session.partnerId);
      session.partnerId = null;
      if (partner && partner.partnerId === session.id) {
        partner.partnerId = null;
        partner.state = 'idle';
        partner.ws.sendJSON({
          type: 'peer_left',
          reason: reason === 'blocked' ? 'left' : reason,
        });
      }
      this._statsDirty = true;
    }

    if (session.state === 'room' && session.roomId) {
      const room = this.rooms.get(session.roomId);
      session.roomId = null;
      if (room) {
        room.members.delete(session.id);
        if (room.type === 'private' && room.members.size === 0) {
          // Immediately destroy empty private rooms (zero leftover state)
          this.rooms.delete(room.id);
        } else {
          this._broadcastToRoom(room, {
            type: 'room_event',
            roomId: room.id,
            kind: 'leave',
            alias: session.alias,
            memberCount: room.members.size,
            ts: Date.now(),
          });
          this._broadcastRoomMembers(room.id);
        }
      }
      this._statsDirty = true;
    }

    session.state = 'idle';
  }

  _handleDisconnect(session) {
    this._leaveCurrentContext(session, 'disconnected');
    this.sessions.delete(session.id);
    this.safety.unregisterConnection(session.ipHash);
    this._statsDirty = true;
  }

  _tick() {
    if (this.matcher.size < 2) return;

    // High-volume mutual-best-pair batch sweep when queue spikes
    if (this.matcher.size >= BATCH_MATCH_THRESHOLD) {
      const pairs = this.matcher.runBatchMatch((idA, idB) => this._canPairIds(idA, idB));
      for (const p of pairs) {
        const a = this.sessions.get(p.a);
        const b = this.sessions.get(p.b);
        if (!a || !b || a.state !== 'queue' || b.state !== 'queue') continue;
        this._pairSessions(a, b, p);
      }
      return;
    }

    // Small queue fallback check for long-waiting users
    const now = Date.now();
    for (const id of [...this.matcher.keys()]) {
      const entry = this.matcher.get(id);
      if (!entry) continue;
      if (entry.expandAll || now - entry.joinedAt >= 5000) {
        const session = this.sessions.get(id);
        if (!session || session.ws.closed || session.state !== 'queue') continue;
        const match = this._findBestCandidate(session, entry);
        if (match) {
          this._pairSessions(session, match.peer, match);
        }
      }
    }
  }
}

module.exports = { ChatBroker };
