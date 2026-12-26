import { Muxer, ArrayBufferTarget } from 'https://cdn.jsdelivr.net/npm/mp4-muxer@5/+esm';

const $ = (id) => document.getElementById(id);
const state = { file: null, srcW: 0, srcH: 0, duration: 0, res: '4k', fps: 60, sharpness: 35, device: null, busy: false, outputUrl: null };
const RES_MAP = { '4k': { w: 3840, h: 2160, label: '4K' }, '8k': { w: 7680, h: 4320, label: '8K' } };
const vid = $('previewVideo');

// ---------- Device detection ----------
function detectDevice() {
  const cores = navigator.hardwareConcurrency || 4;
  const ram = navigator.deviceMemory || (cores >= 8 ? 8 : 4);
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  let gpu = 'Integrated GPU';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) gpu = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL).replace(/ANGLE \(|, Direct3D.*|\)/g, '').trim();
  } catch {}
  const dedicated = /RTX|GTX|Radeon RX|Apple M\d|Arc/i.test(gpu);
  const score = Math.max(4, Math.min(32, cores * 1.1 + ram * 0.9 + (dedicated ? 10 : 0) - (isMobile ? 4 : 0)));
  const tier = score >= 20 ? 'High-End' : score <= 10 ? 'Mobile / Entry' : 'Standard';
  state.device = { cores, ram, gpu, isMobile, tier, mult: 18 / score };
  $('specCpu').textContent = `${cores} cores`;
  $('specRam').textContent = `${ram} GB`;
  $('specGpu').textContent = gpu.slice(0, 24);
  $('tierBadge').textContent = tier;
  $('devicePill').textContent = `${isMobile ? 'Mobile' : 'Laptop/PC'} · ${cores}c · ${ram}GB`;
  updateEstimate();
}

function estimateSeconds() {
  const frames = Math.min(state.duration || 5, 600) * state.fps;
  const px = (state.res === '8k' ? 4 : 1) * ($('aiToggle').checked ? 15 : 1);
  return Math.max(2, Math.round(frames * 0.03 * px * state.device.mult));
}
function updateEstimate() {
  const s = estimateSeconds();
  $('specEst').textContent = s > 90 ? `~${Math.round(s / 60)} min` : `~${s}s`;
}

// ---------- File handling ----------
function handleFile(file) {
  if (!file || !file.type.startsWith('video/')) return alert('Please select a video file (MP4, WebM, MOV).');
  clearOutput();
  state.file = file;
  $('dropContent').classList.add('hidden');
  $('mediaStage').classList.remove('hidden');
  vid.onloadedmetadata = () => {
    state.srcW = vid.videoWidth;
    state.srcH = vid.videoHeight;
    state.duration = vid.duration || 5;
    $('mediaMeta').textContent = `${file.name} · ${state.srcW}×${state.srcH} · ${state.duration.toFixed(1)}s`;
    $('upscaleBtn').disabled = false;
    updateEstimate();
  };
  vid.src = URL.createObjectURL(file);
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
  $('fileInput').value = '';
  vid.removeAttribute('src');
  $('mediaStage').classList.add('hidden');
  $('dropContent').classList.remove('hidden');
  $('upscaleBtn').disabled = true;
}
function setProgress(pct, text, sub) {
  $('statusBox').classList.remove('hidden');
  $('progressFill').style.width = `${pct}%`;
  $('statusPct').textContent = `${Math.round(pct)}%`;
  if (text) $('statusText').textContent = text;
  if (sub !== undefined) $('statusSub').textContent = sub;
}

// ---------- Helpers ----------
const even = (n) => Math.round(n / 2) * 2;
function targetDims() {
  // Always a FULL 4K/8K frame (orientation-matched); video is fitted inside, black bars if aspect differs
  const [W, H] = state.res === '8k' ? [7680, 4320] : [3840, 2160];
  const portrait = state.srcH > state.srcW;
  const w = portrait ? H : W, h = portrait ? W : H;
  const r = Math.min(w / state.srcW, h / state.srcH);
  return { w, h, fx: (state.srcW * r) / w, fy: (state.srcH * r) / h };
}
function seek(t) {
  return new Promise((res) => {
    if (Math.abs(vid.currentTime - t) < 1e-4) return res();
    vid.onseeked = () => res();
    vid.currentTime = t;
  });
}
// Measure the source frame rate from real decoded frames
async function detectSourceFps() {
  if (!vid.requestVideoFrameCallback) return 30;
  vid.muted = true;
  await seek(0);
  const times = [];
  await vid.play();
  await new Promise((done) => {
    const cb = (_, m) => { times.push(m.mediaTime); times.length < 15 ? vid.requestVideoFrameCallback(cb) : done(); };
    vid.requestVideoFrameCallback(cb);
    setTimeout(done, 3000);
  });
  vid.pause();
  const d = times.slice(1).map((t, i) => t - times[i]).filter((x) => x > 0.001).sort((a, b) => a - b);
  if (!d.length) return 30;
  const fps = 1 / d[Math.floor(d.length / 2)];
  const common = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 120];
  return common.reduce((a, b) => (Math.abs(b - fps) < Math.abs(a - fps) ? b : a));
}

