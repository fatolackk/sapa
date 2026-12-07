const el = Object.fromEntries(
  [...document.querySelectorAll('[id]:not(symbol)')].map((node) => [node.id, node])
);
const state = {
  rooms: readRooms(),
  room: null,
  peer: null,
  after: 0,
  lastDate: '',
  online: false,
  sending: false,
  syncId: 0,
  syncTimer: 0,
  session: null,
  ignoredCall: '',
  draftCall: null,
  stream: null,
  rtc: null,
  working: false,
  callError: '',
  ice: [],
  muted: false,
  videoHidden: false
};
const inviteParts = /^#undangan=([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
const invitation = inviteParts && { room: inviteParts[1], invite: inviteParts[2] };
let toastTimer;
let ringTimer;
let audioContext;

function readRooms() {
  try { return JSON.parse(localStorage.getItem('sapa.rooms') || '{}') || {}; }
  catch { return {}; }
}

function saveRooms() {
  try { localStorage.setItem('sapa.rooms', JSON.stringify(state.rooms)); }
  catch { notify('Browser tidak bisa menyimpan akses ruang ini.'); }
}

function notify(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4600);
}

function node(tag, className, text) {
  const item = document.createElement(tag);
  item.className = className;
  if (text) item.textContent = text;
  return item;
}

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0]).join('').toLocaleUpperCase('id');
}

async function api(path, { room, data } = {}) {
  const headers = {};
  if (room) headers.Authorization = 'Bearer ' + room.token;
  if (data) headers['Content-Type'] = 'application/json';
  const result = await fetch(path, {
    method: data ? 'POST' : 'GET',
    headers,
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(8500),
    cache: 'no-store'
  });
  const payload = await result.json();
  if (!result.ok) throw Object.assign(new Error(payload.error || 'Server sedang bermasalah.'), { status: result.status });
  return payload;
}

function roomApi(route, data, room = state.room) {
  return api('/api/rooms/' + room.room + '/' + route, { room, data });
}

function showRooms() {
  const items = Object.values(state.rooms).reverse();
  el['room-list'].replaceChildren(...items.map((room) => {
    const item = node('li', '');
    const button = node('button', 'room-item');
    button.type = 'button';
    if (state.room === room) button.setAttribute('aria-current', 'true');
    button.append(node('span', 'avatar', room.peerName ? initials(room.peerName) : 'S'));
    const title = node('span', '');
    title.append(node('strong', '', room.peerName || 'Ruang baru'));
    title.append(node('small', '', room.peerName ? 'Obrolan pribadi' : 'Menunggu teman'));
    button.append(title);
    button.addEventListener('click', () => openRoom(room));
    item.append(button);
    return item;
  }));
  el['sidebar-empty'].hidden = items.length > 0;
}

function openEntry(invite = null) {
  closeCallLocally();
  state.syncId++;
  clearTimeout(state.syncTimer);
  state.room = null;
  state.peer = null;
  state.sending = false;
  el.welcome.hidden = false;
  el.conversation.hidden = true;
  el.app.dataset.view = 'entry';
  el['entry-form'].dataset.join = invite ? 'yes' : 'no';
  el['entry-back'].hidden = !Object.keys(state.rooms).length;
  el['welcome-title'].textContent = invite ? 'Masuk ke ruang chat' : 'Sapa dari mana aja.';
  el['welcome-description'].textContent = invite
    ? 'Tulis namamu untuk menerima undangan.'
    : 'Kirim pesan, telepon dengan suara HD, atau ngobrol lewat video. Buat ruang berdua dan bagikan undangannya.';
  el['entry-submit'].textContent = invite ? 'Gabung ruang' : 'Buat ruang';
  el['entry-error'].hidden = true;
  showRooms();
}

function openRoom(room) {
  closeCallLocally();
  state.syncId++;
  clearTimeout(state.syncTimer);
  state.room = room;
  state.peer = room.peerName ? { name: room.peerName, online: false } : null;
  state.after = 0;
  state.lastDate = '';
  state.ignoredCall = '';
  state.online = false;
  state.sending = false;
  el.draft.value = '';
  delete el.draft.dataset.body;
  delete el.draft.dataset.message;
  el.draft.style.height = '';
  el.messages.replaceChildren();
  el['invite-link'].hidden = true;
  el.welcome.hidden = true;
  el.conversation.hidden = false;
  el.app.dataset.view = 'room';
  renderRoom();
  showRooms();
  scheduleSync(0);
}

