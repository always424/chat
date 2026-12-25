import { generateIdentity, renderAvatarSvg, CIRCLE_ICONS } from './avatars.js';
import { E2EESession } from './crypto.js';
import { detectPII, shouldBlurSafeMode, escapeHtml, formatMessageHtml } from './safety.js';
import { ChatSocket } from './socket.js';
import { PeerDirectChannel } from './webrtc.js';
import { SketchpadController, sanitizeAndCompressImage, VoiceRecorder, SoundEngine } from './features.js';
import { LocalChatML } from './ml.js';
import { CallManager } from './call.js';

const $ = (id) => document.getElementById(id);

const SETTINGS_KEY = 'veilchat_prefs_v1';
const DEFAULT_PREFS = {
  theme: 'dark',
  safeMode: true,
  piiGuard: true,
  blurPhotos: true,
  readReceipts: true,
  webrtc: true,
  sound: true,
  autoExpand: true,
  ambient: 'off',
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return { ...DEFAULT_PREFS, ...(raw ? JSON.parse(raw) : {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors (private mode)
  }
}

function makeId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatElapsed(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ============================================================================
// Application State
// ============================================================================

const prefs = loadPrefs();
const identity = generateIdentity();

const state = {
  sessionId: null,
  alias: identity.alias,
  avatarSeed: identity.seed,
  mood: 'calm',
  mode: 'any',
  lang: 'any',
  tags: [],
  suggestedTags: [],
  circles: [],
  icebreakers: {},
  stats: { online: 0, waiting: 0, paired: 0, inRooms: 0, totalMatches: 0, circleCounts: {} },

  view: 'welcome', // welcome | queue | chat
  chatKind: null,  // null | peer | room
  chatActive: false,
  chatId: null,
  role: null,
  peer: null,
  room: null,
  roomMembers: [],
  messages: [],    // Local ephemeral array only
  messagesById: new Map(),

  queueStartedAt: 0,
  queueTimer: null,
  replyTo: null,
  editingId: null,
  burnSec: 0,
  spoilerArmed: false,
  piiBypassOnce: false,
  unreadCount: 0,
  activeReactionMsgId: null,
  typingTimer: null,
  peerTypingTimer: null,
  isTypingSent: false,
  roomTypers: new Map(),
  lastEscAt: 0,
  iceCat: 'deep',
  iceText: '',
  p2pConnected: false,
  voiceTimer: null,
  voiceSec: 0,
  burnTickTimer: null,
  isPanic: false,
  mlIngestedForChat: false,
  callTimer: null,
  callSec: 0,
};

const e2ee = new E2EESession();
const ml = new LocalChatML();
const sound = new SoundEngine();
const voice = new VoiceRecorder();
let sketchpad = null;

const callMgr = new CallManager({
  sendSignal: (signal) => {
    socket.send({ type: 'call_signal', signal });
  },
  onStateChange: (callState, info) => {
    handleCallStateChange(callState, info);
  },
  onLocalStream: (stream, mediaType) => {
    if (mediaType === 'video') {
      const lv = $('localVideo');
      lv.srcObject = stream;
      lv.play().catch(() => {});
    }
  },
  onRemoteStream: (stream, mediaType) => {
    if (mediaType === 'video') {
      const rv = $('remoteVideo');
      rv.srcObject = stream;
      rv.play().catch(() => {});
      $('remoteAudio').srcObject = null;
    } else {
      const ra = $('remoteAudio');
      ra.srcObject = stream;
      ra.play().catch(() => {});
      $('remoteVideo').srcObject = null;
    }
  },
  onError: (message) => {
    toast(message, true);
  },
});

const socket = new ChatSocket(handleServerMessage, handleSocketStatus);
const p2p = new PeerDirectChannel({
  sendSignal: (signal) => {
    socket.send({ type: 'webrtc_signal', signal });
  },
  onOpen: () => {
    state.p2pConnected = true;
    updateSecurityBadge();
    toast('Upgraded to direct P2P channel');
  },
  onClose: () => {
    state.p2pConnected = false;
    updateSecurityBadge();
  },
  onData: async (envelope) => {
    // Messages sent over direct WebRTC DataChannel are ALSO E2EE encrypted!
    try {
      await handleIncomingEncryptedEvent(envelope);
    } catch {
      // Ignore decrypt errors
    }
  },
});

// ============================================================================
// Initialization
// ============================================================================

function init() {
  applyTheme(prefs.theme);
  hydrateSettingsUI();

  // Render identity
  $('aliasInput').value = state.alias;
  $('myAvatar').innerHTML = renderAvatarSvg(state.avatarSeed);
  applyMoodAura($('myAvatar'), state.mood);
  $('moodSelect').value = state.mood;

  // Bind UI events
  bindEvents();

  // Register lightweight service worker (gracefully ignored if unsupported)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // Burn countdown ticker (updates countdown labels & wipes expired messages)
  state.burnTickTimer = setInterval(tickBurnTimers, 1000);

  // Check URL hash for direct private room invite (#room=V7K-2M9)
  const hashMatch = location.hash.match(/^#room=([A-Z0-9-]{6,7})$/i);
  if (hashMatch) {
    state.pendingRoomJoin = hashMatch[1].toUpperCase();
  }

  socket.connect();
}

async function loadCallIceConfig() {
  try {
    const res = await fetch('/api/call-config', { cache: 'no-store' });
    if (!res.ok) return;
    const config = await res.json();
    callMgr.configureIceServers(config?.iceServers);
  } catch {
    // The built-in STUN servers remain available when the config endpoint is unreachable.
  }
}

function applyTheme(theme) {
  prefs.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', prefs.theme);
  const meta = $('metaThemeColor');
  if (meta) meta.setAttribute('content', prefs.theme === 'dark' ? '#0b0914' : '#c84b31');
  savePrefs(prefs);
}

function hydrateSettingsUI() {
  $('optSafeMode').checked = prefs.safeMode;
  $('optPiiGuard').checked = prefs.piiGuard;
  $('optBlurPhotos').checked = prefs.blurPhotos;
  $('optReadReceipts').checked = prefs.readReceipts;
  $('optWebRTC').checked = prefs.webrtc;
  $('optSound').checked = prefs.sound;
  $('optAutoExpand').checked = prefs.autoExpand;
  $('optAmbient').value = prefs.ambient;
  updateAmbientLabel();
}

function updateAmbientLabel() {
  const labels = { off: 'Ambient: Off', rain: 'Ambient: Rain', brown: 'Ambient: Calm' };
  $('ambientLabel').textContent = labels[prefs.ambient] || 'Ambient: Off';
}

function handleSocketStatus(status) {
  const dot = $('connDot');
  dot.classList.remove('connected', 'offline');
  if (status === 'connected') {
    dot.classList.add('connected');
    syncProfile();
  } else if (status === 'offline') {
    dot.classList.add('offline');
  }
}

function syncProfile() {
  socket.send({
    type: 'set_profile',
    alias: state.alias,
    avatarSeed: state.avatarSeed,
    mood: state.mood,
    tags: state.tags,
    mode: state.mode,
    lang: state.lang,
    vector: ml.getMatchVector(),
  });
}

// ============================================================================
// Server Message Router
// ============================================================================

async function handleServerMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      state.sessionId = msg.sessionId;
      state.suggestedTags = msg.suggestedTags || [];
      state.circles = msg.circles || [];
      state.icebreakers = msg.icebreakers || {};
      updateStats(msg.stats);
      renderTagSuggestions();
      renderCircles();
      if (state.pendingRoomJoin) {
        const code = state.pendingRoomJoin;
        state.pendingRoomJoin = null;
        $('joinRoomCode').value = code;
        switchTab('rooms');
        socket.send({
          type: 'join_room',
          roomId: code,
          alias: state.alias,
          avatarSeed: state.avatarSeed,
          mood: state.mood,
        });
      }
      break;

    case 'stats':
      updateStats(msg.stats);
      break;

    case 'queued':
      onQueued(msg);
      break;

    case 'match_cancelled':
      stopQueueTimer();
      setStageView('welcome');
      break;

    case 'matched':
      await onMatched(msg);
      break;

    case 'key_exchange':
      if (msg.publicKey) {
        const ok = await e2ee.deriveShared(msg.publicKey);
        updateSecurityBadge();
        if (ok && prefs.webrtc && state.role === 'initiator') {
          p2p.start(true);
        }
      }
      break;

    case 'webrtc_signal':
      if (prefs.webrtc) {
        await p2p.handleSignal(msg.signal);
      }
      break;

    case 'call_signal':
      if (state.chatKind === 'peer' && state.chatActive) {
        await callMgr.handleSignal(msg.signal);
      }
      break;

    case 'chat_e2ee':
    case 'msg_edit':
    case 'msg_delete':
    case 'msg_react':
    case 'msg_read':
    case 'msg_burn':
    case 'typing':
    case 'poll_vote':
    case 'icebreaker':
      await handleIncomingEncryptedEvent(msg);
      break;

    case 'peer_profile':
      if (state.peer) {
        state.peer.alias = msg.alias || state.peer.alias;
        state.peer.avatarSeed = msg.avatarSeed || state.peer.avatarSeed;
        state.peer.mood = msg.mood || state.peer.mood;
        $('chatTitle').textContent = state.peer.alias;
        $('peerAvatar').innerHTML = renderAvatarSvg(state.peer.avatarSeed);
        applyMoodAura($('peerAvatar'), state.peer.mood);
        $('peerMoodBadge').textContent = state.peer.mood;
      }
      break;

    case 'peer_left':
      onPeerEnded(msg.reason === 'disconnected' ? 'Peer disconnected.' : 'Peer left the conversation.');
      break;

    case 'peer_blocked':
      onPeerEnded('Peer blocked and removed from matching.');
      toast('Peer blocked for this session');
      break;

    case 'report_ack':
      onPeerEnded(msg.restricted
        ? 'Thank you. Peer has been blocked and temporarily restricted.'
        : 'Thank you. Report submitted and peer blocked.');
      toast('Safety report submitted');
      break;

    case 'room_joined':
      onRoomJoined(msg);
      break;

    case 'room_members':
      state.roomMembers = msg.members || [];
      if (state.room) {
        state.room.memberCount = msg.memberCount;
        $('chatSubtext').textContent = `${msg.memberCount} in room`;
      }
      renderRoomMembersList();
      break;

    case 'room_event':
      if (state.room && msg.roomId === state.room.id) {
        addSystemMessage(`${msg.alias} ${msg.kind === 'join' ? 'joined' : 'left'} the room`);
      }
      break;

    case 'room_message':
      if (state.room && msg.message && msg.message.roomId === state.room.id) {
        onRoomMessage(msg.message);
      }
      break;

    case 'room_typing':
      onRoomTyping(msg);
      break;

    case 'room_react':
      toggleReactionLocal(msg.messageId, msg.reaction, msg.senderId);
      break;

    case 'room_vote':
      applyVoteLocal(msg.messageId, msg.optionIndex, msg.senderId);
      break;

    case 'left_chat':
      resetChatState();
      setStageView('welcome');
      break;

    case 'error':
      toast(msg.message || 'Something went wrong', true);
      if (msg.code === 'temporarily_restricted') {
        onPeerEnded(msg.message);
      }
      break;

    default:
      break;
  }
}

function updateStats(stats) {
  if (!stats) return;
  state.stats = stats;
  $('onlineCount').textContent = stats.online;
  $('metricOnline').textContent = stats.online;
  $('metricActive').textContent = (stats.paired || 0) + (stats.inRooms || 0);
  $('metricMatches').textContent = stats.totalMatches || 0;

  // Update circle live counts without re-rendering whole list if present
  if (stats.circleCounts) {
    for (const circle of state.circles) {
      const el = document.querySelector(`[data-circle-count="${circle.id}"]`);
      const count = stats.circleCounts[circle.id] || 0;
      if (el) el.textContent = `${count} active`;
      circle.memberCount = count;
    }
  }
}

// ============================================================================
// Matchmaking & Rooms
// ============================================================================

function startMatch() {
  if (prefs.sound) sound.playTone(390, 0.08, 0.02);
  resetChatState();
  syncProfile();
  socket.send({
    type: 'find_match',
    alias: state.alias,
    avatarSeed: state.avatarSeed,
    mood: state.mood,
    tags: state.tags,
    mode: state.mode,
    lang: state.lang,
    vector: ml.getMatchVector(),
    expandAll: false,
  });
}

function onQueued(msg) {
  setStageView('queue');
  state.queueStartedAt = Date.now();
  $('btnExpandMatch').classList.toggle('hidden', state.tags.length === 0 && state.mode === 'any');
  const tagsBox = $('queueTags');
  tagsBox.innerHTML = '';
  const items = [];
  if (state.mode !== 'any') items.push(`Mode: ${state.mode}`);
  for (const t of state.tags) items.push(`#${t}`);
  for (const label of items) {
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.textContent = label;
    tagsBox.appendChild(pill);
  }
  stopQueueTimer();
  $('queueTimer').textContent = '0:00';
  let expandedSent = false;
  state.queueTimer = setInterval(() => {
    const sec = Math.floor((Date.now() - state.queueStartedAt) / 1000);
    $('queueTimer').textContent = formatElapsed(sec);
    if (sec >= 10 && !expandedSent) {
      if (prefs.autoExpand) {
        expandedSent = true;
        socket.send({ type: 'expand_match' });
        $('queueStatus').innerHTML = `Broadening match pool… · <span id="queueTimer">${formatElapsed(sec)}</span>`;
        $('btnExpandMatch').classList.add('hidden');
      }
    }
  }, 1000);
}

function stopQueueTimer() {
  clearInterval(state.queueTimer);
  state.queueTimer = null;
}

async function onMatched(msg) {
  stopQueueTimer();
  resetChatState();

  state.chatKind = 'peer';
  state.chatActive = true;
  state.chatId = msg.chatId;
  state.role = msg.role;
  state.peer = msg.peer;

  $('chatTitle').textContent = msg.peer.alias || 'Stranger';
  $('peerAvatar').innerHTML = renderAvatarSvg(msg.peer.avatarSeed || 'peer');
  applyMoodAura($('peerAvatar'), msg.peer.mood || 'calm');
  $('peerMoodBadge').textContent = msg.peer.mood || 'calm';
  $('peerMoodBadge').classList.remove('hidden');
  $('chatSubtext').textContent = 'Connected';
  $('btnCallVoice').classList.remove('hidden');
  $('btnCallVideo').classList.remove('hidden');
  $('btnCopyInvite').classList.add('hidden');
  $('btnNextPeer').classList.remove('hidden');
  $('menuBlock').classList.remove('hidden');
  $('menuReport').classList.remove('hidden');
  $('roomMembersSection').classList.add('hidden');
  $('peerEndedBar').classList.add('hidden');
  $('composerDock').classList.remove('hidden');

  const contextParts = [];
  if (msg.sharedTags && msg.sharedTags.length > 0) {
    contextParts.push(`Matched on ${msg.sharedTags.map((t) => `#${t}`).join(', ')}`);
  }
  if (msg.matchPct) {
    contextParts.push(`${msg.matchPct}% compatibility`);
  }
  if (msg.mlSimilarity !== null && msg.mlSimilarity !== undefined) {
    contextParts.push(`${msg.mlSimilarity}% style match`);
  }
  if (contextParts.length > 0) {
    $('chatContextBar').textContent = contextParts.join(' · ');
    $('chatContextBar').classList.remove('hidden');
  } else {
    $('chatContextBar').classList.add('hidden');
  }

  setStageView('chat');
  if (prefs.sound) sound.playMatch();
  announce(`Matched with ${msg.peer.alias}`);

  // Start E2EE key exchange
  const { supported, publicKey } = await e2ee.init();
  updateSecurityBadge();
  if (supported && publicKey) {
    socket.send({ type: 'key_exchange', publicKey });
    addSystemMessage('Negotiating end-to-end encryption keys…');
  } else {
    addSystemMessage('Notice: Browser restricted Web Crypto on non-HTTPS LAN URL. Chat works via relay.');
  }

  // Prepare responder WebRTC side if enabled
  if (prefs.webrtc && state.role === 'responder') {
    p2p.start(false);
  }

  setTimeout(() => $('msgInput').focus(), 120);
}

function onRoomJoined(msg) {
  stopQueueTimer();
  resetChatState();

  state.chatKind = 'room';
  state.chatActive = true;
  state.room = msg.room;
  state.roomMembers = msg.members || [];

  $('chatTitle').textContent = msg.room.name;
  const iconEmoji = msg.room.type === 'private' ? '🔒' : '💬';
  $('peerAvatar').innerHTML = `<span style="font-size:19px">${iconEmoji}</span>`;
  $('peerMoodBadge').classList.add('hidden');
  $('chatSubtext').textContent = `${msg.room.memberCount} in room`;
  $('btnCallVoice').classList.add('hidden');
  $('btnCallVideo').classList.add('hidden');
  $('btnNextPeer').classList.add('hidden');
  $('menuBlock').classList.add('hidden');
  $('menuReport').classList.add('hidden');
  $('roomMembersSection').classList.remove('hidden');
  $('peerEndedBar').classList.add('hidden');
  $('composerDock').classList.remove('hidden');

  if (msg.room.type === 'private') {
    $('btnCopyInvite').classList.remove('hidden');
    $('inviteCodeLabel').textContent = msg.room.id;
    $('chatContextBar').textContent = `Private room ${msg.room.id} · Wiped automatically when empty`;
    $('chatContextBar').classList.remove('hidden');
  } else {
    $('btnCopyInvite').classList.add('hidden');
    $('chatContextBar').textContent = msg.room.description;
    $('chatContextBar').classList.remove('hidden');
  }

  updateSecurityBadge();
  renderRoomMembersList();
  setStageView('chat');
  if (prefs.sound) sound.playMatch();

  addSystemMessage(`Joined ${msg.room.name}. Messages are ephemeral and never saved to disk.`);
  if (Array.isArray(msg.history)) {
    for (const m of msg.history) {
      onRoomMessage(m, true);
    }
  }
  scrollToBottom(true);
}

function ingestCurrentChatIfReady() {
  if (state.mlIngestedForChat || !state.messages.length) return;
  state.mlIngestedForChat = true;
  ml.ingestChat(state.messages);
}

function onPeerEnded(message) {
  ingestCurrentChatIfReady();
  callMgr.cleanup();
  state.chatActive = false;
  p2p.close();
  e2ee.reset();
  clearTypingIndicators();
  $('btnCallVoice').classList.add('hidden');
  $('btnCallVideo').classList.add('hidden');
  $('peerEndedText').textContent = message;
  const hasFeedbackSignal = Boolean(ml.lastChatVector);
  $('feedbackPills').classList.toggle('hidden', !hasFeedbackSignal);
  $('btnVibeGood').classList.remove('selected');
  $('btnVibeBad').classList.remove('selected');
  $('peerEndedBar').classList.remove('hidden');
  $('composerDock').classList.add('hidden');
  addSystemMessage(message);
}

function resetChatState() {
  ingestCurrentChatIfReady();
  callMgr.cleanup();
  stopBreatheSync(false);
  state.mlIngestedForChat = false;
  p2p.close();
  e2ee.reset();
  voice.cancel();
  stopVoiceTimer();
  state.chatKind = null;
  state.chatActive = false;
  state.chatId = null;
  state.role = null;
  state.peer = null;
  state.room = null;
  state.roomMembers = [];
  state.messages = [];
  state.messagesById.clear();
  state.replyTo = null;
  state.editingId = null;
  state.p2pConnected = false;
  state.unreadCount = 0;
  state.roomTypers.clear();
  $('messagesList').innerHTML = '';
  $('replyBar').classList.add('hidden');
  $('piiWarning').classList.add('hidden');
  $('voiceBar').classList.add('hidden');
  $('composerRow').classList.remove('hidden');
  $('peerEndedBar').classList.add('hidden');
  $('btnScrollBottom').classList.add('hidden');
  clearTypingIndicators();
}

function updateSecurityBadge() {
  const pill = $('btnSecurityInfo');
  const label = $('securityLabel');
  pill.classList.remove('warn', 'p2p');

  if (state.chatKind === 'room') {
    label.textContent = state.room?.type === 'private' ? 'Private Room' : 'Ephemeral Circle';
    return;
  }

  if (state.p2pConnected && e2ee.mode === 'e2ee') {
    pill.classList.add('p2p');
    label.textContent = 'Direct P2P · E2EE';
  } else if (e2ee.mode === 'e2ee') {
    label.textContent = 'E2EE Verified';
  } else if (e2ee.mode === 'fallback') {
    pill.classList.add('warn');
    label.textContent = 'Relay Mode';
  } else {
    label.textContent = 'Encrypting…';
  }
}

// ============================================================================
// Sending & Receiving Messages (E2EE 1:1 + Rooms)
// ============================================================================

async function sendPeerEvent(type, payloadObj, extraMeta = {}) {
  const envelope = await e2ee.encryptJSON(payloadObj);
  const packet = { type, ...extraMeta, ...envelope };

  // Prefer Direct WebRTC P2P DataChannel when open (still E2EE encrypted!)
  if (p2p.isOpen && type !== 'key_exchange' && type !== 'webrtc_signal') {
    if (p2p.sendJSON(packet)) return true;
  }
  return socket.send(packet);
}

async function handleIncomingEncryptedEvent(msg) {
  if (state.chatKind !== 'peer' || !state.chatActive) return;

  if (msg.type === 'typing') {
    showPeerTyping(Boolean(msg.isTyping));
    return;
  }

  if (msg.type === 'msg_read') {
    markAllSelfRead();
    return;
  }

  let data;
  try {
    data = await e2ee.decryptEnvelope(msg);
  } catch {
    return;
  }

  if (msg.type === 'chat_e2ee' || msg.type === 'icebreaker') {
    showPeerTyping(false);
    const localMsg = {
      id: data.id || msg.id || makeId(),
      isSelf: false,
      senderId: 'peer',
      senderAlias: state.peer?.alias || 'Peer',
      kind: data.kind || 'text',
      text: data.text || '',
      replyTo: data.replyTo || null,
      spoiler: Boolean(data.spoiler),
      burnAfterSec: Number(data.burnAfterSec) || 0,
      poll: data.poll || null,
      ttt: data.ttt || null,
      mediaData: data.mediaData || null,
      durationSec: data.durationSec || 0,
      reactions: {},
      ts: msg.ts || Date.now(),
    };
    appendMessage(localMsg);
    if (prefs.sound) sound.playMessage(false);
    if (prefs.readReceipts && document.visibilityState === 'visible') {
      socket.send({ type: 'msg_read' });
    }
  } else if (msg.type === 'game_move') {
    applyTttMoveLocal(data.id, data.cell, data.mark);
  } else if (msg.type === 'breathe_sync') {
    if (data.active) startBreatheSync(false);
    else stopBreatheSync(false);
  } else if (msg.type === 'msg_edit') {
    editMessageLocal(data.id, data.text);
  } else if (msg.type === 'msg_delete' || msg.type === 'msg_burn') {
    removeMessageLocal(data.id, msg.type === 'msg_burn');
  } else if (msg.type === 'msg_react') {
    toggleReactionLocal(data.id, data.reaction, 'peer');
  } else if (msg.type === 'poll_vote') {
    applyVoteLocal(data.id, data.optionIndex, 'peer');
  }
}

async function handleSendText() {
  if (!state.chatActive) return;
  const input = $('msgInput');
  const text = input.value.trim();
  if (!text) return;

  // Proactive PII Leak Guard
  if (prefs.piiGuard && !state.piiBypassOnce && !state.editingId) {
    const pii = detectPII(text);
    if (pii) {
      $('piiMessage').textContent = pii.message;
      $('piiWarning').classList.remove('hidden');
      return;
    }
  }
  state.piiBypassOnce = false;
  $('piiWarning').classList.add('hidden');

  // Handle message edit (1-on-1)
  if (state.editingId && state.chatKind === 'peer') {
    const id = state.editingId;
    editMessageLocal(id, text);
    await sendPeerEvent('msg_edit', { id, text });
    cancelReplyOrEdit();
    input.value = '';
    autoResizeInput();
    return;
  }

  const msgObj = {
    id: makeId(),
    kind: 'text',
    text,
    replyTo: state.replyTo,
    spoiler: state.spoilerArmed,
    burnAfterSec: state.burnSec,
    ts: Date.now(),
  };

  if (state.chatKind === 'peer') {
    appendMessage({
      ...msgObj,
      isSelf: true,
      senderId: state.sessionId,
      senderAlias: state.alias,
      reactions: {},
      read: false,
    });
    await sendPeerEvent('chat_e2ee', msgObj, { id: msgObj.id });
    if (prefs.sound) sound.playMessage(true);
    stopSendingTyping();
  } else if (state.chatKind === 'room') {
    socket.send({
      type: 'room_message',
      ...msgObj,
    });
    if (prefs.sound) sound.playMessage(true);
    stopSendingTyping();
  }

  input.value = '';
  autoResizeInput();
  cancelReplyOrEdit();
  // One-shot spoiler auto-resets after send for better UX
  if (state.spoilerArmed) {
    state.spoilerArmed = false;
    updateComposerFlags();
  }
}

async function sendRichMessage(payload) {
  if (!state.chatActive) return;
  const msgObj = {
    id: makeId(),
    replyTo: state.replyTo,
    spoiler: state.spoilerArmed,
    burnAfterSec: state.burnSec,
    ts: Date.now(),
    ...payload,
  };

  if (state.chatKind === 'peer') {
    appendMessage({
      ...msgObj,
      isSelf: true,
      senderId: state.sessionId,
      senderAlias: state.alias,
      reactions: {},
      read: false,
    });
    await sendPeerEvent('chat_e2ee', msgObj, { id: msgObj.id });
  } else if (state.chatKind === 'room') {
    socket.send({
      type: 'room_message',
      id: msgObj.id,
      kind: msgObj.kind === 'photo' ? 'sketch' : msgObj.kind,
      text: msgObj.text || '',
      poll: msgObj.poll || null,
      sketchData: msgObj.mediaData || null,
      burnAfterSec: msgObj.burnAfterSec,
      spoiler: msgObj.spoiler,
      replyTo: msgObj.replyTo,
    });
  }

  if (prefs.sound) sound.playMessage(true);
  cancelReplyOrEdit();
}

function onRoomMessage(raw, isHistory = false) {
  const isSelf = raw.senderId === state.sessionId;
  const msg = {
    id: raw.id,
    isSelf,
    senderId: raw.senderId,
    senderAlias: raw.senderAlias,
    kind: raw.kind || 'text',
    text: raw.text || '',
    replyTo: raw.replyTo || null,
    spoiler: Boolean(raw.spoiler),
    burnAfterSec: Number(raw.burnAfterSec) || 0,
    poll: raw.poll || null,
    mediaData: raw.sketchData || null,
    reactions: raw.reactions || {},
    ts: raw.ts || Date.now(),
  };
  appendMessage(msg, isHistory);
  if (!isHistory && !isSelf && prefs.sound) {
    sound.playMessage(false);
  }
}

// ============================================================================
// Rendering Messages
// ============================================================================

function addSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'sys-pill';
  el.textContent = text;
  $('messagesList').appendChild(el);
  scrollToBottomIfNear();
}

function appendMessage(msg, skipScroll = false) {
  if (state.messagesById.has(msg.id)) return;
  const prev = state.messages[state.messages.length - 1];
  const isGrouped =
    prev &&
    prev.senderId === msg.senderId &&
    msg.ts - prev.ts < 120000 &&
    !prev.burned;

  if (msg.burnAfterSec > 0) {
    msg.expiresAt = Date.now() + msg.burnAfterSec * 1000;
  }

  state.messages.push(msg);
  state.messagesById.set(msg.id, msg);

  const row = document.createElement('div');
  row.className = `msg-row ${msg.isSelf ? 'self' : 'peer'}${isGrouped ? ' grouped' : ''}`;
  row.dataset.msgId = msg.id;

  // Sender label in group rooms
  if (!msg.isSelf && state.chatKind === 'room' && !isGrouped) {
    const senderEl = document.createElement('div');
    senderEl.className = 'msg-sender';
    senderEl.textContent = msg.senderAlias;
    row.appendChild(senderEl);
  }

  const bubbleWrap = document.createElement('div');
  bubbleWrap.className = 'msg-bubble-wrap';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = buildBubbleInnerHtml(msg);

  // Interactive handlers inside bubble (spoilers, media lightbox, poll vote)
  bubble.addEventListener('click', (e) => {
    const spoiler = e.target.closest('.spoiler-wrap');
    if (spoiler) {
      spoiler.classList.toggle('revealed');
      return;
    }
    const img = e.target.closest('img.msg-media');
    if (img) {
      if (img.classList.contains('media-blurred')) {
        img.classList.remove('media-blurred');
      } else {
        openLightbox(img.src);
      }
      return;
    }
    const pollBtn = e.target.closest('.poll-option-btn');
    if (pollBtn) {
      const idx = Number(pollBtn.dataset.optIdx);
      votePoll(msg.id, idx);
      return;
    }
    const tttBtn = e.target.closest('.ttt-cell');
    if (tttBtn) {
      const cell = Number(tttBtn.dataset.cell);
      playTttCell(msg.id, cell);
    }
  });

  // Quick hover/tap action buttons
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const replyBtn = makeActionBtn('↩', 'Reply', () => startReply(msg));
  const reactBtn = makeActionBtn('☺', 'React', (e) => openReactionPicker(msg.id, e.currentTarget));
  actions.append(reactBtn, replyBtn);

  if (msg.isSelf && state.chatKind === 'peer' && msg.kind === 'text') {
    actions.append(makeActionBtn('✎', 'Edit', () => startEdit(msg)));
    actions.append(makeActionBtn('⌫', 'Unsend', () => unsendMessage(msg.id)));
  }

  bubbleWrap.append(bubble, actions);
  row.appendChild(bubbleWrap);

  // Reactions row
  const reactRow = document.createElement('div');
  reactRow.className = 'msg-reactions';
  row.appendChild(reactRow);
  renderReactionsInto(reactRow, msg);

  // Meta row
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.innerHTML = buildMetaHtml(msg);
  row.appendChild(meta);

  $('messagesList').appendChild(row);

  if (!skipScroll) {
    if (msg.isSelf || isNearBottom()) {
      scrollToBottom(true);
    } else {
      state.unreadCount += 1;
      const badge = $('unreadBadge');
      badge.textContent = state.unreadCount;
      badge.classList.remove('hidden');
      $('btnScrollBottom').classList.remove('hidden');
    }
  }
}

function makeActionBtn(symbol, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'msg-action-btn';
  b.textContent = symbol;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(e);
  });
  return b;
}

