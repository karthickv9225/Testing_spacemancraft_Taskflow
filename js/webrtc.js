/**
 * Two-Person Peer-to-Peer WebRTC Audio/Video Calling Module for TaskFlow Meet.
 * Uses Cloud Firestore (/meetings/{meetingId}/signals/{signalId}) for signaling,
 * strictly scoped to two active participants inside the same meeting room.
 */
import { UI } from './common.js';
import { API } from './api.js';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];

const STALE_OFFER_MS = 60 * 1000;

const state = {
  slotEl: null,
  activeMeetingRoomId: null,
  roomSessionToken: 0,
  meeting: null,
  participants: [],
  session: null,
  isCompleted: false,
  isInRoom: false,

  signalsUnsub: null,
  subscribedMeetingId: null,
  subscribedUid: null,

  // Call state: 'idle' | 'calling' | 'incoming' | 'connecting' | 'connected'
  callStatus: 'idle',
  callMode: 'video', // 'video' | 'audio'
  callId: null,
  remoteUid: null,
  remoteName: '',
  selectedTargetUid: '',

  pc: null,
  localStream: null,
  remoteStream: null,
  pendingOffer: null,
  pendingCandidates: [],
  processedSignalIds: new Set(),
  signalSeq: 0,

  isMicMuted: false,
  isCameraOff: false,
  hasLocalVideo: false,
  hasRemoteVideo: false,

  connectedAt: 0,
  timerInterval: null,
  errorBanner: '',
  isCleaningUp: false
};

function logWebRtcLifecycle(fnName, details = {}) {
  console.info('[TaskFlow WebRTC Lifecycle]', {
    fnName,
    triggerEvent: details.triggerEvent || 'unspecified',
    hasActiveRoom: Boolean(state.activeMeetingRoomId && state.meeting),
    activeMeetingRoomId: state.activeMeetingRoomId || null,
    targetMeetingId: details.targetMeetingId || (state.meeting && state.meeting.id) || null,
    operationType: details.operationType || 'cleanup'
  });
}

function generateCallId() {
  const rand = Math.random().toString(36).slice(2, 10);
  return `call_${Date.now()}_${rand}`;
}

function formatCallDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return (
      String(hrs).padStart(2, '0') +
      ':' +
      String(mins).padStart(2, '0') +
      ':' +
      String(secs).padStart(2, '0')
    );
  }
  return String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
}

function stopStreamTracks(stream) {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch (_e) {
      // ignore
    }
  });
}

function getMyUid() {
  return (state.session && state.session.uid) || '';
}

function getOtherActiveParticipants() {
  const meeting = state.meeting;
  const myUid = getMyUid();
  if (!meeting || !Array.isArray(meeting.activeParticipantIds)) return [];

  const partMap = new Map();
  (state.participants || []).forEach((p) => {
    if (p && p.uid) partMap.set(p.uid, p);
  });

  const ids = meeting.participantIds || [];
  const names = meeting.participantNames || [];
  const nameMap = new Map();
  ids.forEach((uid, idx) => {
    nameMap.set(uid, names[idx] || 'Participant');
  });

  const activeOthers = [];
  const seen = new Set();
  meeting.activeParticipantIds.forEach((uid) => {
    if (!uid || uid === myUid || seen.has(uid)) return;
    seen.add(uid);
    const pDoc = partMap.get(uid);
    activeOthers.push({
      uid,
      name: (pDoc && pDoc.name) || nameMap.get(uid) || 'Participant',
      role: (pDoc && pDoc.role) || 'employee',
      designation: (pDoc && pDoc.designation) || ''
    });
  });
  return activeOthers;
}

function getParticipantName(uid) {
  if (!uid) return 'Participant';
  const others = getOtherActiveParticipants();
  const match = others.find((p) => p.uid === uid);
  if (match) return match.name;
  const pDoc = (state.participants || []).find((p) => p.uid === uid);
  if (pDoc && pDoc.name) return pDoc.name;
  if (state.meeting && Array.isArray(state.meeting.participantIds)) {
    const idx = state.meeting.participantIds.indexOf(uid);
    if (idx >= 0 && state.meeting.participantNames[idx]) {
      return state.meeting.participantNames[idx];
    }
  }
  return 'Participant';
}

function isUserCurrentlyActiveInRoom(uid) {
  if (!uid || !state.meeting || state.isCompleted) return false;
  return (
    Array.isArray(state.meeting.activeParticipantIds) &&
    state.meeting.activeParticipantIds.includes(uid)
  );
}

function clearCallTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
}

function startCallTimer() {
  clearCallTimer();
  state.connectedAt = Date.now();
  state.timerInterval = setInterval(() => {
    if (!state.slotEl || state.callStatus !== 'connected') return;
    const timerEl = state.slotEl.querySelector('#webrtc-call-timer');
    if (timerEl) {
      timerEl.textContent = formatCallDuration(Date.now() - state.connectedAt);
    }
  }, 500);
}