function renderRoom() {
  const peer = state.peer;
  const name = peer?.name || 'Ruang baru';
  el['peer-name'].textContent = name;
  if (peer) el['peer-avatar'].textContent = initials(name);
  else if (!el['peer-avatar'].querySelector('svg')) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#i-chat');
    svg.append(use);
    el['peer-avatar'].replaceChildren(svg);
  }
  el['peer-status'].textContent = !state.online ? 'Menghubungkan…' : peer
    ? (peer.online ? 'Online' : 'Offline') : 'Menunggu teman bergabung';
  el['peer-status'].classList.toggle('online', Boolean(state.online && peer?.online));
  el.voice.disabled = el.video.disabled = !state.online || !peer?.online;
  el.send.disabled = state.sending || !el.draft.value.trim();
  el.intro.hidden = el.messages.childElementCount > 0;
  el['intro-title'].textContent = peer ? 'Mulai obrolan' : 'Undang temanmu';
  el['intro-description'].textContent = peer ? 'Kirim pesan pertama di bawah.' : 'Salin tautan ruang ini dan kirim ke satu teman.';
  el.copy.hidden = Boolean(peer || !state.room?.invite);
  if (peer) el['invite-link'].hidden = true;
}

function appendMessages(messages) {
  if (!messages.length) return;
  const thread = el.thread;
  const stick = !state.after || thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;
  for (const item of messages) {
    if (item.id <= state.after) continue;
    const time = new Date(item.time);
    const day = time.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    if (state.lastDate !== day) {
      el.messages.append(node('div', 'date-line', day));
      state.lastDate = day;
    }
    const mine = item.member === state.room.id;
    const bubble = node('article', mine ? 'bubble mine' : 'bubble');
    bubble.setAttribute('aria-label', mine ? 'Kamu' : (state.peer?.name || 'Teman'));
    const stamp = node('time', '', time.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }));
    stamp.dateTime = time.toISOString();
    bubble.append(node('p', '', item.body), stamp);
    el.messages.append(bubble);
    state.after = item.id;
  }
  el.intro.hidden = true;
  if (stick || messages.some((item) => item.member === state.room.id)) thread.scrollTop = thread.scrollHeight;
}

function scheduleSync(delay = 0) {
  clearTimeout(state.syncTimer);
  const cycle = ++state.syncId;
  state.syncTimer = setTimeout(() => sync(cycle), delay);
}

async function sync(cycle) {
  if (!state.room || cycle !== state.syncId) return;
  const params = new URLSearchParams({ after: state.after || '', seq: state.rtc?.seq || '', call: state.rtc?.id || '' });
  let delay = 1050;
  try {
    const data = await roomApi('sync?' + params);
    if (cycle !== state.syncId) return;
    state.online = true;
    state.peer = data.members.find((member) => member.id !== state.room.id) || null;
    state.ice = data.iceServers;
    const peerName = state.peer?.name || '';
    if (peerName !== (state.room.peerName || '')) {
      state.room.peerName = peerName;
      saveRooms();
      showRooms();
    }
    appendMessages(data.messages);
    renderRoom();
    updateCall(data.call, data.signals);
    if (state.session?.status === 'accepted' && state.rtc?.peer.connectionState !== 'connected') delay = 430;
    if (data.messages.length === 150) delay = 350;
  } catch (error) {
    if (cycle !== state.syncId) return;
    state.online = false;
    renderRoom();
    el['peer-status'].textContent = error.status === 401 ? 'Akses ruang berakhir' : 'Tersambung ulang…';
    if (error.status === 401) return;
    delay = 2300;
  }
  if (cycle === state.syncId) state.syncTimer = setTimeout(() => sync(cycle), delay);
}