function buildBubbleInnerHtml(msg) {
  if (msg.burned) {
    return '<span class="msg-burned">Message disappeared</span>';
  }

  let quoteHtml = '';
  if (msg.replyTo && msg.replyTo.snippet) {
    quoteHtml = `<div class="msg-reply-quote"><strong>${escapeHtml(msg.replyTo.alias || 'Peer')}</strong>${escapeHtml(msg.replyTo.snippet)}</div>`;
  }

  if (msg.kind === 'icebreaker') {
    return `${quoteHtml}<div class="icebreaker-card"><span class="icebreaker-kicker">✨ Icebreaker</span><div class="icebreaker-q">${escapeHtml(msg.text)}</div></div>`;
  }

  if (msg.kind === 'poll' && msg.poll) {
    const votes = msg.poll.votes || {};
    const voters = Object.keys(votes);
    const total = voters.length;
    const myVote = votes[state.sessionId] ?? (msg.isSelf ? votes['self'] : undefined);
    const optionsHtml = msg.poll.options
      .map((opt, idx) => {
        const count = voters.filter((k) => votes[k] === idx).length;
        const pct = total > 0 ? Math.round((count / total) * 100) : 0;
        const voted = myVote === idx;
        return `<button type="button" class="poll-option-btn${voted ? ' voted' : ''}" data-opt-idx="${idx}">
          <span class="poll-bar" style="width:${pct}%"></span>
          <span class="poll-opt-label">${escapeHtml(opt)}</span>
          <span class="poll-opt-pct">${total > 0 ? `${pct}%` : ''}</span>
        </button>`;
      })
      .join('');
    return `${quoteHtml}<div class="poll-card"><div class="poll-q">📊 ${escapeHtml(msg.poll.question)}</div><div class="poll-options">${optionsHtml}</div><div class="poll-total">${total} vote${total === 1 ? '' : 's'}</div></div>`;
  }

  if (msg.kind === 'ttt' && msg.ttt) {
    const g = msg.ttt;
    const myMark = msg.isSelf ? 'X' : 'O';
    const winSet = new Set(g.winLine || []);
    const cellsHtml = g.board
      .map((val, idx) => {
        const disabled = Boolean(val || g.winner || g.draw || g.turn !== myMark);
        return `<button type="button" class="ttt-cell${winSet.has(idx) ? ' win' : ''}" data-cell="${idx}" ${disabled ? 'disabled' : ''}>${val || ''}</button>`;
      })
      .join('');
    const statusText = g.winner
      ? (g.winner === myMark ? 'You won! 🎉' : `${escapeHtml(state.peer?.alias || 'Peer')} won!`)
      : g.draw
      ? "It's a draw!"
      : g.turn === myMark
      ? `Your turn (${myMark})`
      : `${escapeHtml(state.peer?.alias || 'Peer')}'s turn (${g.turn})`;
    return `${quoteHtml}<div class="ttt-card"><div class="ttt-header"><span>⭕ Tic-Tac-Toe</span><span>You: ${myMark}</span></div><div class="ttt-grid">${cellsHtml}</div><div class="ttt-status">${statusText}</div></div>`;
  }

  if ((msg.kind === 'sketch' || msg.kind === 'photo') && msg.mediaData) {
    const blurClass = !msg.isSelf && prefs.blurPhotos && msg.kind === 'photo' ? ' media-blurred' : '';
    const caption = msg.kind === 'photo' && blurClass
      ? '<div style="font-size:11px;opacity:.8;margin-top:4px">Tap photo to unblur</div>'
      : '';
    return `${quoteHtml}<img class="msg-media${blurClass}" src="${msg.mediaData}" alt="Shared ${msg.kind}" loading="lazy" />${caption}`;
  }

  if (msg.kind === 'voice' && msg.mediaData) {
    return `${quoteHtml}<div class="voice-player"><audio controls preload="metadata" src="${msg.mediaData}"></audio></div>`;
  }

  const contentHtml = `<div class="msg-text">${formatMessageHtml(msg.text)}</div>`;
  const flaggedBySafeMode = !msg.isSelf && prefs.safeMode && shouldBlurSafeMode(msg.text);
  if (msg.spoiler || flaggedBySafeMode) {
    const label = flaggedBySafeMode ? 'Filtered by Safe Mode · Tap' : 'Spoiler · Tap to reveal';
    return `${quoteHtml}<div class="spoiler-wrap"><div class="spoiler-content">${contentHtml}</div><div class="spoiler-overlay">${label}</div></div>`;
  }

  return `${quoteHtml}${contentHtml}`;
}