function resetPeerResources() {
  clearCallTimer();
  if (state.pc) {
    try {
      state.pc.onicecandidate = null;
      state.pc.ontrack = null;
      state.pc.oniceconnectionstatechange = null;
      state.pc.onconnectionstatechange = null;
      state.pc.close();
    } catch (_e) {
      // ignore
    }
    state.pc = null;
  }
  stopStreamTracks(state.localStream);
  stopStreamTracks(state.remoteStream);
  state.localStream = null;
  state.remoteStream = null;
  state.pendingOffer = null;
  state.pendingCandidates = [];
  state.callStatus = 'idle';
  state.callId = null;
  state.remoteUid = null;
  state.remoteName = '';
  state.isMicMuted = false;
  state.isCameraOff = false;
  state.hasLocalVideo = false;
  state.hasRemoteVideo = false;
  state.connectedAt = 0;
  detachStreamsFromDom();
}

function detachStreamsFromDom() {
  if (!state.slotEl) return;
  const localVideo = state.slotEl.querySelector('#webrtc-local-video');
  const remoteVideo = state.slotEl.querySelector('#webrtc-remote-video');
  if (localVideo && localVideo.srcObject) localVideo.srcObject = null;
  if (remoteVideo && remoteVideo.srcObject) remoteVideo.srcObject = null;
}

function syncMediaElements() {
  if (!state.slotEl) return;
  const localVideo = state.slotEl.querySelector('#webrtc-local-video');
  const remoteVideo = state.slotEl.querySelector('#webrtc-remote-video');

  if (localVideo) {
    if (localVideo.srcObject !== (state.localStream || null)) {
      localVideo.srcObject = state.localStream || null;
      if (state.localStream) {
        localVideo.muted = true;
        localVideo.play().catch(() => {});
      }
    }
  }

  if (remoteVideo) {
    if (remoteVideo.srcObject !== (state.remoteStream || null)) {
      remoteVideo.srcObject = state.remoteStream || null;
      if (state.remoteStream) {
        remoteVideo.muted = false;
        remoteVideo.play().catch(() => {});
      }
    }
  }
}

async function acquireLocalMedia(wantVideo) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new Error('Camera and microphone access is not supported in this browser.');
  }

  if (wantVideo) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }
      });
      return { stream, hasVideo: stream.getVideoTracks().length > 0 };
    } catch (err) {
      const name = err && err.name ? err.name : '';
      if (
        name === 'NotFoundError' ||
        name === 'DevicesNotFoundError' ||
        name === 'NotReadableError' ||
        name === 'OverconstrainedError'
      ) {
        // Fallback to audio-only when camera is unavailable/in use
        const audioStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false
        });
        UI.showToast('Camera unavailable — continuing with audio-only call.', 'info');
        return { stream: audioStream, hasVideo: false };
      }
      throw err;
    }
  }

  const audioStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: false
  });
  return { stream: audioStream, hasVideo: false };
}

function formatMediaError(err) {
  const name = err && err.name ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone/camera permission was denied. Please allow access in your browser settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was detected on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone or camera is already in use by another application.';
  }
  return (err && err.message) || 'Could not access microphone/camera.';
}

async function sendSignalSafe(recipientId, callId, type, payload) {
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();
  if (!meetingId || !myUid || !recipientId || !callId) return;
  if (!isUserCurrentlyActiveInRoom(myUid) || !isUserCurrentlyActiveInRoom(recipientId)) {
    if (type === 'offer' || type === 'answer') {
      throw new Error('The other participant is not currently active in the meeting room.');
    }
    return;
  }

  const seq = state.signalSeq++;
  return API.sendMeetingSignal(meetingId, {
    recipientId,
    callId,
    type,
    payload,
    seq
  });
}

function createPeerConnection(meetingId, remoteUid, callId) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const remoteStream = new MediaStream();
  state.remoteStream = remoteStream;

  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => {
      pc.addTrack(track, state.localStream);
    });
  }

  pc.onicecandidate = (event) => {
    if (!event.candidate || !event.candidate.candidate) return;
    if (state.callId !== callId) return;
    sendSignalSafe(remoteUid, callId, 'ice-candidate', {
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid || '',
      sdpMLineIndex:
        typeof event.candidate.sdpMLineIndex === 'number' ? event.candidate.sdpMLineIndex : -1
    }).catch((err) => {
      console.warn('[TaskFlow WebRTC] Non-fatal ICE candidate send failure:', err);
    });
  };

  pc.ontrack = (event) => {
    if (state.callId !== callId) return;
    const incomingStream = event.streams && event.streams[0];
    if (incomingStream) {
      incomingStream.getTracks().forEach((track) => {
        if (!remoteStream.getTracks().some((t) => t.id === track.id)) {
          remoteStream.addTrack(track);
        }
      });
    } else if (event.track) {
      if (!remoteStream.getTracks().some((t) => t.id === event.track.id)) {
        remoteStream.addTrack(event.track);
      }
    }

    if (event.track && event.track.kind === 'video') {
      state.hasRemoteVideo = true;
      event.track.onmute = () => {
        // Keep stage responsive; remote may pause video
        updateUiInPlace();
      };
      event.track.onunmute = () => {
        state.hasRemoteVideo = true;
        updateUiInPlace();
      };
    }

    state.hasRemoteVideo = remoteStream.getVideoTracks().some((t) => t.readyState === 'live');
    syncMediaElements();
    updateUiInPlace();
  };

  const handleConnChange = () => {
    if (state.callId !== callId || !state.pc) return;
    const connState = pc.connectionState || pc.iceConnectionState;
    if (connState === 'connected' || connState === 'completed') {
      if (state.callStatus !== 'connected') {
        state.callStatus = 'connected';
        startCallTimer();
        UI.showToast(`Connected with ${state.remoteName || getParticipantName(remoteUid)}.`, 'success');
      }
      updateUiInPlace();
    } else if (connState === 'disconnected') {
      updateUiInPlace();
    } else if (connState === 'failed') {
      UI.showToast('Peer connection failed (network/NAT timeout). Ending call.', 'error');
      hangupActiveCall({ reason: 'connection-failed', notifyPeer: true });
    } else if (connState === 'closed') {
      if (state.callStatus !== 'idle') {
        resetPeerResources();
        updateUiInPlace();
      }
    }
  };

  pc.onconnectionstatechange = handleConnChange;
  pc.oniceconnectionstatechange = handleConnChange;

  state.pc = pc;
  return pc;
}

