'use strict';
const $ = (id) => document.getElementById(id);
const dropzone = $('dropzone'), fileInput = $('fileInput');
let currentFile = null;      // File object, or null for sample
let currentKind = null;      // 'image' | 'video'
let originalUrl = null;      // blob URL (or /sample.jpg) for before preview
let resultBlobUrl = null;
let resultName = 'enhanzo-enhanced';

function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return '—';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}
function showError(msg) {
  const e = $('errorBox');
  e.textContent = msg;
  e.hidden = !msg;
}
function show(box) {
  for (const id of ['previewBox', 'progressBox', 'resultBox']) $(id).hidden = id !== box;
  dropzone.style.display = box ? 'none' : '';
  document.querySelector('.sample-row').style.display = box ? 'none' : '';
}

const OPTIONS = {
  video: [
    ['720p', 'HD 720p', 'Upscale + enhance to 720p'],
    ['1080p', 'Full HD 1080p', 'Upscale + enhance to 1080p'],
    ['original', 'Original size', 'Enhance only, same dimensions'],
  ],
  image: [
    ['2x', '2x bigger', 'Double size, sharper & cleaner'],
    ['4x', '4x bigger', 'Quadruple size, maximum detail'],
    ['original', 'Original size', 'Enhance only, same dimensions'],
  ],
};

function renderOptions(kind) {
  const box = $('options');
  box.innerHTML = '';
  OPTIONS[kind].forEach(([value, name, desc], i) => {
    const label = document.createElement('label');
    label.className = 'option' + (i === 0 ? ' selected' : '');
    label.innerHTML = `<input type="radio" name="target" value="${value}" ${i === 0 ? 'checked' : ''}>
      <span class="opt-name">${name}</span><span class="opt-desc">${desc}</span>`;
    label.addEventListener('click', () => {
      box.querySelectorAll('.option').forEach((o) => o.classList.remove('selected'));
      label.classList.add('selected');
    });
    box.appendChild(label);
  });
}

function setPreview(kind, url, infoText) {
  currentKind = kind;
  originalUrl = url;
  $('previewMedia').innerHTML = kind === 'image'
    ? `<img src="${url}" alt="Your image">`
    : `<video src="${url}" controls muted playsinline></video>`;
  $('fileInfo').textContent = infoText;
  renderOptions(kind);
  show('previewBox');
  showError('');
}

function handleFile(file) {
  if (!file) return;
  const isImage = file.type.startsWith('image/');
  const isVideo = file.type.startsWith('video/');
  if (!isImage && !isVideo) {
    showError('Please choose an image (PNG, JPG, WebP, BMP) or a video (MP4, MOV, WebM, MKV, AVI).');
    return;
  }
  currentFile = file;
  const url = URL.createObjectURL(file);
  if (isImage) {
    const img = new Image();
    img.onload = () => setPreview('image', url,
      `${file.name} · ${img.naturalWidth}×${img.naturalHeight} · ${fmtSize(file.size)}`);
    img.onerror = () => setPreview('image', url, `${file.name} · ${fmtSize(file.size)}`);
    img.src = url;
  } else {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => setPreview('video', url,
      `${file.name} · ${v.videoWidth}×${v.videoHeight} · ${Math.round(v.duration)}s · ${fmtSize(file.size)}`);
    v.onerror = () => setPreview('video', url, `${file.name} · ${fmtSize(file.size)}`);
    v.src = url;
  }
}

dropzone.addEventListener('click', () => fileInput.click());
$('browseBtn').addEventListener('click', (e) => { e.stopPropagation(); fileInput.click(); });
fileInput.addEventListener('change', () => handleFile(fileInput.files[0]));
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); dropzone.classList.add('drag');
}));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); dropzone.classList.remove('drag');
}));
dropzone.addEventListener('drop', (e) => handleFile(e.dataTransfer.files[0]));

$('sampleBtn').addEventListener('click', () => {
  currentFile = null;
  setPreview('image', '/sample.jpg', 'Sample image · 640×400 · low quality on purpose');
});

function reset() {
  currentFile = null;
  fileInput.value = '';
  if (resultBlobUrl) URL.revokeObjectURL(resultBlobUrl);
  resultBlobUrl = null;
  show(null);
  showError('');
}
$('resetBtn').addEventListener('click', reset);
$('againBtn').addEventListener('click', reset);

