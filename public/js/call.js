/**
 * VeilChat Voice & Video Call Manager (`public/js/call.js`)
 *
 * - Consent-first: calls NEVER transmit media until the peer explicitly accepts.
 * - Real-hardware enforcement: blocks 3rd-party virtual cameras & virtual mics
 *   (OBS Virtual Camera, Snap Camera, ManyCam, DroidCam, Iriun, EpocCam,
 *   NVIDIA Broadcast, VB-Audio, VoiceMeeter, BlackHole, Loopback, etc.).
 * - Smooth WebRTC audio/video with echo cancellation, camera switching across
 *   real physical cameras only, and clean teardown.
 */

const VIRTUAL_CAM_PATTERNS = [
  /\bobs\b/i,
  /obs[-\s]?virtual/i,
  /virtual\s*cam(era)?/i,
  /\bvcam\b/i,
  /snap\s*cam(era)?/i,
  /manycam/i,
  /xsplit/i,
  /camtwist/i,
  /epoccam/i,
  /iriun/i,
  /droidcam/i,
  /\bndi\b/i,
  /streamlabs/i,
  /\bmmhmm\b/i,
  /reincubate/i,
  /\bcamo\b/i,
  /splitcam/i,
  /youcam/i,
  /altercam/i,
  /chromacam/i,
  /e2esoft/i,
  /ivcam/i,
  /vdo\.ninja/i,
  /nvidia\s*broadcast/i,
  /logi\s*capture/i,
  /v4l2loopback/i,
  /screen[-\s]?capture/i,
  /\b(fake|dummy|virtualbox|vmware|qemu)\b/i,
];

const VIRTUAL_MIC_PATTERNS = [
  /vb[-\s]?audio/i,
  /voicemeeter/i,
  /virtual\s*(audio|mic|microphone|cable|input)/i,
  /\bvac\b/i,
  /blackhole/i,
  /soundflower/i,
  /loopback/i,
  /\bobs\b/i,
  /streamlabs/i,
  /\bndi\b/i,
  /nvidia\s*broadcast/i,
  /\bkrisp\b/i,
  /droidcam/i,
  /iriun/i,
  /wo\s*mic/i,
  /stereo\s*mix/i,
  /what\s*u\s*hear/i,
  /wave\s*out/i,
  /\b(fake|dummy)\b/i,
];

export function isVirtualDeviceLabel(label, kind) {
  const s = String(label || '').trim();
  if (!s) return false;
  const patterns = kind === 'videoinput' ? VIRTUAL_CAM_PATTERNS : VIRTUAL_MIC_PATTERNS;
  return patterns.some((re) => re.test(s));
}

const ICE_SERVERS = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
  iceCandidatePoolSize: 2,
};

export class CallManager {
  constructor({ sendSignal, onStateChange, onRemoteStream, onLocalStream, onError }) {
    this.sendSignal = sendSignal;
    this.onStateChange = onStateChange;
    this.onRemoteStream = onRemoteStream;
    this.onLocalStream = onLocalStream;
    this.onError = onError;

    this.state = 'idle'; // idle | calling | ringing | connecting | active
    this.callId = null;
    this.mediaType = 'audio'; // audio | video
    this.isInitiator = false;
    this.localStream = null;
    this.remoteStream = null;
    this.pc = null;
    this.ringTimer = null;
    this.muted = false;
    this.cameraOff = false;
    this.currentVideoDeviceId = null;
    this.pendingIce = [];

    this._onDeviceChange = () => this._verifyActiveTracks();
  }