async function flushPendingCandidates(pc, callId) {
  if (!pc || !pc.remoteDescription) return;
  const remaining = [];
  for (const item of state.pendingCandidates) {
    if (item.callId !== callId) continue;
    try {
      await pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: item.payload.candidate,
          sdpMid: item.payload.sdpMid || null,
          sdpMLineIndex:
            typeof item.payload.sdpMLineIndex === 'number' && item.payload.sdpMLineIndex >= 0
              ? item.payload.sdpMLineIndex
              : null
        })
      );
    } catch (err) {
      console.warn('[TaskFlow WebRTC] Could not add queued ICE candidate:', err);
    }
  }
  state.pendingCandidates = remaining;
}

async function startOutgoingCall(targetUid, mode) {
  if (state.callStatus !== 'idle') {
    UI.showToast('A call is already active or ringing.', 'info');
    return;
  }
  const myUid = getMyUid();
  const meetingId = state.meeting && state.meeting.id;
  const expectedToken = state.roomSessionToken;
  if (!meetingId || !state.activeMeetingRoomId || state.activeMeetingRoomId !== meetingId || !myUid || !state.isInRoom || state.isCompleted) {
    UI.showToast('Join the active meeting room before starting a call.', 'error');
    return;
  }
  if (!targetUid || !isUserCurrentlyActiveInRoom(targetUid)) {
    UI.showToast('Select an active participant currently in the meeting room to call.', 'error');
    return;
  }

  logWebRtcLifecycle('startOutgoingCall', {
    triggerEvent: `button:start-${mode}-call`,
    targetMeetingId: meetingId,
    operationType: 'explicit-user-action'
  });

  const wantVideo = mode === 'video';
  state.errorBanner = '';
  state.callMode = wantVideo ? 'video' : 'audio';
  state.callId = generateCallId();
  state.remoteUid = targetUid;
  state.remoteName = getParticipantName(targetUid);
  state.callStatus = 'calling';
  state.signalSeq = 0;
  state.pendingCandidates = [];
  updateUiInPlace();

  const activeCallId = state.callId;
  try {
    const media = await acquireLocalMedia(wantVideo);
    if (
      state.callId !== activeCallId ||
      state.activeMeetingRoomId !== meetingId ||
      state.roomSessionToken !== expectedToken
    ) {
      stopStreamTracks(media.stream);
      return;
    }
    state.localStream = media.stream;
    state.hasLocalVideo = media.hasVideo;
    state.callMode = media.hasVideo ? 'video' : 'audio';
    syncMediaElements();

    const pc = createPeerConnection(meetingId, targetUid, activeCallId);
    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: wantVideo
    });
    await pc.setLocalDescription(offer);

    if (
      state.callId !== activeCallId ||
      state.activeMeetingRoomId !== meetingId ||
      state.roomSessionToken !== expectedToken
    ) {
      return;
    }

    await sendSignalSafe(targetUid, activeCallId, 'offer', {
      type: 'offer',
      sdp: offer.sdp
    });

    updateUiInPlace();
  } catch (err) {
    console.error('[TaskFlow WebRTC] Failed to start outgoing call:', err);
    const msg = formatMediaError(err);
    resetPeerResources();
    state.errorBanner = msg;
    updateUiInPlace();
    UI.showToast(msg, 'error');
  }
}