// ---------- WebGL: bicubic upscale + frame blending + sharpening ----------
function createGL(w, h, fx = 1, fy = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true, premultipliedAlpha: false });
  if (!gl) throw new Error('WebGL not available');
  const max = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
  if (w > max[0] || h > max[1]) throw new Error(`This device's GPU supports up to ${max[0]}×${max[1]}. Try 4K.`);
  const vs = `attribute vec2 p; varying vec2 uv0; void main(){ uv0=vec2(p.x*.5+.5, .5-p.y*.5); gl_Position=vec4(p,0,1); }`;
  const fs = `precision highp float;
  uniform sampler2D A, B; uniform vec2 src, fit; uniform float w, sharp; varying vec2 uv0;
  vec4 cub(float x){ float x2=x*x, x3=x2*x; vec4 r;
    r.x=-x3+3.*x2-3.*x+1.; r.y=3.*x3-6.*x2+4.; r.z=-3.*x3+3.*x2+3.*x+1.; r.w=x3; return r/6.; }
  vec4 bicubic(sampler2D t, vec2 c){
    c = c*src - .5; vec2 f = fract(c); c -= f;
    vec4 xc = cub(f.x), yc = cub(f.y);
    vec4 cc = c.xxyy + vec2(-.5, 1.5).xyxy;
    vec4 s = vec4(xc.xz+xc.yw, yc.xz+yc.yw);
    vec4 o = (cc + vec4(xc.yw, yc.yw)/s) / src.xxyy;
    vec4 s0=texture2D(t,o.xz), s1=texture2D(t,o.yz), s2=texture2D(t,o.xw), s3=texture2D(t,o.yw);
    float sx=s.x/(s.x+s.y), sy=s.z/(s.z+s.w);
    return mix(mix(s3,s2,sx), mix(s1,s0,sx), sy); }
  vec4 px(vec2 c){ return mix(bicubic(A,c), bicubic(B,c), w); }
  void main(){
    vec2 uv = (uv0 - .5) / fit + .5;
    if (uv.x < 0. || uv.y < 0. || uv.x > 1. || uv.y > 1.) { gl_FragColor = vec4(0.,0.,0.,1.); return; }
    vec2 d = 1./src;
    vec4 c = px(uv);
    vec4 blur = (px(uv+vec2(d.x,0.))+px(uv-vec2(d.x,0.))+px(uv+vec2(0.,d.y))+px(uv-vec2(0.,d.y)))*.25;
    gl_FragColor = vec4(clamp(c.rgb + (c.rgb-blur.rgb)*sharp, 0., 1.), 1.);
  }`;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog);
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const mkTex = () => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach((p) => gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE));
    [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach((p) => gl.texParameteri(gl.TEXTURE_2D, p, gl.LINEAR));
    return t;
  };
  const tex = [mkTex(), mkTex()];
  const U = (n) => gl.getUniformLocation(prog, n);
  gl.uniform1i(U('A'), 0);
  gl.uniform1i(U('B'), 1);
  gl.uniform2f(U('src'), state.srcW, state.srcH);
  gl.uniform2f(U('fit'), fx, fy);
  gl.uniform1f(U('sharp'), (state.sharpness / 100) * 1.5);
  gl.viewport(0, 0, w, h);
  return {
    canvas,
    tex,
    upload(t, src = vid) { gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); },
    setSrc(sw, sh) { gl.uniform2f(U('src'), sw, sh); },
    draw(ta, tb, weight) {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, ta);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tb);
      gl.uniform1f(U('w'), weight);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

// ---------- Encoder setup ----------
async function pickVideoCodec(w, h, fps, bitrate) {
  const list = [
    ['avc', 'avc1.640034'], ['avc', 'avc1.64003C'], ['avc', 'avc1.64003E'],
    ['hevc', 'hvc1.1.6.L186.B0'], ['vp9', 'vp09.00.61.08'], ['av1', 'av01.0.19M.08'],
  ];
  for (const [mux, codec] of list) {
    const cfg = { codec, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality' };
    if (codec.startsWith('avc')) cfg.avc = { format: 'avc' };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return { mux, cfg }; } catch {}
  }
  throw new Error(`Your browser/GPU can't encode ${w}×${h} @ ${fps} FPS. Try 4K or a lower FPS.`);
}

