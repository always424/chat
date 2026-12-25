'use strict';

const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_PAYLOAD = 256 * 1024; // 256 KB per message frame (enough for compressed images/voice)
const MAX_BUFFER_BYTES = 512 * 1024;  // Disconnect stalled sockets with huge pending writes

/**
 * Lightweight, zero-dependency RFC 6455 WebSocket connection wrapper.
 * Supports text/binary frames, fragmented messages, ping/pong, close codes,
 * strict payload caps, and backpressure checks for high concurrency.
 */
class WebSocketConnection {
  constructor(socket, id, req, options = {}) {
    this.socket = socket;
    this.id = id;
    this.req = req;
    this.remoteIp = options.remoteIp || socket.remoteAddress || 'unknown';
    this.maxPayload = options.maxPayload || MAX_FRAME_PAYLOAD;
    this.maxBuffered = options.maxBuffered || MAX_BUFFER_BYTES;

    this.closed = false;
    this.isAlive = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.fragmentLength = 0;

    this.handlers = {
      message: null,
      close: null,
      error: null,
      pong: null,
    };

    // Tune TCP socket for low-latency chat
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._cleanup(1006, 'connection closed'));
    socket.on('end', () => this._cleanup(1000, 'connection ended'));
    socket.on('error', (err) => {
      if (this.handlers.error) this.handlers.error(err);
      this._cleanup(1006, 'socket error');
    });
  }

  on(event, fn) {
    if (event in this.handlers) this.handlers[event] = fn;
    return this;
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  sendJSON(obj) {
    if (this.closed) return false;
    return this.sendText(JSON.stringify(obj));
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    if (this.bufferedAmount > this.maxBuffered) {
      // Backpressure protection: drop slow consumers instead of exhausting RAM
      this.close(1008, 'slow consumer');
      return false;
    }
    const payload = Buffer.from(text, 'utf8');
    return this._sendFrame(0x01, payload);
  }

  ping() {
    if (this.closed || this.socket.destroyed) return false;
    return this._sendFrame(0x09, Buffer.alloc(0));
  }

  pong(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false;
    const data = payload.length > 125 ? payload.subarray(0, 125) : payload;
    return this._sendFrame(0x0a, data);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.socket.destroyed && this.socket.writable) {
        const reasonBuf = Buffer.from(String(reason).slice(0, 100), 'utf8');
        const payload = Buffer.alloc(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        this._sendFrame(0x08, payload, true);
        this.socket.end();
      }
    } catch {
      // Ignore write-after-close errors
    }
    this._notifyClose(code, reason);
  }

  terminate() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      // Ignore
    }
    this._notifyClose(1006, 'terminated');
  }

  _sendFrame(opcode, payload, allowWhenClosed = false) {
    if (!allowWhenClosed && (this.closed || this.socket.destroyed || !this.socket.writable)) {
      return false;
    }
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      this._cleanup(1006, 'write failed');
      return false;
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    // Guard against unbounded frame buffering
    if (this.buffer.length + chunk.length > this.maxPayload + 65536) {
      this.close(1009, 'frame buffer overflow');
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, 'unexpected RSV bits');
        return;
      }
      // Client frames MUST be masked per RFC 6455
      if (!masked) {
        this.close(1002, 'unmasked client frame');
        return;
      }

      let offset = 2;
      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayload)) {
          this.close(1009, 'payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      // Control frames must have payload <= 125 and cannot be fragmented
      if (opcode >= 0x08 && (payloadLen > 125 || !fin)) {
        this.close(1002, 'invalid control frame');
        return;
      }

      if (payloadLen > this.maxPayload) {
        this.close(1009, 'payload too large');
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this.buffer.length < frameTotal) return;

      const maskKey = this.buffer.subarray(offset, offset + 4);
      const maskedPayload = this.buffer.subarray(offset + 4, frameTotal);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      this.buffer = this.buffer.subarray(frameTotal);
      this._handleFrame(fin, opcode, payload);
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === 0x08) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this.close(code, reason);
      return;
    }
    if (opcode === 0x09) {
      this.isAlive = true;
      this.pong(payload);
      return;
    }
    if (opcode === 0x0a) {
      this.isAlive = true;
      if (this.handlers.pong) this.handlers.pong();
      return;
    }

    if (opcode === 0x01 || opcode === 0x02) {
      if (fin && this.fragments.length === 0) {
        this._deliverMessage(opcode, payload);
      } else {
        if (this.fragments.length > 0) {
          this.close(1002, 'unexpected new data frame');
          return;
        }
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentLength = payload.length;
      }
      return;
    }

    if (opcode === 0x00) {
      if (this.fragments.length === 0) {
        this.close(1002, 'unexpected continuation frame');
        return;
      }
      this.fragmentLength += payload.length;
      if (this.fragmentLength > this.maxPayload) {
        this.close(1009, 'fragmented payload too large');
        return;
      }
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments, this.fragmentLength);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentLength = 0;
        this.fragmentOpcode = 0;
        this._deliverMessage(op, full);
      }
      return;
    }

    this.close(1002, 'unsupported opcode');
  }

  _deliverMessage(opcode, payload) {
    this.isAlive = true;
    if (opcode === 0x01 && this.handlers.message) {
      const text = payload.toString('utf8');
      this.handlers.message(text);
    } else if (opcode === 0x02) {
      // Binary frames not expected in JSON signaling protocol
      this.close(1003, 'binary not supported');
    }
  }

  _cleanup(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._notifyClose(code, reason);
  }

  _notifyClose(code, reason) {
    if (this._closeNotified) return;
    this._closeNotified = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    if (this.handlers.close) this.handlers.close(code, reason);
  }
}

/**
 * Perform HTTP -> WebSocket upgrade handshake.
 * Returns a WebSocketConnection instance or null if invalid request.
 */
function acceptWebSocketUpgrade(req, socket, options = {}) {
  const upgradeHeader = (req.headers['upgrade'] || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];

  if (upgradeHeader !== 'websocket' || !key || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  // Optional same-origin check when Origin header is present
  if (options.validateOrigin && req.headers.origin) {
    if (!options.validateOrigin(req.headers.origin, req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return null;
    }
  }

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ];

  socket.write(responseHeaders.join('\r\n'));
  const id = crypto.randomBytes(12).toString('base64url');
  return new WebSocketConnection(socket, id, req, options);
}

module.exports = {
  WebSocketConnection,
  acceptWebSocketUpgrade,
  MAX_FRAME_PAYLOAD,
};