async function acceptIncomingCall(answerMode) {
  const offerSig = state.pendingOffer;
  if (!offerSig || state.callStatus !== 'incoming') return;

  const meetingId = state.meeting && state.meeting.id;
  const expectedToken = state.roomSessionToken;
  const callerUid = offerSig.senderId;
  const callId = offerSig.callId;

  if (
    !meetingId ||
    !state.activeMeetingRoomId ||
    state.activeMeetingRoomId !== meetingId ||
    !isUserCurrentlyActiveInRoom(getMyUid()) ||
    !isUserCurrentlyActiveInRoom(callerUid)
  ) {
    UI.showToast('Caller is no longer active in the meeting room.', 'info');
    resetPeerResources();
    updateUiInPlace();
    return;
  }

  logWebRtcLifecycle('acceptIncomingCall', {
    triggerEvent: `button:accept-${answerMode}-call`,
    targetMeetingId: meetingId,
    operationType: 'explicit-user-action'
  });

  const wantVideo = answerMode === 'video';
  state.errorBanner = '';
  state.callStatus = 'connecting';
  state.callMode = wantVideo ? 'video' : 'audio';
  updateUiInPlace();

  try {
    const media = await acquireLocalMedia(wantVideo);
    if (
      state.callId !== callId ||
      state.activeMeetingRoomId !== meetingId ||
      state.roomSessionToken !== expectedToken
    ) {
      stopStreamTracks(media.stream);
      return;
    }
    state.localStream = media.stream;
    state.hasLocalVideo = media.hasVideo;
    state.callMode = media.hasVideo ? 'video' : 'audio';
    syncMediaElements();

    const pc = createPeerConnection(meetingId, callerUid, callId);
    await pc.setRemoteDescription(
      new RTCSessionDescription({
        type: 'offer',
        sdp: offerSig.payload.sdp
      })
    );
    await flushPendingCandidates(pc, callId);

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    if (
      state.callId !== callId ||
      state.activeMeetingRoomId !== meetingId ||
      state.roomSessionToken !== expectedToken
    ) {
      return;
    }

    await sendSignalSafe(callerUid, callId, 'answer', {
      type: 'answer',
      sdp: answer.sdp
    });

    state.pendingOffer = null;
    updateUiInPlace();
  } catch (err) {
    console.error('[TaskFlow WebRTC] Failed to answer call:', err);
    const msg = formatMediaError(err);
    if (state.activeMeetingRoomId === meetingId && state.roomSessionToken === expectedToken) {
      await sendSignalSafe(callerUid, callId, 'reject', { reason: 'media-error' }).catch(() => {});
    }
    resetPeerResources();
    state.errorBanner = msg;
    updateUiInPlace();
    UI.showToast(msg, 'error');
  }
}

async function declineIncomingCall() {
  const offerSig = state.pendingOffer;
  if (!offerSig) return;
  const callerUid = offerSig.senderId;
  const callId = offerSig.callId;
  const canNotify = Boolean(state.activeMeetingRoomId && state.meeting && state.activeMeetingRoomId === state.meeting.id);
  logWebRtcLifecycle('declineIncomingCall', {
    triggerEvent: 'button:decline-call',
    targetMeetingId: state.meeting && state.meeting.id,
    operationType: 'explicit-user-action'
  });
  resetPeerResources();
  updateUiInPlace();
  if (canNotify) {
    await sendSignalSafe(callerUid, callId, 'reject', { reason: 'declined' }).catch(() => {});
  }
}

export async function hangupActiveCall(options = {}) {
  const isExplicit = options.isExplicitUserAction === true;
  const triggerEvent = options.triggerEvent || (isExplicit ? 'button:hangup-call' : 'internal:hangup');
  const hasActiveRoom = Boolean(state.activeMeetingRoomId && state.meeting && state.activeMeetingRoomId === state.meeting.id);
  const notifyPeer = isExplicit && hasActiveRoom && options.notifyPeer !== false;
  const reason = options.reason || 'ended';
  const prevCallId = state.callId;
  const prevRemoteUid = state.remoteUid;
  const wasPendingIncoming = state.callStatus === 'incoming';
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();

  logWebRtcLifecycle('hangupActiveCall', {
    triggerEvent,
    targetMeetingId: meetingId,
    operationType: isExplicit ? 'explicit-user-action' : 'cleanup'
  });

  resetPeerResources();
  updateUiInPlace();

  if (!hasActiveRoom || !isExplicit) {
    return;
  }

  if (notifyPeer && prevCallId && prevRemoteUid) {
    const sigType = wasPendingIncoming ? 'reject' : 'hangup';
    await sendSignalSafe(prevRemoteUid, prevCallId, sigType, { reason }).catch(() => {});
  }
  if (meetingId && myUid) {
    API.cleanupMeetingSignalsForUser(meetingId, myUid).catch(() => {});
  }
}

function toggleMicrophone() {
  if (!state.localStream) return;
  state.isMicMuted = !state.isMicMuted;
  state.localStream.getAudioTracks().forEach((track) => {
    track.enabled = !state.isMicMuted;
  });
  updateUiInPlace();
}

function toggleCamera() {
  if (!state.localStream) return;
  const videoTracks = state.localStream.getVideoTracks();
  if (videoTracks.length === 0) return;
  state.isCameraOff = !state.isCameraOff;
  videoTracks.forEach((track) => {
    track.enabled = !state.isCameraOff;
  });
  updateUiInPlace();
}