el['entry-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = el.name.value.trim();
  if (!name) return;
  el['entry-submit'].disabled = true;
  el['entry-error'].hidden = true;
  try {
    const room = await api('/api/rooms', { data: {
      name, ...(el['entry-form'].dataset.join === 'yes' ? invitation : {})
    } });
    state.rooms[room.room] = room;
    saveRooms();
    if (location.hash) history.replaceState(null, '', location.pathname);
    openRoom(room);
  } catch (error) {
    el['entry-error'].textContent = error.message || 'Gagal masuk ke ruang.';
    el['entry-error'].hidden = false;
  } finally {
    el['entry-submit'].disabled = false;
  }
});

el['new-room'].addEventListener('click', () => {
  openEntry();
  el.name.focus();
});
el.back.addEventListener('click', () => { el.app.dataset.view = 'list'; });
el['entry-back'].addEventListener('click', () => { el.app.dataset.view = 'list'; });

el.copy.addEventListener('click', async () => {
  const { room, invite } = state.room;
  const url = location.origin + '/#undangan=' + room + '.' + invite;
  try {
    await navigator.clipboard.writeText(url);
    notify('Undangan disalin. Kirim ke temanmu.');
  } catch {
    el['invite-link'].hidden = false;
    el['invite-link'].value = url;
    el['invite-link'].focus();
    el['invite-link'].select();
  }
});

el['message-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = el.draft.value.trim();
  if (!body || state.sending) return;
  const room = state.room;
  state.sending = true;
  const requestId = el.draft.dataset.body === body ? el.draft.dataset.message : randomId();
  el.draft.dataset.body = body;
  el.draft.dataset.message = requestId;
  renderRoom();
  try {
    await roomApi('message', { body, id: requestId }, room);
    if (room !== state.room) return;
    if (el.draft.value.trim() === body) {
      el.draft.value = '';
      el.draft.style.height = '';
    }
    delete el.draft.dataset.message;
    delete el.draft.dataset.body;
    scheduleSync();
  } catch (error) {
    notify(error.message || 'Gagal mengirim pesan.');
  } finally {
    if (room === state.room) {
      state.sending = false;
      renderRoom();
    }
  }
});

function randomId() {
  const a = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return [a.slice(0, 8), a.slice(8, 12), a.slice(12, 16), a.slice(16, 20), a.slice(20)].join('-');
}

el.draft.addEventListener('input', () => {
  el.draft.style.height = 'auto';
  el.draft.style.height = Math.min(145, el.draft.scrollHeight + 2) + 'px';
  el.send.disabled = state.sending || !el.draft.value.trim();
});
el.draft.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    el['message-form'].requestSubmit();
  }
});

function openDial(mode) {
  if (state.session) return;
  state.draftCall = mode;
  state.callError = '';
  renderCall();
}

function renderCall() {
  const call = state.session;
  const draft = !call && state.draftCall;
  const incoming = call?.status === 'ringing' && call.callee === state.room.id;
  const accepted = call?.status === 'accepted';
  const connected = state.rtc?.peer.connectionState === 'connected';
  const mode = call?.mode || state.draftCall;
  if (!draft && !call) {
    setRinging(false);
    if (el['call-dialog'].open) el['call-dialog'].close();
    return;
  }
  const name = state.peer?.name || 'Teman';
  const profile = call?.profile || el.profile.value;
  const type = mode === 'video' ? 'Video call' : 'Panggilan suara';
  setRinging(incoming && !state.working);
  const mediaMode = profile === 'music' ? 'Mode Musik' : 'Suara HD';
  el['call-name'].textContent = name;
  el['call-avatar'].textContent = initials(name);
  el['call-status'].textContent = incoming ? type + ' masuk' : accepted
    ? (connected ? type + ' tersambung' : 'Menyambungkan…')
    : (draft ? type : 'Memanggil…');
  el['call-note'].textContent = state.callError || (profile === 'music'
    ? (draft || incoming ? 'Mode Musik · Pakai earphone untuk mengurangi gema.' : mediaMode)
    : mediaMode);
  el['profile-picker'].hidden = !draft;
  el['call-start'].hidden = !draft;
  el['call-start'].disabled = state.working;
  el.profile.disabled = state.working;
  el.accept.hidden = !incoming;
  el.accept.disabled = state.working;
  el.mute.hidden = !accepted;
  el.camera.hidden = !(accepted && mode === 'video');
  el.end.disabled = state.working;
  el.end.textContent = draft ? 'Batal' : incoming ? 'Tolak' : 'Akhiri';
  el.mute.setAttribute('aria-pressed', String(state.muted));
  el.mute.setAttribute('aria-label', state.muted ? 'Nyalakan mikrofon' : 'Bisukan mikrofon');
  el.camera.setAttribute('aria-pressed', String(state.videoHidden));
  el.camera.setAttribute('aria-label', state.videoHidden ? 'Nyalakan kamera' : 'Matikan kamera');
  el['local-media'].hidden = !(accepted && mode === 'video' && state.stream && !state.videoHidden);
  el['call-panel'].classList.toggle('video-on', Boolean(connected && mode === 'video'));
  if (!el['call-dialog'].open) el['call-dialog'].showModal();
}

