import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isVirtualDeviceLabel } from '../public/js/call.js';

describe('Real-hardware virtual camera & mic blocker', () => {
  it('blocks known 3rd-party virtual cameras', () => {
    const blocked = [
      'OBS Virtual Camera',
      'OBS-Camera',
      'Snap Camera',
      'ManyCam Virtual Webcam',
      'XSplit VCam',
      'DroidCam Source 3',
      'Iriun Webcam',
      'NVIDIA Broadcast',
      'Streamlabs Virtual Camera',
      'mmhmm Camera',
      'Camo Virtual Camera',
      'e2eSoft VCam',
    ];
    for (const label of blocked) {
      assert.equal(isVirtualDeviceLabel(label, 'videoinput'), true, `Expected virtual cam blocked: ${label}`);
    }
  });

  it('blocks known 3rd-party virtual microphones', () => {
    const blocked = [
      'CABLE Output (VB-Audio Virtual Cable)',
      'VoiceMeeter Output (VB-Audio VoiceMeeter VAIO)',
      'BlackHole 2ch',
      'Soundflower (2ch)',
      'Krisp Microphone',
      'NVIDIA Broadcast',
      'DroidCam Virtual Audio',
      'Stereo Mix (Realtek)',
    ];
    for (const label of blocked) {
      assert.equal(isVirtualDeviceLabel(label, 'audioinput'), true, `Expected virtual mic blocked: ${label}`);
    }
  });

  it('allows real physical cameras and microphones', () => {
    const realCams = [
      'FaceTime HD Camera (Built-in)',
      'HD Pro Webcam C920 (046d:082d)',
      'Integrated Webcam (0c45:671e)',
      'HP TrueVision HD Camera',
    ];
    for (const label of realCams) {
      assert.equal(isVirtualDeviceLabel(label, 'videoinput'), false, `Expected real cam allowed: ${label}`);
    }

    const realMics = [
      'MacBook Pro Microphone (Built-in)',
      'Microphone Array (Intel Smart Sound Technology)',
      'Blue Yeti Stereo Microphone',
      'AirPods Pro Hands-Free AG Audio',
    ];
    for (const label of realMics) {
      assert.equal(isVirtualDeviceLabel(label, 'audioinput'), false, `Expected real mic allowed: ${label}`);
    }
  });
});