async function handleIncomingSignals(signals) {
  const meetingId = state.meeting && state.meeting.id;
  const myUid = getMyUid();
  if (!meetingId || !myUid || !state.isInRoom || state.isCompleted) return;

  for (const sig of signals) {
    if (!sig || !sig.id || state.processedSignalIds.has(sig.id)) continue;
    state.processedSignalIds.add(sig.id);

    // Clean up processed signal doc asynchronously
    API.deleteMeetingSignal(meetingId, sig.id).catch(() => {});

    if (sig.senderId === myUid || sig.recipientId !== myUid) continue;

    const sigTs = sig.createdAt ? new Date(sig.createdAt).getTime() : Date.now();
    if (sig.type === 'offer' && sigTs > 0 && Date.now() - sigTs > STALE_OFFER_MS) {
      continue;
    }

    if (sig.type === 'offer') {
      const offerHasVideo = Boolean(sig.payload && typeof sig.payload.sdp === 'string' && sig.payload.sdp.includes('m=video'));

      // Glare handling: if we are currently calling the exact same peer, resolve deterministically
      if (state.callStatus === 'calling' && state.remoteUid === sig.senderId) {
        const isPolite = myUid < sig.senderId;
        if (isPolite) {
          resetPeerResources();
        } else {
          continue;
        }
      } else if (state.callStatus !== 'idle') {
        sendSignalSafe(sig.senderId, sig.callId, 'busy', { reason: 'busy-in-call' }).catch(() => {});
        continue;
      }

      if (!isUserCurrentlyActiveInRoom(sig.senderId)) {
        continue;
      }

      state.errorBanner = '';
      state.callStatus = 'incoming';
      state.callMode = offerHasVideo ? 'video' : 'audio';
      state.callId = sig.callId;
      state.remoteUid = sig.senderId;
      state.remoteName = getParticipantName(sig.senderId);
      state.pendingOffer = sig;
      state.signalSeq = 0;
      updateUiInPlace();
      UI.showToast(`Incoming ${offerHasVideo ? 'video' : 'audio'} call from ${state.remoteName}.`, 'info');
      continue;
    }

    // All subsequent signals must match active callId
    if (!state.callId || sig.callId !== state.callId) {
      continue;
    }

    if (sig.type === 'answer') {
      if (state.pc && state.callStatus === 'calling') {
        try {
          state.callStatus = 'connecting';
          await state.pc.setRemoteDescription(
            new RTCSessionDescription({
              type: 'answer',
              sdp: sig.payload.sdp
            })
          );
          await flushPendingCandidates(state.pc, sig.callId);
          updateUiInPlace();
        } catch (err) {
          console.error('[TaskFlow WebRTC] Failed to apply remote answer:', err);
          UI.showToast('Could not complete WebRTC handshake.', 'error');
          await hangupActiveCall({ reason: 'sdp-error', notifyPeer: true });
        }
      }
      continue;
    }

    if (sig.type === 'ice-candidate') {
      const candidateData = sig.payload || {};
      if (!candidateData.candidate) continue;
      if (state.pc && state.pc.remoteDescription) {
        try {
          await state.pc.addIceCandidate(
            new RTCIceCandidate({
              candidate: candidateData.candidate,
              sdpMid: candidateData.sdpMid || null,
              sdpMLineIndex:
                typeof candidateData.sdpMLineIndex === 'number' && candidateData.sdpMLineIndex >= 0
                  ? candidateData.sdpMLineIndex
                  : null
            })
          );
        } catch (err) {
          console.warn('[TaskFlow WebRTC] Failed to add ICE candidate:', err);
        }
      } else {
        state.pendingCandidates.push({
          callId: sig.callId,
          payload: candidateData
        });
      }
      continue;
    }

    if (sig.type === 'hangup') {
      const peerName = state.remoteName || getParticipantName(sig.senderId);
      resetPeerResources();
      updateUiInPlace();
      UI.showToast(`${peerName} ended the call.`, 'info');
      continue;
    }

    if (sig.type === 'reject') {
      const peerName = state.remoteName || getParticipantName(sig.senderId);
      resetPeerResources();
      updateUiInPlace();
      UI.showToast(`${peerName} declined the call.`, 'info');
      continue;
    }

    if (sig.type === 'busy') {
      const peerName = state.remoteName || getParticipantName(sig.senderId);
      resetPeerResources();
      updateUiInPlace();
      UI.showToast(`${peerName} is currently in another call.`, 'info');
    }
  }
}

function ensureStageScaffold(slotEl, meetingId) {
  const existing = slotEl.querySelector('#webrtc-stage-card');
  if (existing && existing.getAttribute('data-meeting-id') === meetingId) {
    return existing;
  }

  slotEl.innerHTML =
    `<div class="panel webrtc-panel" id="webrtc-stage-card" data-meeting-id="${UI.escapeHtml(meetingId)}">` +
      '<div class="panel-header">' +
        '<div class="webrtc-title-group">' +
          '<h2 class="panel-title">1-on-1 Audio / Video Call</h2>' +
          '<span id="webrtc-status-badge" class="badge status-to-do">Ready</span>' +
        '</div>' +
        '<div id="webrtc-header-meta" class="panel-meta"></div>' +
      '</div>' +
      '<div class="panel-body">' +
        '<div id="webrtc-error-box" class="form-error-box hidden"></div>' +
        '<div id="webrtc-incoming-banner" class="webrtc-incoming-banner hidden"></div>' +
        '<div id="webrtc-media-stage" class="webrtc-media-stage hidden">' +
          '<div class="webrtc-remote-wrap">' +
            '<video id="webrtc-remote-video" class="webrtc-remote-video" autoplay playsinline></video>' +
            '<div id="webrtc-remote-placeholder" class="webrtc-remote-placeholder">' +
              '<div id="webrtc-remote-avatar" class="webrtc-avatar-lg">?</div>' +
              '<div id="webrtc-remote-label" class="webrtc-remote-label">Connecting...</div>' +
            '</div>' +
          '</div>' +
          '<div id="webrtc-local-pip" class="webrtc-local-pip">' +
            '<video id="webrtc-local-video" class="webrtc-local-video" autoplay playsinline muted></video>' +
            '<div id="webrtc-local-audio-badge" class="webrtc-local-audio-badge hidden">Audio Only</div>' +
          '</div>' +
        '</div>' +
        '<div id="webrtc-controls-row" class="webrtc-controls-row"></div>' +
      '</div>' +
    '</div>';

  return slotEl.querySelector('#webrtc-stage-card');
}