function setRinging(on) {
  if (!on) {
    clearInterval(ringTimer);
    ringTimer = null;
    return;
  }
  if (ringTimer) return;
  const ring = () => {
    if (audioContext?.state !== 'running') return;
    for (const [offset, frequency] of [[0, 520], [0.19, 660]]) {
      const start = audioContext.currentTime + offset;
      const tone = audioContext.createOscillator();
      const gain = audioContext.createGain();
      tone.frequency.value = frequency;
      tone.connect(gain).connect(audioContext.destination);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.07, start + 0.035);
      gain.gain.linearRampToValueAtTime(0, start + 0.16);
      tone.start(start);
      tone.stop(start + 0.17);
    }
  };
  ring();
  ringTimer = setInterval(ring, 2800);
}

async function acquireMedia(mode, profile) {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    throw new Error('Buka Sapa lewat HTTPS atau localhost untuk memakai mikrofon dan kamera.');
  }
  const voice = profile === 'voice';
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: voice, autoGainControl: voice, noiseSuppression: voice,
      channelCount: { ideal: voice ? 1 : 2 }, sampleRate: { ideal: 48000 }
    },
    video: mode === 'video' ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } : false
  });
  stream.getAudioTracks()[0].contentHint = voice ? 'speech' : 'music';
  return stream;
}

function callError(error) {
  const messages = {
    NotAllowedError: 'Aktifkan izin mikrofon atau kamera di browser, lalu coba lagi.',
    NotFoundError: 'Mikrofon atau kamera tidak ditemukan.',
    NotReadableError: 'Mikrofon atau kamera sedang dipakai aplikasi lain.'
  };
  return messages[error.name] || error.message || 'Panggilan gagal tersambung.';
}

async function beginCall(accepting) {
  if (state.working) return;
  const from = state.session;
  const mode = from?.mode || state.draftCall;
  const profile = from?.profile || el.profile.value;
  const room = state.room;
  if (!mode || !room || (accepting && !from)) return;
  state.working = true;
  state.callError = '';
  renderCall();
  let stream;
  try {
    stream = await acquireMedia(mode, profile);
    if (room !== state.room || (accepting && from.id !== state.session?.id)) return;
    state.stream = stream;
    const session = await roomApi('call', accepting
      ? { action: 'accept', id: from.id }
      : { action: 'start', mode, profile }, room);
    if (room !== state.room) return;
    state.session = session;
    state.draftCall = null;
    if (mode === 'video') el['local-media'].srcObject = stream;
    stream = null;
    scheduleSync();
  } catch (error) {
    state.callError = callError(error);
  } finally {
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
      if (state.stream === stream) state.stream = null;
    }
    state.working = false;
    renderCall();
  }
}

function closeCallLocally() {
  const rtc = state.rtc;
  state.rtc = null;
  if (rtc) {
    clearTimeout(rtc.timeout);
    rtc.peer.onconnectionstatechange = null;
    rtc.peer.onicecandidate = null;
    rtc.peer.ontrack = null;
    rtc.peer.close();
  }
  state.stream?.getTracks().forEach((track) => track.stop());
  state.stream = null;
  el['remote-media'].srcObject = null;
  el['local-media'].srcObject = null;
  el['play-audio'].hidden = true;
  state.session = null;
  state.draftCall = null;
  state.callError = '';
  state.muted = false;
  state.videoHidden = false;
  renderCall();
}