function buildMetaHtml(msg) {
  const parts = [`<span>${formatTime(msg.ts)}</span>`];
  if (msg.edited) parts.push('<span class="edited-tag">edited</span>');
  if (msg.expiresAt && !msg.burned) {
    const left = Math.max(0, Math.ceil((msg.expiresAt - Date.now()) / 1000));
    parts.push(`<span class="burn-badge" data-burn-id="${msg.id}">⏳ ${left}s</span>`);
  }
  if (msg.isSelf && state.chatKind === 'peer' && !msg.burned) {
    parts.push(`<span class="receipt">${msg.read ? '✓✓' : '✓'}</span>`);
  }
  return parts.join('');
}

function renderReactionsInto(container, msg) {
  container.innerHTML = '';
  const map = msg.reactions || {};
  for (const [emoji, users] of Object.entries(map)) {
    if (!users || !users.length) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    const mine = users.includes(state.sessionId) || users.includes('self');
    chip.className = `react-chip${mine ? ' mine' : ''}`;
    chip.textContent = `${emoji} ${users.length}`;
    chip.addEventListener('click', () => sendReaction(msg.id, emoji));
    container.appendChild(chip);
  }
}

function editMessageLocal(id, newText) {
  const msg = state.messagesById.get(id);
  if (!msg || msg.burned) return;
  msg.text = newText;
  msg.edited = true;
  rerenderMessage(id);
}