function updateUiInPlace() {
  if (!state.slotEl || !state.meeting) return;
  if (state.isCompleted || !state.isInRoom) {
    state.slotEl.innerHTML = '';
    return;
  }

  const stage = ensureStageScaffold(state.slotEl, state.meeting.id);
  const badgeEl = stage.querySelector('#webrtc-status-badge');
  const metaEl = stage.querySelector('#webrtc-header-meta');
  const errBox = stage.querySelector('#webrtc-error-box');
  const incomingEl = stage.querySelector('#webrtc-incoming-banner');
  const mediaStageEl = stage.querySelector('#webrtc-media-stage');
  const remotePlaceholder = stage.querySelector('#webrtc-remote-placeholder');
  const remoteAvatar = stage.querySelector('#webrtc-remote-avatar');
  const remoteLabel = stage.querySelector('#webrtc-remote-label');
  const localPip = stage.querySelector('#webrtc-local-pip');
  const localAudioBadge = stage.querySelector('#webrtc-local-audio-badge');
  const controlsRow = stage.querySelector('#webrtc-controls-row');

  const otherActives = getOtherActiveParticipants();
  if (!otherActives.some((p) => p.uid === state.selectedTargetUid)) {
    state.selectedTargetUid = otherActives.length > 0 ? otherActives[0].uid : '';
  }

  if (errBox) {
    if (state.errorBanner) {
      errBox.textContent = state.errorBanner;
      errBox.classList.remove('hidden');
    } else {
      errBox.textContent = '';
      errBox.classList.add('hidden');
    }
  }

  // Status badge & header meta
  if (badgeEl && metaEl) {
    if (state.callStatus === 'connected') {
      badgeEl.className = 'badge status-completed';
      badgeEl.innerHTML = '<span class="status-dot"></span><span>Live Call</span>';
      metaEl.innerHTML =
        `<span>With ${UI.escapeHtml(state.remoteName)} &middot; <span id="webrtc-call-timer" class="mono">${formatCallDuration(Date.now() - state.connectedAt)}</span></span>`;
    } else if (state.callStatus === 'calling') {
      badgeEl.className = 'badge status-in-progress';
      badgeEl.innerHTML = '<span class="status-dot"></span><span>Calling...</span>';
      metaEl.textContent = `Ringing ${state.remoteName}`;
    } else if (state.callStatus === 'connecting') {
      badgeEl.className = 'badge status-in-progress';
      badgeEl.innerHTML = '<span class="status-dot"></span><span>Connecting...</span>';
      metaEl.textContent = `Establishing peer connection with ${state.remoteName}`;
    } else if (state.callStatus === 'incoming') {
      badgeEl.className = 'badge status-review';
      badgeEl.innerHTML = '<span class="status-dot"></span><span>Incoming Call</span>';
      metaEl.textContent = `From ${state.remoteName}`;
    } else {
      badgeEl.className = 'badge status-to-do';
      badgeEl.innerHTML = '<span class="status-dot"></span><span>Ready</span>';
      metaEl.textContent =
        otherActives.length === 0
          ? 'Waiting for another participant to join'
          : `${otherActives.length} other participant${otherActives.length === 1 ? '' : 's'} in room`;
    }
  }

  // Incoming call banner
  if (incomingEl) {
    if (state.callStatus === 'incoming' && state.pendingOffer) {
      const modeLabel = state.callMode === 'video' ? 'Video Call' : 'Audio Call';
      incomingEl.classList.remove('hidden');
      incomingEl.innerHTML =
        '<div class="webrtc-incoming-info">' +
          `<div class="webrtc-incoming-title">Incoming ${modeLabel} from ${UI.escapeHtml(state.remoteName)}</div>` +
          '<div class="webrtc-incoming-sub">Choose how you want to answer this 1-on-1 WebRTC call.</div>' +
        '</div>' +
        '<div class="webrtc-incoming-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" id="webrtc-accept-video-btn">Answer Video</button>' +
          '<button type="button" class="btn btn-secondary btn-sm" id="webrtc-accept-audio-btn">Answer Audio</button>' +
          '<button type="button" class="btn btn-danger btn-sm" id="webrtc-decline-btn">Decline</button>' +
        '</div>';

      incomingEl.querySelector('#webrtc-accept-video-btn').addEventListener('click', () => {
        acceptIncomingCall('video');
      });
      incomingEl.querySelector('#webrtc-accept-audio-btn').addEventListener('click', () => {
        acceptIncomingCall('audio');
      });
      incomingEl.querySelector('#webrtc-decline-btn').addEventListener('click', () => {
        declineIncomingCall();
      });
    } else {
      incomingEl.classList.add('hidden');
      incomingEl.innerHTML = '';
    }
  }

  // Media stage visibility
  const showStage =
    state.callStatus === 'calling' ||
    state.callStatus === 'connecting' ||
    state.callStatus === 'connected';
  if (mediaStageEl) {
    mediaStageEl.classList.toggle('hidden', !showStage);
  }

  if (showStage) {
    syncMediaElements();
    if (remotePlaceholder && remoteAvatar && remoteLabel) {
      const showRemotePlaceholder = !state.hasRemoteVideo || state.callStatus !== 'connected';
      remotePlaceholder.classList.toggle('hidden', !showRemotePlaceholder);
      remoteAvatar.textContent = UI.getInitials(state.remoteName || 'P');
      if (state.callStatus === 'calling') {
        remoteLabel.textContent = `Calling ${state.remoteName}...`;
      } else if (state.callStatus === 'connecting') {
        remoteLabel.textContent = `Connecting to ${state.remoteName}...`;
      } else {
        remoteLabel.textContent = `${state.remoteName} (Audio Connected)`;
      }
    }
    if (localPip && localAudioBadge) {
      const showAudioBadge = !state.hasLocalVideo || state.isCameraOff;
      localAudioBadge.classList.toggle('hidden', !showAudioBadge);
      localAudioBadge.textContent = state.hasLocalVideo ? 'Camera Off' : 'Audio Only';
    }
  }

  // Controls row
  if (controlsRow) {
    if (state.callStatus === 'idle') {
      if (otherActives.length === 0) {
        controlsRow.innerHTML =
          '<div class="webrtc-idle-note">At least two participants must join the meeting room before starting a 1-on-1 audio or video call.</div>';
      } else {
        const pickerHtml =
          otherActives.length === 1
            ? `<div class="webrtc-peer-pill"><strong>Peer in Room:</strong> ${UI.escapeHtml(otherActives[0].name)}</div>`
            : '<label class="webrtc-target-label" for="webrtc-target-select">Call Participant:</label>' +
              '<select id="webrtc-target-select" class="filter-select">' +
                otherActives
                  .map(
                    (p) =>
                      `<option value="${UI.escapeHtml(p.uid)}"${p.uid === state.selectedTargetUid ? ' selected' : ''}>${UI.escapeHtml(p.name)}</option>`
                  )
                  .join('') +
              '</select>';

        controlsRow.innerHTML =
          `<div class="webrtc-target-group">${pickerHtml}</div>` +
          '<div class="webrtc-btn-group">' +
            '<button type="button" class="btn btn-primary btn-sm" id="webrtc-start-video-btn">Start Video Call</button>' +
            '<button type="button" class="btn btn-secondary btn-sm" id="webrtc-start-audio-btn">Start Audio Call</button>' +
          '</div>';

        const selectEl = controlsRow.querySelector('#webrtc-target-select');
        if (selectEl) {
          selectEl.addEventListener('change', (e) => {
            state.selectedTargetUid = e.target.value;
          });
        }
        controlsRow.querySelector('#webrtc-start-video-btn').addEventListener('click', () => {
          startOutgoingCall(state.selectedTargetUid, 'video');
        });
        controlsRow.querySelector('#webrtc-start-audio-btn').addEventListener('click', () => {
          startOutgoingCall(state.selectedTargetUid, 'audio');
        });
      }
    } else if (showStage) {
      const camBtnHtml = state.hasLocalVideo
        ? `<button type="button" class="btn ${state.isCameraOff ? 'btn-danger-outline' : 'btn-secondary'} btn-sm" id="webrtc-toggle-cam-btn">${state.isCameraOff ? 'Turn Camera On' : 'Turn Camera Off'}</button>`
        : '';

      controlsRow.innerHTML =
        '<div class="webrtc-btn-group">' +
          `<button type="button" class="btn ${state.isMicMuted ? 'btn-danger-outline' : 'btn-secondary'} btn-sm" id="webrtc-toggle-mic-btn">${state.isMicMuted ? 'Unmute Mic' : 'Mute Mic'}</button>` +
          camBtnHtml +
        '</div>' +
        '<div class="webrtc-btn-group">' +
          `<button type="button" class="btn btn-danger btn-sm" id="webrtc-hangup-btn">${state.callStatus === 'calling' ? 'Cancel Call' : 'End Call'}</button>` +
        '</div>';

      const micBtn = controlsRow.querySelector('#webrtc-toggle-mic-btn');
      if (micBtn) micBtn.addEventListener('click', toggleMicrophone);

      const camBtn = controlsRow.querySelector('#webrtc-toggle-cam-btn');
      if (camBtn) camBtn.addEventListener('click', toggleCamera);

      const hangupBtn = controlsRow.querySelector('#webrtc-hangup-btn');
      if (hangupBtn) {
        hangupBtn.addEventListener('click', () => {
          hangupActiveCall({
            reason: 'ended-by-user',
            notifyPeer: true,
            isExplicitUserAction: true,
            triggerEvent: 'button:webrtc-hangup'
          });
        });
      }
    } else {
      controlsRow.innerHTML = '';
    }
  }
}