async function poll(jobId) {
  for (;;) {
    const r = await fetch('/api/enhance/status/' + jobId);
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Something went wrong.');
    const pct = data.state === 'queued' ? 2 : data.progress;
    $('progressBar').style.width = pct + '%';
    $('progressPct').textContent = pct + '%';
    $('progressLabel').textContent = data.state === 'queued'
      ? 'Waiting in queue…' : 'Enhancing your ' + data.kind + '…';
    if (data.state === 'done') return data;
    if (data.state === 'error') throw new Error(data.error || 'Enhancement failed.');
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
}

function buildCompare(data) {
  const box = $('compareBox');
  box.innerHTML = '';
  if (data.kind === 'image') {
    const wrap = document.createElement('div');
    wrap.className = 'compare';
    wrap.innerHTML = `
      <img src="${originalUrl}" alt="Before">
      <div class="after-wrap"><img src="${resultBlobUrl}" alt="After"></div>
      <span class="tag tag-before">Before</span>
      <span class="tag tag-after">After</span>
      <div class="handle"></div>`;
    box.appendChild(wrap);
    const after = wrap.querySelector('.after-wrap');
    const handle = wrap.querySelector('.handle');
    const setPos = (clientX) => {
      const rect = wrap.getBoundingClientRect();
      const pct = Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100));
      after.style.clipPath = `inset(0 0 0 ${pct}%)`;
      handle.style.left = pct + '%';
    };
    requestAnimationFrame(() => {
      const rect = wrap.getBoundingClientRect();
      setPos(rect.left + rect.width / 2);
    });
    let dragging = false;
    wrap.addEventListener('pointerdown', (e) => { dragging = true; setPos(e.clientX); });
    window.addEventListener('pointermove', (e) => { if (dragging) setPos(e.clientX); });
    window.addEventListener('pointerup', () => { dragging = false; });
  } else {
    box.innerHTML = `<div class="side-by-side">
      <figure><video src="${originalUrl}" controls muted playsinline></video>
        <figcaption>Before · ${data.before.width}×${data.before.height} · ${fmtSize(data.before.size)}</figcaption></figure>
      <figure><video src="${resultBlobUrl}" controls muted playsinline></video>
        <figcaption>After · ${data.after.width}×${data.after.height} · ${fmtSize(data.after.size)}</figcaption></figure>
    </div>`;
  }
}

$('enhanceBtn').addEventListener('click', async () => {
  const target = document.querySelector('input[name="target"]:checked').value;
  show('progressBox');
  showError('');
  $('progressBar').style.width = '2%';
  $('progressPct').textContent = '2%';
  $('progressLabel').textContent = 'Uploading…';
  try {
    let resp;
    if (currentFile) {
      const form = new FormData();
      form.append('target', target);
      form.append('file', currentFile);
      resp = await fetch('/api/enhance', { method: 'POST', body: form });
    } else {
      resp = await fetch('/api/enhance/sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      });
    }
    const created = await resp.json();
    if (!resp.ok) throw new Error(created.error || 'Upload failed.');
    const data = await poll(created.jobId);
    // Fetch the result ONCE as a blob: preview and download share it,
    // so the one-time download token is only spent a single time.
    const fileResp = await fetch('/api/enhance/file/' + data.downloadToken);
    if (!fileResp.ok) throw new Error('Could not fetch the enhanced file.');
    const blob = await fileResp.blob();
    resultBlobUrl = URL.createObjectURL(blob);
    resultName = data.downloadName || 'enhanzo-enhanced';
    $('sizeLine').innerHTML =
      `${data.before.width}×${data.before.height} · ${fmtSize(data.before.size)}` +
      ` &nbsp;→&nbsp; <b>${data.after.width}×${data.after.height} · ${fmtSize(data.after.size)}</b>`;
    buildCompare(data);
    show('resultBox');
  } catch (e) {
    show('previewBox');
    showError(e.message);
  }
});

$('downloadBtn').addEventListener('click', () => {
  if (!resultBlobUrl) return;
  const a = document.createElement('a');
  a.href = resultBlobUrl;
  a.download = resultName;
  document.body.appendChild(a);
  a.click();
  a.remove();
});