function removeMessageLocal(id, wasBurned = false) {
  const msg = state.messagesById.get(id);
  if (!msg) return;
  msg.burned = true;
  msg.text = '';
  msg.mediaData = null;
  msg.poll = null;
  msg.reactions = {};
  rerenderMessage(id);
  if (!wasBurned) {
    const row = document.querySelector(`[data-msg-id="${id}"]`);
    const burnedEl = row?.querySelector('.msg-burned');
    if (burnedEl) burnedEl.textContent = 'Message unsent';
  }
}

function rerenderMessage(id) {
  const msg = state.messagesById.get(id);
  const row = document.querySelector(`[data-msg-id="${id}"]`);
  if (!msg || !row) return;
  const bubble = row.querySelector('.msg-bubble');
  const reacts = row.querySelector('.msg-reactions');
  const meta = row.querySelector('.msg-meta');
  if (bubble) bubble.innerHTML = buildBubbleInnerHtml(msg);
  if (reacts) renderReactionsInto(reacts, msg);
  if (meta) meta.innerHTML = buildMetaHtml(msg);
}

function markAllSelfRead() {
  for (const msg of state.messages) {
    if (msg.isSelf && !msg.read) {
      msg.read = true;
      const el = document.querySelector(`[data-msg-id="${msg.id}"] .receipt`);
      if (el) el.textContent = '✓✓';
    }
  }
}

function tickBurnTimers() {
  if (!state.messages.length) return;
  const now = Date.now();
  for (const msg of state.messages) {
    if (!msg.expiresAt || msg.burned) continue;
    const left = Math.ceil((msg.expiresAt - now) / 1000);
    if (left <= 0) {
      removeMessageLocal(msg.id, true);
      if (msg.isSelf && state.chatKind === 'peer') {
        sendPeerEvent('msg_burn', { id: msg.id });
      }
    } else {
      const badge = document.querySelector(`[data-burn-id="${msg.id}"]`);
      if (badge) badge.textContent = `⏳ ${left}s`;
    }
  }
}

// ============================================================================
// Reactions, Polls, Reply, Edit, Unsend
// ============================================================================

async function sendReaction(messageId, emoji) {
  if (state.chatKind === 'peer') {
    toggleReactionLocal(messageId, emoji, 'self');
    await sendPeerEvent('msg_react', { id: messageId, reaction: emoji });
  } else if (state.chatKind === 'room') {
    socket.send({ type: 'room_react', messageId, reaction: emoji });
  }
}

function toggleReactionLocal(messageId, emoji, who) {
  const msg = state.messagesById.get(messageId);
  if (!msg) return;
  if (!msg.reactions) msg.reactions = {};
  if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
  const idx = msg.reactions[emoji].indexOf(who);
  if (idx >= 0) msg.reactions[emoji].splice(idx, 1);
  else msg.reactions[emoji].push(who);
  if (msg.reactions[emoji].length === 0) delete msg.reactions[emoji];
  const row = document.querySelector(`[data-msg-id="${messageId}"] .msg-reactions`);
  if (row) renderReactionsInto(row, msg);
}

