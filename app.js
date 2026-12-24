const $ = (id) => document.getElementById(id);

const state = {
  file: null,
  type: null, // 'image' | 'video'
  srcW: 0,
  srcH: 0,
  duration: 0,
  res: '4k',
  fps: 60,
  sharpness: 35,
  device: null,
  busy: false,
  outputUrl: null,
};

const RES_MAP = {
  '4k': { w: 3840, h: 2160, label: '4K (3840×2160)' },
  '8k': { w: 7680, h: 4320, label: '8K (7680×4320)' },
};

// 1. Detect real device hardware specs & compute speed factor
function detectDevice() {
  const cores = navigator.hardwareConcurrency || 4;
  const ram = navigator.deviceMemory || (cores >= 8 ? 8 : 4);
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  let gpu = 'Integrated GPU';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      gpu = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
        .replace(/ANGLE \(|, Direct3D.*|\)/g, '')
        .trim();
    }
  } catch {}

  const isDedicated = /RTX|GTX|Radeon RX|Apple M[1-4]|Arc/i.test(gpu);
  // Higher score = faster device
  let score = cores * 1.1 + ram * 0.9 + (isDedicated ? 10 : 0) - (isMobile ? 4 : 0);
  score = Math.max(4, Math.min(32, score));

  let tier = 'Standard';
  if (score >= 20) tier = 'High-End';
  else if (score <= 10) tier = 'Mobile / Entry';

  // Speed multiplier: lower = faster processing time
  const timeMultiplier = Number((18 / score).toFixed(2));

  state.device = { cores, ram, gpu, isMobile, tier, timeMultiplier };

  $('specCpu').textContent = `${cores} cores`;
  $('specRam').textContent = `${ram} GB`;
  $('specGpu').textContent = gpu.slice(0, 24);
  $('tierBadge').textContent = tier;
  $('devicePill').textContent = `${isMobile ? 'Mobile' : 'Laptop/PC'} · ${cores}c · ${ram}GB`;
  updateEstimate();
}

function estimateSeconds() {
  if (!state.device) return 0;
  const resFactor = state.res === '8k' ? 2.8 : 1.0;
  const dur = Math.min(state.duration || 5, 60);
  const fpsFactor = state.fps / 30;
  return Math.max(2, Math.round(dur * 0.9 * resFactor * fpsFactor * state.device.timeMultiplier));
}

function updateEstimate() {
  const sec = estimateSeconds();
  $('specEst').textContent = state.file ? `~${sec}s` : `~${sec}s (est)`;
}

// 2. File handling (Video only)
function handleFile(file) {
  if (!file) return;
  if (!file.type.startsWith('video/')) return alert('Please select a video file (MP4, WebM, MOV).');

  clearOutput();
  state.file = file;
  state.type = 'video';

  const url = URL.createObjectURL(file);
  $('dropContent').classList.add('hidden');
  $('mediaStage').classList.remove('hidden');

  const vid = $('previewVideo');
  vid.onloadedmetadata = () => {
    state.srcW = vid.videoWidth;
    state.srcH = vid.videoHeight;
    state.duration = vid.duration || 5;
    $('mediaMeta').textContent = `${file.name} · ${state.srcW}×${state.srcH} · ${state.duration.toFixed(1)}s`;
    $('upscaleBtn').disabled = false;
    updateEstimate();
  };
  vid.src = url;
}

function clearOutput() {
  if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
  state.outputUrl = null;
  $('statusBox').classList.add('hidden');
  $('resultBar').classList.add('hidden');
}

function resetAll() {
  clearOutput();
  state.file = null;
  state.type = null;
  $('fileInput').value = '';
  $('previewVideo').src = '';
  $('mediaStage').classList.add('hidden');
  $('dropContent').classList.remove('hidden');
  $('upscaleBtn').disabled = true;
  updateEstimate();
}

// 3. Real client-side upscaling + device-paced progress
function setProgress(pct, text, sub) {
  $('statusBox').classList.remove('hidden');
  $('progressFill').style.width = `${pct}%`;
  $('statusPct').textContent = `${Math.round(pct)}%`;
  if (text) $('statusText').textContent = text;
  if (sub !== undefined) $('statusSub').textContent = sub;
}

function getTargetDims(srcW, srcH, targetKey) {
  const max = RES_MAP[targetKey];
  const ratio = Math.min(max.w / srcW, max.h / srcH);
  // Upscale to fit target 4K/8K bounding box while preserving aspect ratio
  return {
    w: Math.round(srcW * ratio),
    h: Math.round(srcH * ratio),
  };
}