async function decodeAudio() {
  try {
    const ctx = new AudioContext({ sampleRate: 48000 });
    const buf = await ctx.decodeAudioData(await state.file.arrayBuffer());
    ctx.close();
    return buf;
  } catch { return null; }
}

async function pickAudioCodec(ch) {
  for (const [mux, codec] of [['aac', 'mp4a.40.2'], ['opus', 'opus']]) {
    const cfg = { codec, sampleRate: 48000, numberOfChannels: ch, bitrate: 192000 };
    try { if ((await AudioEncoder.isConfigSupported(cfg)).supported) return { mux, cfg }; } catch {}
  }
  return null;
}

// ---------- Main pipeline ----------
async function upscaleVideo() {
  if (!('VideoEncoder' in window)) throw new Error('Please use the latest Chrome, Edge, or Safari 17+.');
  const start = performance.now();
  const { w, h, fx, fy } = targetDims();
  const fps = state.fps;

  setProgress(1, 'Analyzing video...', 'Measuring source frame rate');
  const srcFps = await detectSourceFps();
  const srcFrames = Math.max(1, Math.floor(state.duration * srcFps));
  const outFrames = Math.max(1, Math.floor(state.duration * fps));
  const bitrate = Math.round(Math.min(200e6, w * h * fps * 0.1));

  const v = await pickVideoCodec(w, h, fps, bitrate);
  const audioBuf = await decodeAudio();
  const ch = audioBuf ? Math.min(2, audioBuf.numberOfChannels) : 0;
  const a = audioBuf ? await pickAudioCodec(ch) : null;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: v.mux, width: w, height: h, frameRate: fps },
    audio: a ? { codec: a.mux, numberOfChannels: ch, sampleRate: 48000 } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  // Audio: re-encode the original track untouched in timing
  if (a) {
    setProgress(2, 'Copying original audio...');
    const enc = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: (e) => console.error(e) });
    enc.configure(a.cfg);
    const len = audioBuf.length, step = 4800;
    for (let i = 0; i < len; i += step) {
      const n = Math.min(step, len - i);
      const data = new Float32Array(n * ch);
      for (let c = 0; c < ch; c++) data.set(audioBuf.getChannelData(c).subarray(i, i + n), c * n);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: n, numberOfChannels: ch, timestamp: Math.round((i / 48000) * 1e6), data });
      enc.encode(ad);
      ad.close();
    }
    await enc.flush();
    enc.close();
  }

  // Video: every output frame is rendered, upscaled, interpolated and encoded
  const gl = createGL(w, h, fx, fy);
  let encErr = null;
  const enc = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: (e) => (encErr = e) });
  enc.configure(v.cfg);

  // AI super-resolution (ESRGAN via TensorFlow.js), loaded on demand
  let ai = null, aiCanvas = null;
  if ($('aiToggle').checked) {
    setProgress(2, 'Loading AI model...', 'First time downloads the ESRGAN model');
    const scale = Math.min(state.srcW, state.srcH) < 720 ? 4 : 2;
    const [{ default: Upscaler }, { default: model }] = await Promise.all([
      import('https://esm.sh/upscaler@1.0.0-beta.19'),
      import(`https://esm.sh/@upscalerjs/esrgan-slim@1.0.0-beta.12/${scale}x`),
    ]);
    ai = new Upscaler({ model });
    aiCanvas = document.createElement('canvas');
    aiCanvas.width = state.srcW * scale;
    aiCanvas.height = state.srcH * scale;
    gl.setSrc(aiCanvas.width, aiCanvas.height);
  }
  const aiCtx = aiCanvas && aiCanvas.getContext('2d');
  const grab = document.createElement('canvas');
  grab.width = state.srcW; grab.height = state.srcH;
  const grabCtx = grab.getContext('2d');

  const loadSrc = async (k, tex) => {
    await seek(Math.min((k + 0.5) / srcFps, state.duration - 0.001));
    if (!ai) return gl.upload(tex);
    grabCtx.drawImage(vid, 0, 0);
    const t = await ai.upscale(grab, { output: 'tensor', patchSize: 128, padding: 4 });
    const [h2, w2] = t.shape;
    const d = await t.data();
    t.dispose();
    const img = aiCtx.createImageData(w2, h2);
    for (let p = 0, q = 0; p < d.length; p += 3, q += 4) {
      img.data[q] = d[p]; img.data[q + 1] = d[p + 1]; img.data[q + 2] = d[p + 2]; img.data[q + 3] = 255;
    }
    aiCtx.putImageData(img, 0, 0);
    gl.upload(tex, aiCanvas);
  };
  let [tA, tB] = gl.tex;
  let ia = -1, ib = -1;
  const gop = Math.round(fps * 2);
  const frameUs = 1e6 / fps;

  for (let i = 0; i < outFrames; i++) {
    if (state.abort) { enc.close(); throw new Error('Stopped by user'); }
    if (encErr) throw encErr;
    const s = (i / fps) * srcFps;
    const fa = Math.min(Math.floor(s), srcFrames - 1);
    const fb = Math.min(fa + 1, srcFrames - 1);
    const weight = fb === fa ? 0 : s - Math.floor(s);

    if (fa !== ia) {
      if (fa === ib) { [tA, tB] = [tB, tA]; [ia, ib] = [ib, ia]; }
      else { await loadSrc(fa, tA); ia = fa; }
    }
    if (weight > 0.001 && fb !== ib) { await loadSrc(fb, tB); ib = fb; }

    gl.draw(tA, weight > 0.001 ? tB : tA, weight > 0.001 ? weight : 0);
    const frame = new VideoFrame(gl.canvas, { timestamp: Math.round(i * frameUs), duration: Math.round(frameUs) });
    enc.encode(frame, { keyFrame: i % gop === 0 });
    frame.close();
    while (enc.encodeQueueSize > 3) await new Promise((r) => setTimeout(r, 2));

    if (i % 3 === 0) {
      drawCompare(gl.canvas);
      const el = (performance.now() - start) / 1000;
      const eta = (el / (i + 1)) * (outFrames - i - 1);
      setProgress(3 + (i / outFrames) * 94, `Upscaling to ${RES_MAP[state.res].label} @ ${fps} FPS`,
        `Frame ${i + 1}/${outFrames} · source ${srcFps} FPS → ${fps} FPS · ~${Math.ceil(eta)}s left`);
    }
  }

  setProgress(98, 'Finalizing MP4...');
  await enc.flush();
  enc.close();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const elapsed = ((performance.now() - start) / 1000).toFixed(1);
  state.outputUrl = URL.createObjectURL(blob);
  setProgress(100, 'Done', `Processed ${outFrames} frames in ${elapsed}s on your ${state.device.tier} device`);
  showResult(state.outputUrl, `clarity-${state.res}-${fps}fps.mp4`,
    `${w}×${h} · ${fps} FPS · ${a ? 'with audio' : 'no audio'} · ${(blob.size / 1048576).toFixed(1)} MB`);
}