async function votePoll(messageId, optionIndex) {
  if (state.chatKind === 'peer') {
    applyVoteLocal(messageId, optionIndex, 'self');
    await sendPeerEvent('poll_vote', { id: messageId, optionIndex });
  } else if (state.chatKind === 'room') {
    socket.send({ type: 'room_vote', messageId, optionIndex });
  }
}

function applyVoteLocal(messageId, optionIndex, voterKey) {
  const msg = state.messagesById.get(messageId);
  if (!msg || !msg.poll) return;
  if (!msg.poll.votes) msg.poll.votes = {};
  msg.poll.votes[voterKey] = optionIndex;
  rerenderMessage(messageId);
}

function startReply(msg) {
  state.editingId = null;
  state.replyTo = {
    id: msg.id,
    alias: msg.isSelf ? state.alias : (msg.senderAlias || 'Peer'),
    snippet: (msg.text || `[${msg.kind}]`).slice(0, 90),
  };
  $('replyKicker').textContent = `Replying to ${state.replyTo.alias}`;
  $('replySnippet').textContent = state.replyTo.snippet;
  $('replyBar').classList.remove('hidden');
  $('msgInput').focus();
}

function startEdit(msg) {
  state.replyTo = null;
  state.editingId = msg.id;
  $('replyKicker').textContent = 'Editing message';
  $('replySnippet').textContent = msg.text.slice(0, 90);
  $('replyBar').classList.remove('hidden');
  $('msgInput').value = msg.text;
  autoResizeInput();
  $('msgInput').focus();
}

function cancelReplyOrEdit() {
  state.replyTo = null;
  state.editingId = null;
  $('replyBar').classList.add('hidden');
}

async function unsendMessage(id) {
  removeMessageLocal(id, false);
  if (state.chatKind === 'peer') {
    await sendPeerEvent('msg_delete', { id });
  }
}

// ============================================================================
// Typing Indicators & Scrolling
// ============================================================================

function notifyTyping() {
  if (!state.chatActive) return;
  if (!state.isTypingSent) {
    state.isTypingSent = true;
    if (state.chatKind === 'peer') socket.send({ type: 'typing', isTyping: true });
    else if (state.chatKind === 'room') socket.send({ type: 'room_typing', isTyping: true });
  }
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(stopSendingTyping, 1800);
}

function stopSendingTyping() {
  clearTimeout(state.typingTimer);
  if (state.isTypingSent) {
    state.isTypingSent = false;
    if (state.chatKind === 'peer') socket.send({ type: 'typing', isTyping: false });
    else if (state.chatKind === 'room') socket.send({ type: 'room_typing', isTyping: false });
  }
}

function showPeerTyping(isTyping) {
  clearTimeout(state.peerTypingTimer);
  if (isTyping) {
    $('typingDots').classList.remove('hidden');
    $('typingText').textContent = `${state.peer?.alias || 'Peer'} is typing…`;
    state.peerTypingTimer = setTimeout(() => showPeerTyping(false), 4000);
  } else {
    $('typingDots').classList.add('hidden');
    $('typingText').textContent = '';
  }
}

function onRoomTyping(msg) {
  if (msg.isTyping) state.roomTypers.set(msg.senderId, msg.alias);
  else state.roomTypers.delete(msg.senderId);
  const names = Array.from(state.roomTypers.values());
  if (names.length === 0) {
    $('typingDots').classList.add('hidden');
    $('typingText').textContent = '';
  } else {
    $('typingDots').classList.remove('hidden');
    $('typingText').textContent = names.length === 1
      ? `${names[0]} is typing…`
      : `${names.slice(0, 2).join(', ')} are typing…`;
  }
}

function clearTypingIndicators() {
  clearTimeout(state.peerTypingTimer);
  state.roomTypers.clear();
  $('typingDots').classList.add('hidden');
  $('typingText').textContent = '';
}

