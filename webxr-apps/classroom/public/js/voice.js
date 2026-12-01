/**
 * Offline LAN WebRTC Mesh Voice Manager
 * - Uses iceServers: [] so local Wi-Fi host candidates connect immediately
 *   with zero internet/DNS dependency.
 * - Includes WebAudio RMS voice activity detection for 3D speaking indicators.
 */
export class LanVoiceManager {
  constructor({ sendSignal, onStatusChange, onSpeakingChange }) {
    this.sendSignal = sendSignal;
    this.onStatusChange = onStatusChange || (() => {});
    this.onSpeakingChange = onSpeakingChange || (() => {});

    this.selfId = null;
    this.localStream = null;
    this.micWanted = false;
    this.forceMuted = false;
    this.speaking = false;
    this.level = 0;

    this.peers = new Map(); // peerId -> { pc, audioEl, makingOffer, ignoreOffer }
    this.audioCtx = null;
    this.analyser = null;
    this.vadTimer = null;
  }

  setIdentity(selfId) {
    this.selfId = selfId;
  }

  isActive() {
    return Boolean(this.localStream && this.micWanted && !this.forceMuted);
  }

  async enableMic() {
    if (this.forceMuted) {
      this.onStatusChange({
        enabled: false,
        forceMuted: true,
        error: '강사가 현재 마이크를 음소거 상태로 잠갔습니다.'
      });
      return false;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.onStatusChange({
        enabled: false,
        forceMuted: this.forceMuted,
        error: 'HTTPS 보안 연결에서만 마이크를 사용할 수 있습니다. (https://IP:8443 접속 확인)'
      });
      return false;
    }

    try {
      if (!this.localStream) {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          },
          video: false
        });
        this.#setupVoiceActivityDetector(this.localStream);
      }

      this.micWanted = true;
      this.#applyTrackState();
      await this.#attachTrackToAllPeers();

      this.onStatusChange({
        enabled: true,
        forceMuted: this.forceMuted,
        error: null
      });
      return true;
    } catch (err) {
      this.micWanted = false;
      this.onStatusChange({
        enabled: false,
        forceMuted: this.forceMuted,
        error: `마이크 권한을 허용해 주세요 (${err.name || '권한 거부'})`
      });
      return false;
    }
  }

  disableMic() {
    this.micWanted = false;
    this.#applyTrackState();
    this.#setSpeaking(false);
    this.onStatusChange({
      enabled: false,
      forceMuted: this.forceMuted,
      error: null
    });
  }

  setForceMuted(forceMuted) {
    this.forceMuted = Boolean(forceMuted);
    if (this.forceMuted) {
      this.micWanted = false;
      this.#setSpeaking(false);
    }
    this.#applyTrackState();
    this.onStatusChange({
      enabled: this.isActive(),
      forceMuted: this.forceMuted,
      error: null
    });
  }

  unlockRemoteAudioPlayback() {
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    for (const entry of this.peers.values()) {
      if (entry.audioEl && entry.audioEl.paused) {
        entry.audioEl.play().catch(() => {});
      }
    }
  }

  syncPeers(participantIds) {
    if (!this.selfId) return;
    const wanted = new Set(participantIds.filter((id) => id !== this.selfId));

    for (const existingId of this.peers.keys()) {
      if (!wanted.has(existingId)) {
        this.removePeer(existingId);
      }
    }

    for (const peerId of wanted) {
      if (!this.peers.has(peerId)) {
        const shouldInitiate = this.selfId < peerId;
        this.#ensurePeer(peerId, shouldInitiate);
      }
    }
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    try {
      entry.pc.close();
    } catch {}
    if (entry.audioEl) {
      entry.audioEl.srcObject = null;
      entry.audioEl.remove();
    }
    this.peers.delete(peerId);
  }

  async handleSignal(msg) {
    const peerId = msg.fromId;
    if (!peerId || peerId === this.selfId) return;

    const entry = this.#ensurePeer(peerId, false);
    const { pc } = entry;
    const polite = this.selfId > peerId;

    try {
      if (msg.type === 'rtc:offer') {
        const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
        entry.ignoreOffer = !polite && offerCollision;
        if (entry.ignoreOffer) return;

        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        if (this.localStream) {
          this.#addLocalTracksToPc(pc);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendSignal({
          type: 'rtc:answer',
          targetId: peerId,
          sdp: pc.localDescription
        });
      } else if (msg.type === 'rtc:answer') {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        }
      } else if (msg.type === 'rtc:ice') {
        if (msg.candidate && !entry.ignoreOffer) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
          } catch {
            // Ignore benign candidate race during renegotiation
          }
        }
      }
    } catch (err) {
      console.warn('[LanVoiceManager] signaling error:', err);
    }
  }

  #ensurePeer(peerId, initiateOffer = false) {
    if (this.peers.has(peerId)) {
      return this.peers.get(peerId);
    }

    // Empty iceServers ensures instant offline LAN host-candidate connectivity
    const pc = new RTCPeerConnection({ iceServers: [] });
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.style.display = 'none';
    document.body.appendChild(audioEl);

    const entry = {
      pc,
      audioEl,
      makingOffer: false,
      ignoreOffer: false
    };
    this.peers.set(peerId, entry);

    if (this.localStream) {
      this.#addLocalTracksToPc(pc);
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.sendSignal({
          type: 'rtc:ice',
          targetId: peerId,
          candidate: ev.candidate
        });
      }
    };

    pc.ontrack = (ev) => {
      const [remoteStream] = ev.streams;
      if (remoteStream && audioEl.srcObject !== remoteStream) {
        audioEl.srcObject = remoteStream;
        audioEl.play().catch(() => {});
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        entry.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return;
        await pc.setLocalDescription(offer);
        this.sendSignal({
          type: 'rtc:offer',
          targetId: peerId,
          sdp: pc.localDescription
        });
      } catch (err) {
        console.warn('[LanVoiceManager] negotiation error:', err);
      } finally {
        entry.makingOffer = false;
      }
    };

    if (initiateOffer && !this.localStream) {
      // Create a receive-ready audio transceiver so initial peer link warms up immediately
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }

    return entry;
  }

  #addLocalTracksToPc(pc) {
    if (!this.localStream) return;
    const senders = pc.getSenders();
    for (const track of this.localStream.getAudioTracks()) {
      const alreadySending = senders.some((s) => s.track === track);
      if (!alreadySending) {
        const emptySender = senders.find((s) => !s.track);
        if (emptySender) {
          emptySender.replaceTrack(track).catch(() => {});
        } else {
          pc.addTrack(track, this.localStream);
        }
      }
    }
  }

  async #attachTrackToAllPeers() {
    for (const [peerId, entry] of this.peers.entries()) {
      this.#addLocalTracksToPc(entry.pc);
      try {
        entry.makingOffer = true;
        const offer = await entry.pc.createOffer();
        if (entry.pc.signalingState === 'stable') {
          await entry.pc.setLocalDescription(offer);
          this.sendSignal({
            type: 'rtc:offer',
            targetId: peerId,
            sdp: entry.pc.localDescription
          });
        }
      } catch {
        // Renegotiation will retry if needed
      } finally {
        entry.makingOffer = false;
      }
    }
  }

  #applyTrackState() {
    if (!this.localStream) return;
    const enabled = this.micWanted && !this.forceMuted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = enabled;
    }
  }

  #setupVoiceActivityDetector(stream) {
    try {
      const AudioContextCls = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioContextCls();
      const source = this.audioCtx.createMediaStreamSource(stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const data = new Uint8Array(this.analyser.frequencyBinCount);
      let holdFrames = 0;

      this.vadTimer = window.setInterval(() => {
        if (!this.isActive() || !this.analyser) {
          this.level = 0;
          this.#setSpeaking(false);
          return;
        }
        this.analyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const norm = (data[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / data.length);
        this.level = Math.min(1, rms * 5.5);

        if (rms > 0.028) {
          holdFrames = 5;
          this.#setSpeaking(true);
        } else if (holdFrames > 0) {
          holdFrames -= 1;
        } else {
          this.#setSpeaking(false);
        }
        this.onSpeakingChange({ speaking: this.speaking, level: this.level });
      }, 90);
    } catch (err) {
      console.warn('[LanVoiceManager] VAD init warning:', err);
    }
  }

  #setSpeaking(next) {
    if (this.speaking !== next) {
      this.speaking = next;
      this.onSpeakingChange({ speaking: this.speaking, level: this.level });
    }
  }
}
