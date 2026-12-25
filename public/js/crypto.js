const FINGERPRINT_EMOJIS = [
  '🔐', '🌿', '🦊', '🌊', '🌙', '⭐', '🍃', '🧭',
  '🕊️', '🔥', '❄️', '🎵', '🦋', '🌸', '🍀', '🏔️',
  '💎', '🌈', '🦉', '🌊', '☀️', '🌵', '🐚', '🎯',
  '🧩', '🪐', '🦢', '🌻', '⚡', '🎈', '🫧', '🪄',
];

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Ephemeral End-to-End Encryption manager using Web Crypto API.
 * Negotiates ECDH P-256 keypairs and derives a shared AES-256-GCM key.
 * Falls back gracefully with a clear flag if Web Crypto is unavailable (e.g. non-HTTPS LAN IP).
 */
export class E2EESession {
  constructor() {
    this.supported = Boolean(window.crypto && window.crypto.subtle);
    this.reset();
  }

  reset() {
    this.keyPair = null;
    this.sharedKey = null;
    this.ready = false;
    this.fingerprintEmojis = '';
    this.fingerprintHex = '';
    this.localPublicJwk = null;
    this.remotePublicJwk = null;
    this.mode = this.supported ? 'negotiating' : 'fallback';
  }

  async init() {
    this.reset();
    if (!this.supported) {
      return { supported: false, publicKey: null };
    }
    try {
      this.keyPair = await window.crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey', 'deriveBits']
      );
      this.localPublicJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.publicKey);
      return { supported: true, publicKey: this.localPublicJwk };
    } catch {
      this.supported = false;
      this.mode = 'fallback';
      return { supported: false, publicKey: null };
    }
  }

  async deriveShared(peerPublicJwk) {
    if (!this.supported || !this.keyPair || !peerPublicJwk) {
      this.mode = 'fallback';
      this.ready = true;
      return false;
    }

    try {
      this.remotePublicJwk = peerPublicJwk;
      const peerKey = await window.crypto.subtle.importKey(
        'jwk',
        peerPublicJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );

      this.sharedKey = await window.crypto.subtle.deriveKey(
        { name: 'ECDH', public: peerKey },
        this.keyPair.privateKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );

      // Build deterministic mutual verification fingerprint from sorted public keys
      const a = `${this.localPublicJwk.x}.${this.localPublicJwk.y}`;
      const b = `${peerPublicJwk.x}.${peerPublicJwk.y}`;
      const canonical = [a, b].sort().join('|');
      const digestBuf = await window.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(canonical)
      );
      const digest = new Uint8Array(digestBuf);
      const emojis = [];
      for (let i = 0; i < 4; i++) {
        emojis.push(FINGERPRINT_EMOJIS[digest[i] % FINGERPRINT_EMOJIS.length]);
      }
      this.fingerprintEmojis = emojis.join(' ');
      this.fingerprintHex = Array.from(digest.slice(4, 12))
        .map((n) => n.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase()
        .match(/.{1,4}/g)
        .join(' · ');

      this.mode = 'e2ee';
      this.ready = true;
      return true;
    } catch {
      this.mode = 'fallback';
      this.ready = true;
      return false;
    }
  }

  async encryptJSON(obj) {
    if (this.mode !== 'e2ee' || !this.sharedKey) {
      return { encrypted: false, plainPayload: obj };
    }
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(JSON.stringify(obj));
    const cipherBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      this.sharedKey,
      encoded
    );
    return {
      encrypted: true,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    };
  }

  async decryptEnvelope(envelope) {
    if (!envelope.encrypted && envelope.plainPayload) {
      return envelope.plainPayload;
    }
    if (!this.sharedKey || !envelope.iv || !envelope.ciphertext) {
      throw new Error('Missing key or ciphertext');
    }
    const iv = base64ToBytes(envelope.iv);
    const ciphertext = base64ToBytes(envelope.ciphertext);
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      this.sharedKey,
      ciphertext
    );
    const text = new TextDecoder().decode(plainBuf);
    return JSON.parse(text);
  }
}