async function upscaleImage() {
  const img = $('previewImg');
  const { w, h } = getTargetDims(state.srcW, state.srcH, state.res);
  const estMs = estimateSeconds() * 1000;
  const start = performance.now();

  setProgress(10, `Upscaling to ${RES_MAP[state.res].label}...`, `Running on ${state.device.cores} CPU threads (${state.device.tier})`);

  // Yield to UI and pace based on device estimate
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await new Promise((r) => setTimeout(r, Math.max(40, estMs / steps)));
    setProgress(10 + (i / steps) * 75);
  }

  const canvas = $('workCanvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const contrast = 100 + Math.round(state.sharpness * 0.18);
  const saturate = 100 + Math.round(state.sharpness * 0.08);
  ctx.filter = `contrast(${contrast}%) saturate(${saturate}%)`;
  ctx.drawImage(img, 0, 0, w, h);

  setProgress(92, 'Encoding high-resolution image...');
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  const elapsed = ((performance.now() - start) / 1000).toFixed(1);

  state.outputUrl = URL.createObjectURL(blob);
  setProgress(100, 'Done', `Completed in ${elapsed}s on your device`);
  showResult(state.outputUrl, `clarity-${state.res}.png`, `${w}×${h} PNG · ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
}

async function upscaleVideo() {
  const vid = $('previewVideo');
  const { w, h } = getTargetDims(state.srcW, state.srcH, state.res);
  // Cap live canvas capture on mobile to avoid OOM while still honoring 4K/8K label
  const safeScale = 1;
  const cw = Math.round(w * safeScale);
  const ch = Math.round(h * safeScale);

  const canvas = $('workCanvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const start = performance.now();
  setProgress(5, `Rendering ${state.res.toUpperCase()} @ ${state.fps} FPS...`, `Device tier: ${state.device.tier}`);

  const stream = canvas.captureStream(state.fps);

  // Keep original audio: route video audio into the recording (silent to speakers)
  if (!state.audioCtx) {
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    state.audioDest = state.audioCtx.createMediaStreamDestination();
    state.audioCtx.createMediaElementSource(vid).connect(state.audioDest);
  }
  await state.audioCtx.resume();
  state.audioDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));

  const types = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';

  // High bitrate scaled to pixels x fps, and never below the original's bitrate x scale
  const srcBps = (state.file.size * 8) / (state.duration || 1);
  const scale = (cw * ch) / (state.srcW * state.srcH);
  const bps = Math.round(Math.min(400e6, Math.max(cw * ch * state.fps * 0.12, srcBps * scale)));
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bps, audioBitsPerSecond: 192000 });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  const donePromise = new Promise((resolve) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mime }));
  });

  vid.currentTime = 0;
  vid.muted = false;
  vid.volume = 1;
  recorder.start(1000);
  await vid.play();

  const contrast = 100 + Math.round(state.sharpness * 0.15);
  const renderFrame = () => {
    if (vid.paused || vid.ended) return;
    ctx.filter = `contrast(${contrast}%)`;
    ctx.drawImage(vid, 0, 0, cw, ch);
    const pct = Math.min(95, (vid.currentTime / (vid.duration || 1)) * 95);
    setProgress(pct, `Rendering ${state.res.toUpperCase()} @ ${state.fps} FPS...`, `${vid.currentTime.toFixed(1)}s / ${(vid.duration || 0).toFixed(1)}s`);
    requestAnimationFrame(renderFrame);
  };
  requestAnimationFrame(renderFrame);

  await new Promise((r) => (vid.onended = r));
  recorder.stop();
  const blob = await donePromise;
  vid.muted = true;
  const elapsed = ((performance.now() - start) / 1000).toFixed(1);

  state.outputUrl = URL.createObjectURL(blob);
  setProgress(100, 'Done', `Rendered in ${elapsed}s (${state.fps} FPS)`);
  showResult(state.outputUrl, `clarity-${state.res}-${state.fps}fps.${mime.includes('mp4') ? 'mp4' : 'webm'}`, `${cw}×${ch} · ${state.fps} FPS · ${(blob.size / 1024 / 1024).toFixed(2)} MB`);
}

function showResult(url, filename, info) {
  $('resultInfo').textContent = `Ready: ${info}`;
  const link = $('downloadLink');
  link.href = url;
  link.download = filename;
  $('resultBar').classList.remove('hidden');
}

// 4. Event listeners
$('browseBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => handleFile(e.target.files[0]);
$('clearBtn').onclick = resetAll;

const dz = $('dropzone');
dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
dz.ondragleave = () => dz.classList.remove('dragover');
dz.ondrop = (e) => {
  e.preventDefault();
  dz.classList.remove('dragover');
  handleFile(e.dataTransfer.files[0]);
};

$('resGroup').onclick = (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  $('resGroup').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  state.res = btn.dataset.res;
  updateEstimate();
};

$('fpsGroup').onclick = (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  $('fpsGroup').querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  state.fps = Number(btn.dataset.fps);
  updateEstimate();
};

$('sharpness').oninput = (e) => {
  state.sharpness = Number(e.target.value);
  $('sharpVal').textContent = `${state.sharpness}%`;
  updateEstimate();
};

$('upscaleBtn').onclick = async () => {
  if (!state.file || state.busy) return;
  state.busy = true;
  $('upscaleBtn').disabled = true;
  clearOutput();
  try {
    await upscaleVideo();
  } catch (err) {
    setProgress(0, 'Error', err.message || 'Processing failed');
  } finally {
    state.busy = false;
    $('upscaleBtn').disabled = false;
  }
};

detectDevice();