// Before/After: same zoomed center crop so the detail difference is visible
function drawCompare(out) {
  $('compare').classList.remove('hidden');
  const zoom = 0.35;
  [[$('beforeCv'), vid, state.srcW, state.srcH], [$('afterCv'), out, out.width, out.height]].forEach(([cv, src, sw, sh]) => {
    const cw = sw * zoom, ch = sh * zoom;
    cv.getContext('2d').drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, cv.width, cv.height);
  });
}

function showResult(url, filename, info) {
  $('resultInfo').textContent = `Ready: ${info}`;
  const link = $('downloadLink');
  link.href = url;
  link.download = filename;
  $('resultBar').classList.remove('hidden');
}

// ---------- Events ----------
$('browseBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => handleFile(e.target.files[0]);
$('clearBtn').onclick = resetAll;
const dz = $('dropzone');
dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
dz.ondragleave = () => dz.classList.remove('dragover');
dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('dragover'); handleFile(e.dataTransfer.files[0]); };

const seg = (id, key, attr, cast) => ($(id).onclick = (e) => {
  const b = e.target.closest('.seg-btn');
  if (!b) return;
  $(id).querySelectorAll('.seg-btn').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  state[key] = cast(b.dataset[attr]);
  updateEstimate();
});
seg('resGroup', 'res', 'res', String);
seg('fpsGroup', 'fps', 'fps', Number);
$('sharpness').oninput = (e) => { state.sharpness = +e.target.value; $('sharpVal').textContent = `${state.sharpness}%`; };

$('upscaleBtn').onclick = async () => {
  if (state.busy) { state.abort = true; return; }
  if (!state.file) return;
  state.busy = true;
  state.abort = false;
  $('upscaleBtn').textContent = 'Stop';
  clearOutput();
  try { await upscaleVideo(); }
  catch (err) { console.error(err); setProgress(0, state.abort ? 'Stopped' : 'Error', err.message || 'Processing failed'); }
  finally { state.busy = false; $('upscaleBtn').textContent = 'Start Upscaling'; vid.muted = true; }
};

detectDevice();