function syncSignalSubscription() {
  const shouldListen = Boolean(
    state.activeMeetingRoomId &&
      state.meeting &&
      state.meeting.id &&
      state.meeting.id === state.activeMeetingRoomId &&
      state.session &&
      state.session.uid &&
      state.isInRoom &&
      !state.isCompleted
  );

  const targetMeetingId = shouldListen ? state.meeting.id : null;
  const targetUid = shouldListen ? state.session.uid : null;

  if (
    state.subscribedMeetingId === targetMeetingId &&
    state.subscribedUid === targetUid
  ) {
    return;
  }

  if (state.signalsUnsub) {
    state.signalsUnsub();
    state.signalsUnsub = null;
  }
  state.subscribedMeetingId = targetMeetingId;
  state.subscribedUid = targetUid;

  if (shouldListen) {
    state.signalsUnsub = API.subscribeMeetingSignals(
      targetMeetingId,
      targetUid,
      handleIncomingSignals,
      (err) => {
        console.warn('[TaskFlow WebRTC] Signaling listener warning:', err);
      }
    );
  }
}

export function syncRoomContext(slotEl, context) {
  const nextActiveId = (context && context.activeMeetingRoomId) || null;
  const nextToken = (context && typeof context.roomSessionToken === 'number') ? context.roomSessionToken : state.roomSessionToken;
  const nextMeeting = (context && context.meeting) || null;

  if (!nextActiveId || !nextMeeting || nextMeeting.id !== nextActiveId) {
    cleanup({ triggerEvent: 'syncRoomContext:no-active-room' });
    return;
  }

  state.slotEl = slotEl || null;
  const prevMeetingId = state.activeMeetingRoomId;
  state.activeMeetingRoomId = nextActiveId;
  state.roomSessionToken = nextToken;
  state.meeting = nextMeeting;
  state.participants = (context && context.participants) || [];
  state.session = (context && context.session) || null;
  state.isCompleted = Boolean(context && context.isCompleted);
  state.isInRoom = Boolean(context && context.isInRoom);

  if (prevMeetingId && prevMeetingId !== nextActiveId) {
    resetPeerResources();
    state.processedSignalIds.clear();
    state.errorBanner = '';
  }

  // Release local WebRTC resources without Firestore mutations if user is no longer in room, meeting completed, or peer left
  if (state.callStatus !== 'idle') {
    if (!state.isInRoom || state.isCompleted) {
      logWebRtcLifecycle('syncRoomContext:auto-release', {
        triggerEvent: 'snapshot:room-inactive-or-completed',
        targetMeetingId: nextActiveId,
        operationType: 'cleanup'
      });
      resetPeerResources();
    } else if (state.remoteUid && !isUserCurrentlyActiveInRoom(state.remoteUid)) {
      const leftName = state.remoteName || getParticipantName(state.remoteUid);
      resetPeerResources();
      UI.showToast(`${leftName} left the meeting room. Call ended.`, 'info');
    }
  }

  syncSignalSubscription();
  updateUiInPlace();
}