  /**
   * Enumerates devices and returns only real physical devices for the requested kind.
   */
  async getRealDevices(kind) {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === kind && !isVirtualDeviceLabel(d.label, kind));
  }

  /**
   * Acquires media strictly from real physical hardware.
   * Blocks any 3rd-party virtual camera or virtual microphone.
   */
  async acquireRealMedia(wantVideo, preferredVideoDeviceId = null) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Calls require a modern browser with camera/mic support (HTTPS or localhost).');
    }

    // Check pre-known device labels first so we skip virtual devices up front
    const realMics = await this.getRealDevices('audioinput');
    const allDevices = await navigator.mediaDevices.enumerateDevices();
    const knownMics = allDevices.filter((d) => d.kind === 'audioinput' && d.label);
    if (knownMics.length > 0 && realMics.length === 0) {
      throw new Error('Only virtual microphones detected. Real physical microphone required.');
    }

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    if (realMics.length > 0 && realMics[0].deviceId && realMics[0].label) {
      audioConstraints.deviceId = { exact: realMics[0].deviceId };
    }

    let videoConstraints = false;
    if (wantVideo) {
      const realCams = await this.getRealDevices('videoinput');
      const knownCams = allDevices.filter((d) => d.kind === 'videoinput' && d.label);
      if (knownCams.length > 0 && realCams.length === 0) {
        throw new Error('Only 3rd-party/virtual cameras (e.g. OBS) detected. Real physical camera required.');
      }
      videoConstraints = {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 30, max: 30 },
      };
      if (preferredVideoDeviceId) {
        videoConstraints.deviceId = { exact: preferredVideoDeviceId };
      } else if (realCams.length > 0 && realCams[0].deviceId && realCams[0].label) {
        videoConstraints.deviceId = { exact: realCams[0].deviceId };
      } else {
        videoConstraints.facingMode = 'user';
      }
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints,
      });
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        throw new Error('Microphone/camera permission denied.');
      }
      if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        throw new Error(wantVideo ? 'No physical camera or microphone found.' : 'No physical microphone found.');
      }
      throw new Error(err.message || 'Could not access camera or microphone.');
    }

    // Strict post-acquisition hardware verification
    try {
      this._validateStreamHardware(stream, wantVideo);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      throw err;
    }

    return stream;
  }

  _validateStreamHardware(stream, wantVideo) {
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      throw new Error('No microphone track available.');
    }
    for (const track of audioTracks) {
      if (isVirtualDeviceLabel(track.label, 'audioinput')) {
        throw new Error(`3rd-party virtual microphone blocked (${track.label}). Only real microphones are allowed.`);
      }
    }

    if (wantVideo) {
      const videoTracks = stream.getVideoTracks();
      if (videoTracks.length === 0) {
        throw new Error('No camera track available.');
      }
      for (const track of videoTracks) {
        if (isVirtualDeviceLabel(track.label, 'videoinput')) {
          throw new Error(`3rd-party virtual camera blocked (${track.label}). Only real cameras are allowed.`);
        }
        const settings = track.getSettings ? track.getSettings() : {};
        if (settings.width && settings.height && (settings.width < 100 || settings.height < 80)) {
          throw new Error('Invalid camera resolution detected.');
        }
        this.currentVideoDeviceId = settings.deviceId || null;
      }
    }
  }

  _verifyActiveTracks() {
    if (!this.localStream) return;
    try {
      this._validateStreamHardware(this.localStream, this.mediaType === 'video');
    } catch (err) {
      this.onError?.(err.message);
      this.endCall('hardware_blocked');
    }
  }

  /**
   * Step 1 (Caller): Verify real hardware first, then send call request.
   */
  async startCall(mediaType = 'audio') {
    if (this.state !== 'idle') return false;
    this.mediaType = mediaType === 'video' ? 'video' : 'audio';
    this.isInitiator = true;
    this.callId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.muted = false;
    this.cameraOff = false;

    try {
      this.localStream = await this.acquireRealMedia(this.mediaType === 'video');
    } catch (err) {
      this.callId = null;
      this.onError?.(err.message);
      return false;
    }

    this._setState('calling');
    this.onLocalStream?.(this.localStream, this.mediaType);

    this.sendSignal({
      kind: 'request',
      media: this.mediaType,
      callId: this.callId,
    });

    clearTimeout(this.ringTimer);
    this.ringTimer = setTimeout(() => {
      if (this.state === 'calling') {
        this.sendSignal({ kind: 'cancel', callId: this.callId });
        this.onError?.('No answer from peer.');
        this.cleanup();
      }
    }, 35000);

    return true;
  }

  /**
   * Step 2 (Callee): Accept incoming call request, verify real hardware, start WebRTC.
   */
  async acceptIncoming() {
    if (this.state !== 'ringing' || !this.callId) return false;
    clearTimeout(this.ringTimer);

    try {
      this.localStream = await this.acquireRealMedia(this.mediaType === 'video');
    } catch (err) {
      this.sendSignal({ kind: 'decline', callId: this.callId, reason: 'hardware_blocked' });
      this.onError?.(err.message);
      this.cleanup();
      return false;
    }

    this._setState('connecting');
    this.onLocalStream?.(this.localStream, this.mediaType);
    this._createPeerConnection();
    this.sendSignal({ kind: 'accept', callId: this.callId, media: this.mediaType });
    return true;
  }

  declineIncoming() {
    if (this.state !== 'ringing' || !this.callId) return;
    this.sendSignal({ kind: 'decline', callId: this.callId, reason: 'declined' });
    this.cleanup();
  }

  cancelOutgoing() {
    if (this.state !== 'calling' || !this.callId) return;
    this.sendSignal({ kind: 'cancel', callId: this.callId });
    this.cleanup();
  }

  endCall(reason = 'ended') {
    if (this.state === 'idle') return;
    if (this.callId) {
      this.sendSignal({ kind: 'hangup', callId: this.callId, reason });
    }
    this.cleanup();
  }

  async handleSignal(sig) {
    if (!sig || typeof sig !== 'object') return;

    if (sig.kind === 'request') {
      if (this.state !== 'idle') {
        this.sendSignal({ kind: 'decline', callId: sig.callId, reason: 'busy' });
        return;
      }
      this.callId = sig.callId;
      this.mediaType = sig.media === 'video' ? 'video' : 'audio';
      this.isInitiator = false;
      this.muted = false;
      this.cameraOff = false;
      this._setState('ringing');
      clearTimeout(this.ringTimer);
      this.ringTimer = setTimeout(() => {
        if (this.state === 'ringing') this.cleanup();
      }, 36000);
      return;
    }

    if (sig.callId && this.callId && sig.callId !== this.callId) return;

    if (sig.kind === 'accept' && this.state === 'calling') {
      clearTimeout(this.ringTimer);
      this._setState('connecting');
      this._createPeerConnection();
      try {
        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        this.sendSignal({ kind: 'offer', callId: this.callId, sdp: this.pc.localDescription });
      } catch {
        this.onError?.('Could not start call negotiation.');
        this.endCall('failed');
      }
      return;
    }

    if (sig.kind === 'decline') {
      const msg =
        sig.reason === 'busy' ? 'Peer is busy.'
        : sig.reason === 'hardware_blocked' ? 'Peer could not join (real camera/mic check failed).'
        : 'Call declined.';
      this.onError?.(msg);
      this.cleanup();
      return;
    }

    if (sig.kind === 'cancel' || sig.kind === 'hangup') {
      this.cleanup();
      return;
    }

    if (!this.pc) return;

    if (sig.kind === 'offer' && sig.sdp) {
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        await this._flushPendingIce();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sendSignal({ kind: 'answer', callId: this.callId, sdp: this.pc.localDescription });
      } catch {
        this.endCall('failed');
      }
    } else if (sig.kind === 'answer' && sig.sdp) {
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        await this._flushPendingIce();
      } catch {
        this.endCall('failed');
      }
    } else if (sig.kind === 'ice' && sig.candidate) {
      try {
        if (this.pc.remoteDescription) {
          await this.pc.addIceCandidate(new RTCIceCandidate(sig.candidate));
        } else {
          this.pendingIce.push(sig.candidate);
        }
      } catch {
        // Ignore transient ICE candidate mismatch
      }
    }
  }

  async _flushPendingIce() {
    while (this.pendingIce.length > 0 && this.pc?.remoteDescription) {
      const cand = this.pendingIce.shift();
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {}
    }
  }

  _createPeerConnection() {
    if (this.pc) {
      try { this.pc.close(); } catch {}
    }
    this.pc = new RTCPeerConnection(ICE_SERVERS);
    this.remoteStream = new MediaStream();
    this.pendingIce = [];

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        this.pc.addTrack(track, this.localStream);
      }
    }

    navigator.mediaDevices?.addEventListener?.('devicechange', this._onDeviceChange);

    this.pc.ontrack = (e) => {
      if (e.streams && e.streams[0]) {
        this.remoteStream = e.streams[0];
      } else if (e.track) {
        this.remoteStream.addTrack(e.track);
      }
      this.onRemoteStream?.(this.remoteStream, this.mediaType);
      if (this.state === 'connecting') {
        this._setState('active');
      }
    };

    this.pc.onicecandidate = (e) => {
      if (e.candidate && this.callId) {
        this.sendSignal({ kind: 'ice', callId: this.callId, candidate: e.candidate });
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (!this.pc) return;
      const ice = this.pc.iceConnectionState;
      if (ice === 'connected' || ice === 'completed') {
        if (this.state === 'connecting') this._setState('active');
      } else if (ice === 'failed') {
        this.onError?.('P2P media connection failed (firewall/NAT blocked direct link).');
        this.cleanup();
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      const st = this.pc.connectionState;
      if (st === 'connected') {
        if (this.state === 'connecting') this._setState('active');
      } else if (st === 'failed' || st === 'closed') {
        this.onError?.('Call connection dropped.');
        this.cleanup();
      }
    };
  }

  toggleMute() {
    if (!this.localStream) return false;
    this.muted = !this.muted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
    return this.muted;
  }

  toggleCamera() {
    if (!this.localStream || this.mediaType !== 'video') return false;
    this.cameraOff = !this.cameraOff;
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = !this.cameraOff;
    }
    return this.cameraOff;
  }

  async switchCamera() {
    if (!this.localStream || this.mediaType !== 'video' || !this.pc) return false;
    const realCams = await this.getRealDevices('videoinput');
    if (realCams.length < 2) {
      throw new Error('Only one real physical camera available.');
    }
    const currentIdx = realCams.findIndex((c) => c.deviceId === this.currentVideoDeviceId);
    const nextCam = realCams[(currentIdx + 1) % realCams.length];

    const newStream = await this.acquireRealMedia(true, nextCam.deviceId);
    const newVideoTrack = newStream.getVideoTracks()[0];
    // Stop extra audio track acquired from helper call
    newStream.getAudioTracks().forEach((t) => t.stop());

    const sender = this.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) {
      await sender.replaceTrack(newVideoTrack);
    }

    const oldVideo = this.localStream.getVideoTracks()[0];
    if (oldVideo) {
      this.localStream.removeTrack(oldVideo);
      oldVideo.stop();
    }
    this.localStream.addTrack(newVideoTrack);
    this.currentVideoDeviceId = nextCam.deviceId;
    this.onLocalStream?.(this.localStream, this.mediaType);
    return true;
  }

  _setState(next) {
    this.state = next;
    this.onStateChange?.(next, {
      mediaType: this.mediaType,
      callId: this.callId,
    });
  }

  cleanup() {
    clearTimeout(this.ringTimer);
    this.ringTimer = null;
    navigator.mediaDevices?.removeEventListener?.('devicechange', this._onDeviceChange);

    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    if (this.remoteStream) {
      this.remoteStream.getTracks().forEach((t) => t.stop());
      this.remoteStream = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }

    this.callId = null;
    this.pendingIce = [];
    this.muted = false;
    this.cameraOff = false;
    this.currentVideoDeviceId = null;
    this._setState('idle');
  }
}
