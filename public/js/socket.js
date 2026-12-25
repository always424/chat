/**
 * Resilient WebSocket client with automatic reconnection and exponential backoff.
 */
export class ChatSocket {
  constructor(onMessage, onStatus) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.ws = null;
    this.closedManually = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
  }

  connect() {
    this.closedManually = false;
    clearTimeout(this.reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws`;

    this.onStatus('connecting');
    try {
      this.ws = new WebSocket(url);
    } catch {
      this._scheduleReconnect();
      return;
    }

    this.ws.addEventListener('open', () => {
      this.reconnectAttempts = 0;
      this.onStatus('connected');
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        this.send({ type: 'ping' });
      }, 20000);
    });

    this.ws.addEventListener('message', (event) => {
      try {
        const data = JSON.parse(event.data);
        this.onMessage(data);
      } catch {
        // Ignore malformed messages
      }
    });

    this.ws.addEventListener('close', () => {
      clearInterval(this.pingTimer);
      if (this.closedManually) {
        this.onStatus('offline');
        return;
      }
      this.onStatus('offline');
      this._scheduleReconnect();
    });

    this.ws.addEventListener('error', () => {
      // Close event handles reconnect
    });
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  disconnect() {
    this.closedManually = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.ws) {
      try {
        this.ws.close(1000, 'user exit');
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  _scheduleReconnect() {
    if (this.closedManually) return;
    const delay = Math.min(10000, 600 * Math.pow(1.6, this.reconnectAttempts++));
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