async function hangUp() {
  if (state.working) return;
  const call = state.session;
  const room = state.room;
  closeCallLocally();
  if (!call) return;
  state.ignoredCall = call.id;
  try {
    const action = call.status === 'ringing' && call.callee === room.id ? 'decline' : 'end';
    await roomApi('call', { action, id: call.id }, room);
  } catch (error) {
    if (error.status !== 409) notify(error.message);
  } finally {
    if (room === state.room) scheduleSync();
  }
}

function updateCall(call, signals) {
  if (call?.id === state.ignoredCall) return;
  if (!call || call.status === 'ended') {
    if (state.session && !state.working) {
      const reasons = { declined: 'Panggilan ditolak.', missed: 'Panggilan tidak dijawab.', disconnected: 'Koneksi panggilan terputus.' };
      closeCallLocally();
      notify(reasons[call?.reason] || 'Panggilan berakhir.');
    }
    return;
  }
  if (state.session && state.session.id !== call.id) closeCallLocally();
  state.session = call;
  state.draftCall = null;
  if (call.status === 'accepted' && !state.working) {
    if (state.stream) {
      try {
        if (!state.rtc) makeConnection(call);
        takeSignals(state.rtc, signals);
      } catch (error) {
        failConnection(error);
      }
    } else {
      hangUp();
      notify('Panggilan sebelumnya terputus.');
    }
  }
  renderCall();
}

function failConnection(error) {
  if (!state.session) return;
  notify(error.message || 'Panggilan gagal tersambung. Coba jaringan lain.');
  hangUp();
}

function makeConnection(call) {
  const peer = new RTCPeerConnection({ iceServers: state.ice });
  const rtc = {
    id: call.id, peer, room: state.room, seq: 0,
    localCandidates: [], remoteCandidates: [],
    sending: Promise.resolve(), receiving: Promise.resolve(), sentDescription: false, timeout: 0
  };
  state.rtc = rtc;
  const remote = new MediaStream();
  peer.ontrack = (event) => {
    remote.addTrack(event.track);
    if (el['remote-media'].srcObject !== remote) el['remote-media'].srcObject = remote;
    playRemote();
  };
  peer.onicecandidate = (event) => {
    const value = event.candidate?.toJSON() ?? { candidate: '' };
    if (rtc.sentDescription) queueSignal(rtc, 'candidate', value);
    else rtc.localCandidates.push(value);
  };
  const timeout = () => {
    if (rtc === state.rtc && peer.connectionState !== 'connected') {
      failConnection(new Error('Koneksi panggilan gagal. Coba jaringan lain.'));
    }
  };
  rtc.timeout = setTimeout(timeout, 25_000);
  peer.onconnectionstatechange = () => {
    if (rtc !== state.rtc) return;
    if (peer.connectionState === 'failed') timeout();
    if (peer.connectionState === 'connected') clearTimeout(rtc.timeout);
    if (peer.connectionState === 'disconnected') {
      clearTimeout(rtc.timeout);
      rtc.timeout = setTimeout(timeout, 12_000);
    }
    renderCall();
  };

  for (const track of state.stream.getTracks()) {
    const sender = peer.addTrack(track, state.stream);
    if (track.kind !== 'audio') continue;
    const codecs = RTCRtpReceiver.getCapabilities?.('audio')?.codecs || [];
    const opus = codecs.filter((codec) => codec.mimeType.toLowerCase() === 'audio/opus');
    const transceiver = peer.getTransceivers().find((item) => item.sender === sender);
    if (opus.length) transceiver?.setCodecPreferences?.([...opus, ...codecs.filter((codec) => !opus.includes(codec))]);
  }
  if (call.caller === rtc.room.id) sendDescription(rtc).catch((error) => {
    if (rtc === state.rtc) failConnection(error);
  });
}

function takeSignals(rtc, signals) {
  for (const signal of signals) {
    if (signal.seq <= rtc.seq) continue;
    rtc.seq = signal.seq;
    rtc.receiving = rtc.receiving.then(async () => {
      if (state.rtc !== rtc) return;
      if (signal.kind === 'candidate') {
        if (rtc.peer.remoteDescription) await rtc.peer.addIceCandidate(signal.value);
        else rtc.remoteCandidates.push(signal.value);
        return;
      }
      await rtc.peer.setRemoteDescription(signal.value);
      for (const candidate of rtc.remoteCandidates.splice(0)) await rtc.peer.addIceCandidate(candidate);
      if (signal.kind === 'offer') await sendDescription(rtc);
      else await setAudioBitrate(rtc);
    }).catch((error) => {
      if (state.rtc === rtc) failConnection(error);
    });
  }
}