export function cleanup(options = {}) {
  const triggerEvent = (options && options.triggerEvent) || 'webrtc:cleanup';
  if (state.isCleaningUp) {
    return;
  }
  const hasAnythingActive = Boolean(
    state.activeMeetingRoomId ||
      state.meeting ||
      state.signalsUnsub ||
      state.pc ||
      state.localStream ||
      state.remoteStream ||
      state.callStatus !== 'idle' ||
      state.slotEl
  );
  if (!hasAnythingActive) {
    return;
  }

  state.isCleaningUp = true;
  try {
    logWebRtcLifecycle('WebRTC.cleanup', {
      triggerEvent,
      targetMeetingId: state.activeMeetingRoomId || (state.meeting && state.meeting.id) || null,
      operationType: 'cleanup'
    });

    // Release ONLY local media, peer connection, and listeners — NEVER write to Firestore during cleanup
    resetPeerResources();
    if (state.signalsUnsub) {
      state.signalsUnsub();
      state.signalsUnsub = null;
    }
    if (state.slotEl) {
      state.slotEl.innerHTML = '';
    }
    state.subscribedMeetingId = null;
    state.subscribedUid = null;
    state.activeMeetingRoomId = null;
    state.roomSessionToken += 1;
    state.slotEl = null;
    state.meeting = null;
    state.participants = [];
    state.session = null;
    state.isInRoom = false;
    state.isCompleted = false;
    state.errorBanner = '';
    state.processedSignalIds.clear();
  } finally {
    state.isCleaningUp = false;
  }
}

window.addEventListener('beforeunload', () => {
  cleanup({ triggerEvent: 'window:beforeunload' });
});
window.addEventListener('pagehide', () => {
  cleanup({ triggerEvent: 'window:pagehide' });
});

export const WebRTC = {
  syncRoomContext,
  hangupActiveCall,
  cleanup
};

window.CTM = window.CTM || {};
window.CTM.WebRTC = WebRTC;