function isNearBottom() {
  const el = $('messagesList');
  return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

function scrollToBottom(instant = false) {
  const el = $('messagesList');
  el.scrollTo({ top: el.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  state.unreadCount = 0;
  $('unreadBadge').classList.add('hidden');
  $('btnScrollBottom').classList.add('hidden');
}

function scrollToBottomIfNear() {
  if (isNearBottom()) scrollToBottom(true);
}

// ============================================================================
// UI Helpers (Tabs, Stages, Sheets, Tags, Circles, Export, Panic)
// ============================================================================

function switchTab(tabName) {
  document.querySelectorAll('.seg-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('panelMatch').classList.toggle('active', tabName === 'match');
  $('panelRooms').classList.toggle('active', tabName === 'rooms');
  $('panelCircles').classList.toggle('active', tabName === 'circles');
}

function setStageView(view) {
  state.view = view;
  $('viewWelcome').classList.toggle('active', view === 'welcome');
  $('viewQueue').classList.toggle('active', view === 'queue');
  $('viewChat').classList.toggle('active', view === 'chat');
  $('app').dataset.view = view === 'welcome' ? 'lobby' : view;
}

function openSheet(id) {
  closeAllSheets();
  $(id)?.classList.remove('hidden');
}

function closeAllSheets() {
  document.querySelectorAll('.popover-backdrop').forEach((el) => el.classList.add('hidden'));
  $('reactionPicker').classList.add('hidden');
}

function renderSelectedTags() {
  const box = $('selectedTagsBox');
  box.querySelectorAll('.tag-pill').forEach((n) => n.remove());
  const input = $('tagInput');
  for (const tag of state.tags) {
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.innerHTML = `#${escapeHtml(tag)} <button type="button" aria-label="Remove ${escapeHtml(tag)}">×</button>`;
    pill.querySelector('button').addEventListener('click', () => {
      state.tags = state.tags.filter((t) => t !== tag);
      renderSelectedTags();
      syncProfile();
    });
    box.insertBefore(pill, input);
  }
}

function addTag(raw) {
  const clean = String(raw || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20);
  if (clean.length < 2 || state.tags.includes(clean) || state.tags.length >= 6) return;
  state.tags.push(clean);
  renderSelectedTags();
  syncProfile();
}

function renderTagSuggestions() {
  const wrap = $('tagSuggestions');
  wrap.innerHTML = '';
  for (const tag of state.suggestedTags.slice(0, 10)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tag-suggest-btn';
    btn.textContent = `+ ${tag}`;
    btn.addEventListener('click', () => addTag(tag));
    wrap.appendChild(btn);
  }
}

function renderCircles() {
  const list = $('circleList');
  list.innerHTML = '';
  for (const c of state.circles) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'circle-item';
    btn.innerHTML = `
      <span class="circle-icon">${CIRCLE_ICONS[c.icon] || '💬'}</span>
      <span class="circle-meta">
        <span class="circle-top">
          <span class="circle-name">${escapeHtml(c.name)}</span>
          <span class="circle-count" data-circle-count="${escapeHtml(c.id)}">${c.memberCount || 0} active</span>
        </span>
        <span class="circle-desc">${escapeHtml(c.description)}</span>
      </span>`;
    btn.addEventListener('click', () => {
      socket.send({
        type: 'join_room',
        roomId: c.id,
        alias: state.alias,
        avatarSeed: state.avatarSeed,
        mood: state.mood,
      });
    });
    list.appendChild(btn);
  }
}

function renderRoomMembersList() {
  $('roomMemberCount').textContent = state.roomMembers.length;
  const wrap = $('roomMembersList');
  wrap.innerHTML = '';
  for (const m of state.roomMembers) {
    const span = document.createElement('span');
    span.className = 'member-chip';
    span.textContent = m.id === state.sessionId ? `${m.alias} (you)` : m.alias;
    wrap.appendChild(span);
  }
}

function updateComposerFlags() {
  const hasAny = state.burnSec > 0 || state.spoilerArmed;
  $('composerFlags').classList.toggle('hidden', !hasAny);
  $('burnFlagPill').classList.toggle('hidden', state.burnSec === 0);
  $('burnFlagText').textContent = `Burn: ${state.burnSec}s`;
  $('spoilerFlagPill').classList.toggle('hidden', !state.spoilerArmed);
}

function autoResizeInput() {
  const el = $('msgInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(132, el.scrollHeight)}px`;
}

function openReactionPicker(msgId, anchorBtn) {
  state.activeReactionMsgId = msgId;
  const picker = $('reactionPicker');
  picker.classList.remove('hidden');
  const rect = anchorBtn.getBoundingClientRect();
  const pw = picker.offsetWidth || 228;
  const left = Math.max(8, Math.min(window.innerWidth - pw - 8, rect.left - pw / 2 + 12));
  const top = rect.top > 70 ? rect.top - 48 : rect.bottom + 8;
  picker.style.left = `${left}px`;
  picker.style.top = `${top}px`;
}

function openLightbox(src) {
  $('lightboxImg').src = src;
  $('lightbox').classList.remove('hidden');
}

function showSecurityModal() {
  const body = $('securityBody');
  if (state.chatKind === 'room') {
    body.innerHTML = `
      <p><strong>${escapeHtml(state.room?.name || 'Room')}</strong> is an ephemeral space. Messages stay briefly in memory for newcomers and are wiped automatically when private rooms empty.</p>
      <p>No accounts, IP logs, or chat transcripts are saved to disk on VeilChat servers.</p>`;
  } else if (e2ee.mode === 'e2ee') {
    body.innerHTML = `
      <p>This conversation is protected with <strong>ECDH P-256 + AES-256-GCM</strong> end-to-end encryption negotiated directly inside your browsers.</p>
      <div class="fingerprint-box">
        <div class="fingerprint-emojis">${e2ee.fingerprintEmojis}</div>
        <div class="fingerprint-hex">${e2ee.fingerprintHex}</div>
      </div>
      <p>Compare these 4 symbols with your peer to verify no one can intercept or alter messages.</p>
      <p><strong>Transport:</strong> ${state.p2pConnected ? 'Direct Peer-to-Peer (WebRTC DataChannel)' : 'Zero-Knowledge Encrypted Relay (WebSocket)'}</p>`;
  } else {
    body.innerHTML = `
      <p>Your browser could not activate Web Crypto API (typically happens when opening over plain <code>http://</code> on a LAN IP instead of <code>localhost</code> or <code>https://</code>).</p>
      <p>Messages are still ephemeral and never stored on disk.</p>`;
  }
  openSheet('securityModal');
}

function exportTranscript() {
  if (!state.messages.length) {
    toast('No messages to export yet');
    return;
  }
  const title = state.chatKind === 'room' ? state.room?.name : `Chat with ${state.peer?.alias}`;
  const lines = [
    `VeilChat Local Transcript — ${title}`,
    `Exported locally on ${new Date().toLocaleString()}`,
    '------------------------------------------------------------',
    ...state.messages
      .filter((m) => !m.burned)
      .map((m) => {
        const who = m.isSelf ? state.alias : m.senderAlias;
        const body = m.kind === 'poll' && m.poll
          ? `[Poll] ${m.poll.question}`
          : m.kind === 'sketch'
          ? '[Sketch drawing]'
          : m.kind === 'photo'
          ? '[Photo]'
          : m.kind === 'voice'
          ? '[Voice clip]'
          : m.text;
        return `[${formatTime(m.ts)}] ${who}: ${body}`;
      }),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `veilchat-transcript-${Date.now()}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Saved locally (nothing sent to server)');
}

function triggerPanicExit() {
  state.isPanic = true;
  socket.send({ type: 'panic_wipe' });
  resetChatState();
  stopQueueTimer();
  sound.stopAmbient();
  socket.disconnect();
  closeAllSheets();
  $('panicScreen').classList.remove('hidden');
  $('panicScreen').setAttribute('aria-hidden', 'false');
  document.title = 'Quick Notes';
}

function restoreFromPanic() {
  state.isPanic = false;
  $('panicScreen').classList.add('hidden');
  $('panicScreen').setAttribute('aria-hidden', 'true');
  document.title = 'VeilChat — Safe Anonymous Peer Chat';
  setStageView('welcome');
  socket.connect();
}

function pickRandomIcebreaker(cat) {
  const list = state.icebreakers[cat] || ['What made you smile recently?'];
  state.iceText = list[Math.floor(Math.random() * list.length)];
  $('icebreakerPreview').textContent = state.iceText;
}

function stopVoiceTimer() {
  clearInterval(state.voiceTimer);
  state.voiceTimer = null;
  state.voiceSec = 0;
}

function toast(text, isError = false) {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = text;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

function announce(text) {
  $('srAnnouncer').textContent = text;
}

// ============================================================================
// Event Bindings
// ============================================================================

function bindEvents() {
  // Theme toggle
  $('btnTheme').addEventListener('click', () => {
    applyTheme(prefs.theme === 'dark' ? 'light' : 'dark');
  });

  // Identity editing
  $('aliasInput').addEventListener('change', () => {
    const val = $('aliasInput').value.trim();
    state.alias = val.length >= 2 ? val : state.alias;
    $('aliasInput').value = state.alias;
    syncProfile();
  });

  $('btnReroll').addEventListener('click', () => {
    const next = generateIdentity();
    state.alias = next.alias;
    state.avatarSeed = next.seed;
    $('aliasInput').value = state.alias;
    $('myAvatar').innerHTML = renderAvatarSvg(state.avatarSeed);
    syncProfile();
    toast(`Now chatting as ${state.alias}`);
  });

  $('moodSelect').addEventListener('change', (e) => {
    state.mood = e.target.value;
    applyMoodAura($('myAvatar'), state.mood);
    syncProfile();
  });

  // Tabs
  document.querySelectorAll('.seg-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Mode chips
  document.querySelectorAll('#modeChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#modeChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.mode = chip.dataset.mode;
      syncProfile();
    });
  });

  // Tag input
  $('tagInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag($('tagInput').value);
      $('tagInput').value = '';
    } else if (e.key === 'Backspace' && !$('tagInput').value && state.tags.length > 0) {
      state.tags.pop();
      renderSelectedTags();
      syncProfile();
    }
  });

  $('langSelect').addEventListener('change', (e) => {
    state.lang = e.target.value;
    syncProfile();
  });

  // Start match buttons
  $('btnStartMatch').addEventListener('click', startMatch);
  $('btnWelcomeMatch').addEventListener('click', startMatch);
  $('btnFindNew').addEventListener('click', startMatch);
  $('btnWelcomeCircle').addEventListener('click', () => {
    socket.send({
      type: 'join_room',
      roomId: 'circle-lounge',
      alias: state.alias,
      avatarSeed: state.avatarSeed,
      mood: state.mood,
    });
  });

  // Queue controls
  $('btnExpandMatch').addEventListener('click', () => {
    socket.send({ type: 'expand_match' });
    $('btnExpandMatch').classList.add('hidden');
    toast('Expanded match pool to anyone');
  });
  $('btnCancelMatch').addEventListener('click', () => {
    socket.send({ type: 'cancel_match' });
    stopQueueTimer();
    setStageView('welcome');
  });

  // Private rooms
  $('btnCreateRoom').addEventListener('click', () => {
    socket.send({
      type: 'create_room',
      name: $('createRoomName').value.trim(),
      passcode: $('createRoomPass').value,
      alias: state.alias,
      avatarSeed: state.avatarSeed,
      mood: state.mood,
    });
    $('createRoomPass').value = '';
  });

  $('btnJoinRoom').addEventListener('click', () => {
    const code = $('joinRoomCode').value.trim().toUpperCase();
    if (!code) {
      toast('Enter a room code', true);
      return;
    }
    socket.send({
      type: 'join_room',
      roomId: code,
      passcode: $('joinRoomPass').value,
      alias: state.alias,
      avatarSeed: state.avatarSeed,
      mood: state.mood,
    });
    $('joinRoomPass').value = '';
  });

  // Chat header controls
  $('btnBackLobby').addEventListener('click', () => {
    socket.send({ type: 'leave_chat' });
    resetChatState();
    setStageView('welcome');
  });

  $('btnNextPeer').addEventListener('click', () => {
    resetChatState();
    socket.send({
      type: 'next_peer',
      alias: state.alias,
      avatarSeed: state.avatarSeed,
      mood: state.mood,
      tags: state.tags,
      mode: state.mode,
      lang: state.lang,
      vector: ml.getMatchVector(),
    });
  });

  $('btnCopyInvite').addEventListener('click', async () => {
    if (!state.room) return;
    const shareUrl = `${location.origin}/#room=${state.room.id}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast(`Copied invite link (${state.room.id})`);
    } catch {
      toast(`Room code: ${state.room.id}`);
    }
  });

  $('btnSecurityInfo').addEventListener('click', showSecurityModal);
  $('btnChatMenu').addEventListener('click', () => openSheet('menuSheet'));
  $('menuSecurity').addEventListener('click', showSecurityModal);
  $('menuExport').addEventListener('click', () => { closeAllSheets(); exportTranscript(); });
  $('btnSaveEnded').addEventListener('click', exportTranscript);
  $('menuAmbient').addEventListener('click', () => {
    closeAllSheets();
    cycleAmbient();
  });
  $('menuBlock').addEventListener('click', () => {
    closeAllSheets();
    socket.send({ type: 'block_peer' });
  });
  $('menuReport').addEventListener('click', () => openSheet('reportModal'));
  $('menuLeave').addEventListener('click', () => {
    closeAllSheets();
    socket.send({ type: 'leave_chat' });
    resetChatState();
    setStageView('welcome');
  });

  // Report submit
  $('btnSubmitReport').addEventListener('click', () => {
    const includeCtx = $('reportIncludeContext').checked;
    const sample = includeCtx
      ? state.messages
          .filter((m) => !m.isSelf && !m.burned && m.text)
          .slice(-5)
          .map((m) => m.text)
      : [];
    socket.send({
      type: 'report_peer',
      reason: $('reportReason').value,
      contextSample: sample,
    });
    $('reportIncludeContext').checked = false;
    closeAllSheets();
  });

  // Panic Quick Exit
  $('btnPanicSidebar').addEventListener('click', triggerPanicExit);
  $('btnPanicChat').addEventListener('click', triggerPanicExit);
  $('btnPanicRestore').addEventListener('click', restoreFromPanic);

  // Double-tap Escape for Quick Exit
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const anyModalOpen = document.querySelector('.popover-backdrop:not(.hidden)');
      if (anyModalOpen) {
        closeAllSheets();
        return;
      }
      if (!$('lightbox').classList.contains('hidden')) {
        $('lightbox').classList.add('hidden');
        return;
      }
      const now = Date.now();
      if (now - state.lastEscAt < 450 && !state.isPanic) {
        triggerPanicExit();
      }
      state.lastEscAt = now;
    }
  });

  // Composer
  $('msgInput').addEventListener('input', () => {
    autoResizeInput();
    state.piiBypassOnce = false;
    $('piiWarning').classList.add('hidden');
    notifyTyping();
  });
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSendText();
    }
  });
  $('btnSend').addEventListener('click', handleSendText);
  $('btnCancelReply').addEventListener('click', cancelReplyOrEdit);
  $('btnPiiEdit').addEventListener('click', () => {
    $('piiWarning').classList.add('hidden');
    $('msgInput').focus();
  });
  $('btnPiiSendAnyway').addEventListener('click', () => {
    state.piiBypassOnce = true;
    handleSendText();
  });

  // Scroll tracking
  $('messagesList').addEventListener('scroll', () => {
    const near = isNearBottom();
    if (near) {
      state.unreadCount = 0;
      $('unreadBadge').classList.add('hidden');
      $('btnScrollBottom').classList.add('hidden');
    } else {
      $('btnScrollBottom').classList.remove('hidden');
    }
  });
  $('btnScrollBottom').addEventListener('click', () => scrollToBottom(false));

  // Tools sheet
  $('btnTools').addEventListener('click', () => openSheet('toolsSheet'));
  document.querySelectorAll('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tool = btn.dataset.tool;
      closeAllSheets();
      if (tool === 'icebreaker') {
        pickRandomIcebreaker(state.iceCat);
        openSheet('icebreakerModal');
      } else if (tool === 'poll') {
        openSheet('pollModal');
      } else if (tool === 'sketch') {
        if (!sketchpad) sketchpad = new SketchpadController($('sketchCanvas'));
        openSheet('sketchModal');
      } else if (tool === 'photo') {
        $('imageFileInput').click();
      } else if (tool === 'spoiler') {
        state.spoilerArmed = !state.spoilerArmed;
        updateComposerFlags();
        toast(state.spoilerArmed ? 'Next message will be blurred as spoiler' : 'Spoiler blur off');
      } else if (tool === 'burn') {
        openSheet('burnModal');
      } else if (tool === 'ttt') {
        if (state.chatKind !== 'peer') {
          toast('Tic-Tac-Toe is available in 1-on-1 peer chats');
          return;
        }
        sendRichMessage({
          kind: 'ttt',
          text: 'Tic-Tac-Toe game',
          ttt: { board: Array(9).fill(null), turn: 'X', winner: null, winLine: null, draw: false },
        });
      } else if (tool === 'breathe') {
        if (state.chatKind !== 'peer') {
          startBreatheSync(false);
          return;
        }
        startBreatheSync(true);
      }
    });
  });
  $('btnStopBreathe').addEventListener('click', () => stopBreatheSync(state.chatKind === 'peer'));

  // Safe Photo (EXIF-stripped)
  $('imageFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const dataUrl = await sanitizeAndCompressImage(file);
      await sendRichMessage({ kind: 'photo', mediaData: dataUrl, text: '' });
      toast('Photo compressed & EXIF metadata stripped');
    } catch (err) {
      toast(err.message || 'Could not send photo', true);
    }
  });

  // Voice clip recording
  $('btnVoiceStart').addEventListener('click', async () => {
    if (!state.chatActive) return;
    if (state.chatKind === 'room') {
      toast('Voice clips are available in 1-on-1 E2EE chats for privacy');
      return;
    }
    try {
      await voice.start();
      $('composerRow').classList.add('hidden');
      $('voiceBar').classList.remove('hidden');
      state.voiceSec = 0;
      $('voiceTimer').textContent = '0:00';
      state.voiceTimer = setInterval(async () => {
        state.voiceSec += 1;
        $('voiceTimer').textContent = formatElapsed(state.voiceSec);
        if (state.voiceSec >= 15) {
          $('btnSendVoice').click();
        }
      }, 1000);
    } catch (err) {
      toast(err.message || 'Microphone access denied', true);
    }
  });
  $('btnCancelVoice').addEventListener('click', () => {
    voice.cancel();
    stopVoiceTimer();
    $('voiceBar').classList.add('hidden');
    $('composerRow').classList.remove('hidden');
  });
  $('btnSendVoice').addEventListener('click', async () => {
    stopVoiceTimer();
    $('voiceBar').classList.add('hidden');
    $('composerRow').classList.remove('hidden');
    try {
      const clip = await voice.stopAndEncode();
      await sendRichMessage({ kind: 'voice', mediaData: clip.dataUrl, durationSec: clip.durationSec, text: '' });
    } catch (err) {
      toast(err.message || 'Voice note too large', true);
    }
  });

  // Burn timer selector
  document.querySelectorAll('#burnChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#burnChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.burnSec = Number(chip.dataset.burn) || 0;
      updateComposerFlags();
      closeAllSheets();
      toast(state.burnSec ? `Disappearing timer: ${state.burnSec}s` : 'Disappearing timer off');
    });
  });
  $('btnClearBurn').addEventListener('click', () => {
    state.burnSec = 0;
    document.querySelectorAll('#burnChips .chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.burn === '0');
    });
    updateComposerFlags();
  });
  $('btnClearSpoiler').addEventListener('click', () => {
    state.spoilerArmed = false;
    updateComposerFlags();
  });

  // Icebreaker modal
  document.querySelectorAll('#icebreakerCats .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#icebreakerCats .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.iceCat = chip.dataset.cat;
      pickRandomIcebreaker(state.iceCat);
    });
  });
  $('btnShuffleIce').addEventListener('click', () => pickRandomIcebreaker(state.iceCat));
  $('btnSendIce').addEventListener('click', async () => {
    if (!state.iceText) return;
    closeAllSheets();
    await sendRichMessage({ kind: 'icebreaker', text: state.iceText });
  });

  // Poll modal
  $('btnSendPoll').addEventListener('click', async () => {
    const q = $('pollQuestion').value.trim();
    const opts = Array.from(document.querySelectorAll('.poll-opt'))
      .map((el) => el.value.trim())
      .filter(Boolean);
    if (!q || opts.length < 2) {
      toast('Enter a question and at least 2 options', true);
      return;
    }
    $('pollQuestion').value = '';
    document.querySelectorAll('.poll-opt').forEach((el) => { el.value = ''; });
    closeAllSheets();
    await sendRichMessage({
      kind: 'poll',
      text: q,
      poll: { question: q, options: opts, votes: {} },
    });
  });

  // Sketchpad controls
  document.querySelectorAll('#sketchColors .swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      document.querySelectorAll('#sketchColors .swatch').forEach((s) => s.classList.remove('active'));
      sw.classList.add('active');
      if (sketchpad) sketchpad.color = sw.dataset.color;
    });
  });
  $('sketchSize').addEventListener('input', (e) => {
    if (sketchpad) sketchpad.size = Number(e.target.value);
  });
  $('btnSketchUndo').addEventListener('click', () => sketchpad?.undo());
  $('btnSketchClear').addEventListener('click', () => sketchpad?.clear());
  $('btnSketchSend').addEventListener('click', async () => {
    if (!sketchpad) return;
    const dataUrl = sketchpad.toCompressedDataUrl();
    sketchpad.clear(false);
    closeAllSheets();
    await sendRichMessage({ kind: 'sketch', mediaData: dataUrl, text: '' });
  });

  // Call controls (Voice & Video with explicit consent + real hardware check)
  $('btnCallVoice').addEventListener('click', () => callMgr.startCall('audio'));
  $('btnCallVideo').addEventListener('click', () => callMgr.startCall('video'));
  $('btnCallAccept').addEventListener('click', () => callMgr.acceptIncoming());
  $('btnCallDecline').addEventListener('click', () => callMgr.declineIncoming());
  $('btnCallEnd').addEventListener('click', () => {
    if (callMgr.state === 'calling') callMgr.cancelOutgoing();
    else callMgr.endCall('ended');
  });
  $('btnCallMute').addEventListener('click', () => {
    const muted = callMgr.toggleMute();
    $('btnCallMute').classList.toggle('off', muted);
    $('btnCallMute').textContent = muted ? '🔇' : '🎤';
  });
  $('btnCallCam').addEventListener('click', () => {
    const off = callMgr.toggleCamera();
    $('btnCallCam').classList.toggle('off', off);
    $('btnCallCam').textContent = off ? '🚫' : '📷';
  });
  $('btnCallFlip').addEventListener('click', async () => {
    try {
      await callMgr.switchCamera();
      toast('Switched physical camera');
    } catch (err) {
      toast(err.message || 'Could not switch camera', true);
    }
  });
  $('btnCallMinimize').addEventListener('click', () => {
    $('callStage').classList.toggle('minimized');
  });

  // Settings & Safety Center
  $('btnSettings').addEventListener('click', () => openSheet('settingsModal'));
  $('btnSafetyGuide').addEventListener('click', () => openSheet('safetyModal'));
  $('btnInsights').addEventListener('click', () => {
    ingestCurrentChatIfReady();
    renderInsightsModal();
    openSheet('insightsModal');
  });
  $('btnResetMl').addEventListener('click', () => {
    ml.reset();
    renderInsightsModal();
    syncProfile();
    toast('Local ML model reset');
  });
  $('btnVibeGood').addEventListener('click', () => {
    ml.applyFeedback(true);
    socket.send({ type: 'chat_feedback', liked: true });
    $('btnVibeGood').classList.add('selected');
    $('btnVibeBad').classList.remove('selected');
    toast('Learned: matching toward this conversation style');
  });
  $('btnVibeBad').addEventListener('click', () => {
    ml.applyFeedback(false);
    socket.send({ type: 'chat_feedback', liked: false });
    $('btnVibeBad').classList.add('selected');
    $('btnVibeGood').classList.remove('selected');
    toast('Learned: adjusting away from this style');
  });
  $('btnAmbient').addEventListener('click', cycleAmbient);

  const toggleMap = [
    ['optSafeMode', 'safeMode'],
    ['optPiiGuard', 'piiGuard'],
    ['optBlurPhotos', 'blurPhotos'],
    ['optReadReceipts', 'readReceipts'],
    ['optWebRTC', 'webrtc'],
    ['optSound', 'sound'],
    ['optAutoExpand', 'autoExpand'],
  ];
  for (const [id, key] of toggleMap) {
    $(id).addEventListener('change', (e) => {
      prefs[key] = e.target.checked;
      savePrefs(prefs);
    });
  }
  $('optAmbient').addEventListener('change', (e) => {
    prefs.ambient = e.target.value;
    savePrefs(prefs);
    sound.setAmbient(prefs.ambient);
    updateAmbientLabel();
  });

  // Reaction picker
  document.querySelectorAll('#reactionPicker button').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.activeReactionMsgId) {
        sendReaction(state.activeReactionMsgId, btn.dataset.emoji);
      }
      $('reactionPicker').classList.add('hidden');
    });
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#reactionPicker') && !e.target.closest('.msg-action-btn')) {
      $('reactionPicker').classList.add('hidden');
    }
  });

  // Modal close buttons + backdrop click
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', closeAllSheets);
  });
  document.querySelectorAll('.popover-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeAllSheets();
    });
  });

  // Lightbox close
  $('btnLightboxClose').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });

  // Mark messages read when returning to tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.chatKind === 'peer' && state.chatActive && prefs.readReceipts) {
      socket.send({ type: 'msg_read' });
    }
  });
}

