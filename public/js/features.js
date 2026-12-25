/**
 * Client-side interactive helpers:
 * - Sketchpad HTML5 Canvas (touch & pointer friendly with undo stack)
 * - Image compression + automatic EXIF metadata stripping via canvas re-encode
 * - Ephemeral Voice Clip recorder (MediaRecorder)
 * - Subtle Web Audio API chimes + calm ambient noise generator (zero audio files)
 */

export class SketchpadController {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.color = '#111827';
    this.size = 4;
    this.drawing = false;
    this.history = [];
    this.clear(false);
    this._bind();
  }

  _bind() {
    const getPos = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const scaleX = this.canvas.width / rect.width;
      const scaleY = this.canvas.height / rect.height;
      return {
        x: (e.clientX - rect.left) * scaleX,
        y: (e.clientY - rect.top) * scaleY,
      };
    };

    const start = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      this.canvas.setPointerCapture?.(e.pointerId);
      this._pushUndo();
      this.drawing = true;
      const p = getPos(e);
      this.ctx.beginPath();
      this.ctx.moveTo(p.x, p.y);
      this.ctx.strokeStyle = this.color;
      this.ctx.lineWidth = this.size;
      this.ctx.lineCap = 'round';
      this.ctx.lineJoin = 'round';
      this.ctx.lineTo(p.x + 0.1, p.y + 0.1);
      this.ctx.stroke();
    };

    const move = (e) => {
      if (!this.drawing) return;
      e.preventDefault();
      const p = getPos(e);
      this.ctx.lineTo(p.x, p.y);
      this.ctx.stroke();
    };

    const stop = () => {
      this.drawing = false;
    };

    this.canvas.addEventListener('pointerdown', start);
    this.canvas.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    this.canvas.addEventListener('pointercancel', stop);
  }

  _pushUndo() {
    this.history.push(this.canvas.toDataURL('image/png'));
    if (this.history.length > 20) this.history.shift();
  }

  undo() {
    if (!this.history.length) return;
    const prev = this.history.pop();
    const img = new Image();
    img.onload = () => {
      this.ctx.fillStyle = '#ffffff';
      this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      this.ctx.drawImage(img, 0, 0);
    };
    img.src = prev;
  }

  clear(saveUndo = true) {
    if (saveUndo) this._pushUndo();
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  toCompressedDataUrl() {
    // Export compact JPEG to keep E2EE payloads fast & lightweight
    return this.canvas.toDataURL('image/jpeg', 0.78);
  }
}

/**
 * Re-encodes any user-selected image onto a canvas to:
 * 1) Automatically strip all EXIF / GPS / camera metadata for anonymity
 * 2) Resize & compress to fit comfortably inside encrypted WebSocket payloads
 */
export function sanitizeAndCompressImage(file, maxDim = 900) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new Error('Please select an image file.'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file.'));
      img.onload = () => {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        let quality = 0.78;
        let dataUrl = canvas.toDataURL('image/jpeg', quality);
        while (dataUrl.length > 175000 && quality > 0.35) {
          quality -= 0.12;
          dataUrl = canvas.toDataURL('image/jpeg', quality);
        }
        if (dataUrl.length > 195000) {
          reject(new Error('Image is still too large after compression.'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Lightweight ephemeral voice clip recorder (max 15 seconds to keep E2EE packets small).
 */
export class VoiceRecorder {
  constructor() {
    this.mediaRecorder = null;
    this.stream = null;
    this.chunks = [];
    this.startedAt = 0;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Voice recording is not supported on this browser.');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/mp4')
      ? 'audio/mp4'
      : '';
    this.mediaRecorder = mime
      ? new MediaRecorder(this.stream, { mimeType: mime, audioBitsPerSecond: 24000 })
      : new MediaRecorder(this.stream);
    this.chunks = [];
    this.startedAt = Date.now();
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.mediaRecorder.start();
  }

  stopAndEncode() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder) return reject(new Error('Not recording'));
      const mimeType = this.mediaRecorder.mimeType || 'audio/webm';
      const durationSec = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
      this.mediaRecorder.onstop = () => {
        const blob = new Blob(this.chunks, { type: mimeType });
        this._cleanupStream();
        if (blob.size > 140000) {
          reject(new Error('Voice note is too long. Keep clips under ~15 seconds.'));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => resolve({ dataUrl: reader.result, durationSec, mimeType });
        reader.onerror = () => reject(new Error('Failed to encode audio.'));
        reader.readAsDataURL(blob);
      };
      this.mediaRecorder.stop();
    });
  }

  cancel() {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.onstop = null;
      this.mediaRecorder.stop();
    }
    this._cleanupStream();
    this.chunks = [];
  }

  _cleanupStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.mediaRecorder = null;
  }
}

/**
 * Pure Web Audio API chimes and calm ambient noise (soft rain / warm drone).
 */
export class SoundEngine {
  constructor() {
    this.ctx = null;
    this.ambientNode = null;
    this.ambientGain = null;
    this.ambientMode = 'off';
  }

  _ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone(freq = 520, duration = 0.11, volume = 0.04) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, ctx.currentTime);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(volume, ctx.currentTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration + 0.02);
  }

  playMatch() {
    this.playTone(440, 0.12, 0.045);
    setTimeout(() => this.playTone(660, 0.18, 0.04), 95);
  }

  playMessage(isSelf = false) {
    this.playTone(isSelf ? 580 : 490, 0.07, 0.024);
  }

  setAmbient(mode) {
    this.stopAmbient();
    this.ambientMode = mode;
    if (mode === 'off') return;
    const ctx = this._ensureCtx();
    if (!ctx) return;

    const bufferSize = ctx.sampleRate * 2;
    const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < bufferSize; i++) {
      const white = Math.random() * 2 - 1;
      // Brownian / pink-ish warm noise
      data[i] = (lastOut + 0.025 * white) / 1.025;
      lastOut = data[i];
      data[i] *= mode === 'rain' ? 2.4 : 3.2;
    }

    const source = ctx.createBufferSource();
    source.buffer = noiseBuffer;
    source.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = mode === 'rain' ? 'bandpass' : 'lowpass';
    filter.frequency.value = mode === 'rain' ? 950 : 280;
    filter.Q.value = mode === 'rain' ? 0.5 : 0.9;

    const gain = ctx.createGain();
    gain.gain.value = mode === 'rain' ? 0.08 : 0.09;

    source.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    source.start();

    this.ambientNode = source;
    this.ambientGain = gain;
  }

  stopAmbient() {
    if (this.ambientNode) {
      try { this.ambientNode.stop(); } catch {}
      this.ambientNode.disconnect();
      this.ambientNode = null;
    }
    this.ambientGain = null;
  }
}