async function setAudioBitrate(rtc) {
  const sender = rtc.peer.getSenders().find((item) => item.track?.kind === 'audio');
  const config = sender?.getParameters();
  if (config?.encodings?.length) {
    config.encodings[0].maxBitrate = state.session?.profile === 'music' ? 128_000 : 96_000;
    try { await sender.setParameters(config); } catch { /* Browser default remains usable. */ }
  }
}

async function sendDescription(rtc) {
  await rtc.peer.setLocalDescription();
  const desc = rtc.peer.localDescription.toJSON();
  desc.sdp = opusPreferences(desc.sdp, state.session?.profile);
  queueSignal(rtc, desc.type, desc);
  rtc.sentDescription = true;
  for (const candidate of rtc.localCandidates.splice(0)) queueSignal(rtc, 'candidate', candidate);
  if (desc.type === 'answer') await setAudioBitrate(rtc);
}

function opusPreferences(sdp, profile) {
  const lines = sdp.split('\r\n');
  const opusIndex = lines.findIndex((line) => /^a=rtpmap:\d+ opus\/48000(?:\/\d+)?$/i.test(line));
  if (opusIndex === -1) return sdp;
  const payload = /^a=rtpmap:(\d+)/.exec(lines[opusIndex])[1];
  const prefix = 'a=fmtp:' + payload + ' ';
  const fmtIndex = lines.findIndex((line) => line.startsWith(prefix));
  const fmt = new URLSearchParams(fmtIndex < 0 ? '' : lines[fmtIndex].slice(prefix.length).replaceAll(';', '&'));
  const music = profile === 'music';
  fmt.set('maxaveragebitrate', music ? '128000' : '96000');
  fmt.set('stereo', music ? '1' : '0');
  fmt.set('sprop-stereo', music ? '1' : '0');
  fmt.set('useinbandfec', '1');
  const line = prefix + fmt.toString().replaceAll('&', ';');
  if (fmtIndex < 0) lines.splice(opusIndex + 1, 0, line);
  else lines[fmtIndex] = line;
  return lines.join('\r\n');
}

function queueSignal(rtc, kind, value) {
  rtc.sending = rtc.sending.then(async () => {
    if (rtc === state.rtc) await roomApi('signal', { call: rtc.id, kind, value }, rtc.room);
  }).catch((error) => {
    if (rtc === state.rtc) failConnection(error);
  });
}

async function playRemote() {
  try {
    await el['remote-media'].play();
    el['play-audio'].hidden = true;
  } catch {
    el['play-audio'].hidden = !state.session;
  }
}

el.voice.addEventListener('click', () => openDial('voice'));
el.video.addEventListener('click', () => openDial('video'));
el.profile.addEventListener('change', renderCall);
el['call-start'].addEventListener('click', () => beginCall(false));
el.accept.addEventListener('click', () => beginCall(true));
el.end.addEventListener('click', hangUp);
el['call-dialog'].addEventListener('cancel', (event) => {
  event.preventDefault();
  hangUp();
});
el['play-audio'].addEventListener('click', playRemote);
el.mute.addEventListener('click', () => {
  state.muted = !state.muted;
  state.stream?.getAudioTracks().forEach((track) => { track.enabled = !state.muted; });
  renderCall();
});
el.camera.addEventListener('click', () => {
  state.videoHidden = !state.videoHidden;
  state.stream?.getVideoTracks().forEach((track) => { track.enabled = !state.videoHidden; });
  renderCall();
});
window.addEventListener('online', () => { if (state.room) scheduleSync(); });
document.addEventListener('click', () => {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!Audio) return;
  audioContext ||= new Audio();
  if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
}, { once: true });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.room) scheduleSync();
});

if (invitation && !state.rooms[invitation.room]) openEntry(invitation);
else {
  const room = (invitation && state.rooms[invitation.room]) || Object.values(state.rooms).at(-1);
  if (location.hash) history.replaceState(null, '', location.pathname);
  if (room) openRoom(room);
  else openEntry();
}