function cycleAmbient() {
  const order = ['off', 'rain', 'brown'];
  const next = order[(order.indexOf(prefs.ambient) + 1) % order.length];
  prefs.ambient = next;
  $('optAmbient').value = next;
  savePrefs(prefs);
  sound.setAmbient(next);
  updateAmbientLabel();
  toast(next === 'off' ? 'Ambient sound off' : `Ambient sound: ${next}`);
}

function renderInsightsModal() {
  const data = ml.getInsights();
  const body = $('insightsBody');

  const barsHtml = data.dimensions
    .map(
      (d) => `<div class="ml-bar-row">
        <span class="ml-bar-label">${d.emoji} ${escapeHtml(d.label)}</span>
        <div class="ml-bar-track"><div class="ml-bar-fill" style="width:${d.score}%"></div></div>
        <span class="ml-bar-val">${d.score}%</span>
      </div>`
    )
    .join('');

  const tagsHtml = data.suggestedTags.length
    ? data.suggestedTags
        .map((t) => `<button type="button" class="tag-suggest-btn" data-ml-tag="${escapeHtml(t)}">+ #${escapeHtml(t)}</button>`)
        .join('')
    : '<span class="field-sub">Chat a few messages to unlock personalized tag suggestions.</span>';

  const kwHtml = data.topKeywords.length
    ? data.topKeywords
        .map((k) => `<span class="member-chip">${escapeHtml(k.word)} (${k.count})</span>`)
        .join('')
    : '<span class="field-sub">No recurring keywords yet.</span>';

  body.innerHTML = `
    <div class="insights-hero">
      <div>
        <div class="insights-archetype">${escapeHtml(data.archetype)}</div>
        <div class="insights-counts">${data.chatsAnalyzed} chat${data.chatsAnalyzed === 1 ? '' : 's'} · ${data.messagesAnalyzed} message${data.messagesAnalyzed === 1 ? '' : 's'} analyzed</div>
      </div>
      <span class="mood-badge">${escapeHtml(data.sentimentLabel)}</span>
    </div>

    <div class="insights-stats-row">
      <div class="insight-stat">
        <strong>${data.avgWords}</strong>
        <span>Avg words/msg</span>
      </div>
      <div class="insight-stat">
        <strong>${data.questionPct}%</strong>
        <span>Curiosity (questions)</span>
      </div>
      <div class="insight-stat">
        <strong>${escapeHtml(data.tensionLevel.split(' ')[0])}</strong>
        <span>Tone health</span>
      </div>
    </div>

    <div>
      <div class="insights-section-title">8-Dimension Interest & Style Vector</div>
      <div class="ml-bars">${barsHtml}</div>
    </div>

    <div>
      <div class="insights-section-title">ML-Suggested Match Tags (tap to add)</div>
      <div class="insights-tags">${tagsHtml}</div>
    </div>

    <div>
      <div class="insights-section-title">Top Local Keywords</div>
      <div class="insights-tags">${kwHtml}</div>
    </div>

    <label class="toggle-row">
      <div>
        <strong>Share anonymous style vector</strong>
        <span>Sends only 8 rounded numbers (never raw text) to improve matching.</span>
      </div>
      <input type="checkbox" id="optMlEnabled" ${data.enabled ? 'checked' : ''} />
    </label>

    <p class="insights-privacy-note">
      All analysis runs 100% inside your browser using a lightweight classical ML model. No chat logs ever leave your device.
    </p>`;

  body.querySelectorAll('[data-ml-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      addTag(btn.dataset.mlTag);
      toast(`Added #${btn.dataset.mlTag} to match tags`);
    });
  });

  const opt = $('optMlEnabled');
  if (opt) {
    opt.addEventListener('change', (e) => {
      ml.setEnabled(e.target.checked);
      syncProfile();
      toast(e.target.checked ? 'Smart ML vector matching enabled' : 'Smart ML vector matching paused');
    });
  }
}

