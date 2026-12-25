const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

/**
 * Optional Direct Peer-to-Peer DataChannel upgrade signaled over the WebSocket relay.
 * If NAT/firewall blocks direct P2P, chat smoothly continues over E2EE WebSocket relay.
 */
export class PeerDirectChannel {
  constructor({ sendSignal, onOpen, onClose, onData }) {
    this.sendSignal = sendSignal;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onData = onData;
    this.pc = null;
    this.dc = null;
    this.isOpen = false;
  }

  async start(isInitiator) {
    this.close();
    if (typeof RTCPeerConnection === 'undefined') return;

    try {
      this.pc = new RTCPeerConnection(ICE_CONFIG);
      this.pc.onicecandidate = (e) => {
        if (e.candidate) {
          this.sendSignal({ kind: 'ice', candidate: e.candidate });
        }
      };
      this.pc.onconnectionstatechange = () => {
        if (!this.pc) return;
        if (['disconnected', 'failed', 'closed'].includes(this.pc.connectionState)) {
          this._markClosed();
        }
      };

      if (isInitiator) {
        this.dc = this.pc.createDataChannel('veilchat-p2p', { ordered: true });
        this._bindChannel(this.dc);
        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.sendSignal({ kind: 'offer', sdp: this.pc.localDescription });
      } else {
        this.pc.ondatachannel = (e) => {
          this.dc = e.channel;
          this._bindChannel(this.dc);
        };
      }
    } catch {
      this.close();
    }
  }

  async handleSignal(signal) {
    if (!signal || !this.pc) return;
    try {
      if (signal.kind === 'offer' && signal.sdp) {
        await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sendSignal({ kind: 'answer', sdp: this.pc.localDescription });
      } else if (signal.kind === 'answer' && signal.sdp) {
        await this.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      } else if (signal.kind === 'ice' && signal.candidate) {
        await this.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      }
    } catch {
      // Non-fatal: WebSocket E2EE relay remains active
    }
  }

  sendJSON(obj) {
    if (this.isOpen && this.dc && this.dc.readyState === 'open') {
      try {
        this.dc.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  _bindChannel(dc) {
    dc.onopen = () => {
      this.isOpen = true;
      if (this.onOpen) this.onOpen();
    };
    dc.onclose = () => this._markClosed();
    dc.onerror = () => this._markClosed();
    dc.onmessage = (e) => {
      try {
        const parsed = JSON.parse(e.data);
        if (this.onData) this.onData(parsed);
      } catch {
        // Ignore malformed
      }
    };
  }

  _markClosed() {
    if (this.isOpen) {
      this.isOpen = false;
      if (this.onClose) this.onClose();
    }
  }

  close() {
    this._markClosed();
    if (this.dc) {
      try { this.dc.close(); } catch {}
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
  }
}