function applyMoodAura(el, mood) {
  if (!el) return;
  el.className = el.className.replace(/\baura-\S+/g, '').trim();
  if (mood) el.classList.add(`aura-${mood}`);
}

const TTT_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

function checkTttWinner(board) {
  for (const line of TTT_LINES) {
    const [a, b, c] = line;
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], winLine: line };
    }
  }
  return null;
}

async function playTttCell(msgId, cell) {
  const msg = state.messagesById.get(msgId);
  if (!msg || !msg.ttt || state.chatKind !== 'peer') return;
  const myMark = msg.isSelf ? 'X' : 'O';
  if (msg.ttt.turn !== myMark || msg.ttt.board[cell] || msg.ttt.winner || msg.ttt.draw) return;
  applyTttMoveLocal(msgId, cell, myMark);
  await sendPeerEvent('game_move', { id: msgId, cell, mark: myMark });
}

function applyTttMoveLocal(msgId, cell, mark) {
  const msg = state.messagesById.get(msgId);
  if (!msg || !msg.ttt || msg.ttt.board[cell] || msg.ttt.winner) return;
  msg.ttt.board[cell] = mark;
  const res = checkTttWinner(msg.ttt.board);
  if (res) {
    msg.ttt.winner = res.winner;
    msg.ttt.winLine = res.winLine;
  } else if (msg.ttt.board.every(Boolean)) {
    msg.ttt.draw = true;
  } else {
    msg.ttt.turn = mark === 'X' ? 'O' : 'X';
  }
  rerenderMessage(msgId);
}

let breatheTimer = null;
function startBreatheSync(notifyPeer = false) {
  clearTimeout(breatheTimer);
  const bar = $('breatheBar');
  const orb = $('breatheOrb');
  const phaseEl = $('breathePhase');
  bar.classList.remove('hidden');

  const phases = [
    { cls: 'inhale', text: 'Breathe in slowly…', ms: 4000 },
    { cls: 'hold', text: 'Hold gently…', ms: 4000 },
    { cls: 'exhale', text: 'Breathe out…', ms: 6000 },
  ];
  let idx = 0;

  const runPhase = () => {
    const p = phases[idx];
    orb.className = `breathe-orb ${p.cls}`;
    phaseEl.textContent = p.text;
    idx = (idx + 1) % phases.length;
    breatheTimer = setTimeout(runPhase, p.ms);
  };
  runPhase();

  if (notifyPeer && state.chatKind === 'peer' && state.chatActive) {
    sendPeerEvent('breathe_sync', { active: true });
    toast('Started synchronized calm breathing with peer');
  }
}

function stopBreatheSync(notifyPeer = false) {
  clearTimeout(breatheTimer);
  breatheTimer = null;
  $('breatheBar')?.classList.add('hidden');
  if (notifyPeer && state.chatKind === 'peer' && state.chatActive) {
    sendPeerEvent('breathe_sync', { active: false });
  }
}

function handleCallStateChange(callState, info) {
  const isVideo = info.mediaType === 'video';
  const incomingBar = $('incomingCallBar');
  const stage = $('callStage');
  const videoGrid = $('callVideoGrid');
  const liveDot = $('callLiveDot');

  if (callState === 'idle') {
    clearInterval(state.callTimer);
    state.callTimer = null;
    state.callSec = 0;
    incomingBar.classList.add('hidden');
    stage.classList.add('hidden');
    stage.classList.remove('minimized');
    videoGrid.classList.add('hidden');
    liveDot.classList.remove('active');
    $('localVideo').srcObject = null;
    $('remoteVideo').srcObject = null;
    $('remoteAudio').srcObject = null;
    $('btnCallMute').classList.remove('off');
    $('btnCallMute').textContent = '🎤';
    $('btnCallCam').classList.remove('off');
    $('btnCallCam').textContent = '📷';
    $('btnCallVoice').disabled = false;
    $('btnCallVideo').disabled = false;
    return;
  }

  if (callState === 'ringing') {
    $('incomingCallTitle').textContent = isVideo
      ? `Incoming Video Call from ${state.peer?.alias || 'Peer'}`
      : `Incoming Voice Call from ${state.peer?.alias || 'Peer'}`;
    incomingBar.classList.remove('hidden');
    stage.classList.add('hidden');
    if (prefs.sound) sound.playMatch();
    return;
  }

  incomingBar.classList.add('hidden');
  stage.classList.remove('hidden');
  stage.dataset.mode = info.mediaType;
  videoGrid.classList.toggle('hidden', !isVideo);
  $('btnCallCam').classList.toggle('hidden', !isVideo);
  $('btnCallFlip').classList.toggle('hidden', !isVideo);
  $('btnCallMinimize').classList.toggle('hidden', !isVideo);
  $('btnCallVoice').disabled = true;
  $('btnCallVideo').disabled = true;

  if (callState === 'calling') {
    liveDot.classList.remove('active');
    $('callStatusText').textContent = isVideo
      ? `Requesting video call with ${state.peer?.alias || 'Peer'}…`
      : `Requesting voice call with ${state.peer?.alias || 'Peer'}…`;
    $('callVideoStatus').textContent = 'Waiting for peer to accept…';
    $('callTimer').textContent = 'Ringing';
  } else if (callState === 'connecting') {
    liveDot.classList.remove('active');
    $('callStatusText').textContent = 'Connecting P2P media…';
    $('callVideoStatus').textContent = 'Connecting…';
    $('callTimer').textContent = '00:00';
  } else if (callState === 'active') {
    liveDot.classList.add('active');
    $('callStatusText').textContent = isVideo ? 'Video Call · Real Cam' : 'Voice Call · Real Mic';
    $('callVideoStatus').textContent = state.peer?.alias || 'Peer';
    clearInterval(state.callTimer);
    state.callSec = 0;
    $('callTimer').textContent = '00:00';
    state.callTimer = setInterval(() => {
      state.callSec += 1;
      $('callTimer').textContent = formatElapsed(state.callSec);
    }, 1000);
  }
}

loadCallIceConfig();
init();
