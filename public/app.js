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

const CONNECTION_ERROR =
  'Connection problem — check internet and tap Enhance again.';

function friendlyError(e) {
  const msg = (e && e.message) || '';
  if (!msg || /failed to fetch|network|load failed|abort/i.test(msg)) {
    return CONNECTION_ERROR;
  }
  return msg;
}

function setProgress(label, pctText, barPct, indeterminate) {
  $('progressLabel').textContent = label;
  $('progressPct').textContent = pctText;
  const bar = $('progressBar');
  bar.classList.toggle('indeterminate', !!indeterminate);
  bar.style.width = indeterminate ? '' : barPct + '%';
}

// Upload with REAL progress (XMLHttpRequest upload.onprogress).
function uploadWithProgress(form, onPct) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/enhance');
    xhr.timeout = 10 * 60 * 1000;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onPct(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || CONNECTION_ERROR));
    };
    xhr.onerror = () => reject(new Error(CONNECTION_ERROR));
    xhr.ontimeout = () => reject(new Error(CONNECTION_ERROR));
    xhr.send(form);
  });
}

async function fetchJson(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 20000);
  try {
    const r = await fetch(url, { ...(opts || {}), signal: ctrl.signal });
    const data = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function poll(jobId, kind) {
  let failures = 0;
  const started = Date.now();
  for (;;) {
    let data;
    try {
      const r = await fetchJson('/api/enhance/status/' + jobId, null, 20000);
      if (!r.ok) {
        // A real server answer (e.g. job expired) is final; a 5xx is retried.
        if (r.status < 500) throw new Error(r.data.error || 'Something went wrong.');
        throw new Error('retry');
      }
      data = r.data;
      failures = 0;
    } catch (e) {
      if (e.message !== 'retry' && !/failed to fetch|network|load failed|abort/i.test(e.message || '')) {
        throw e;
      }
      // Transient network/server hiccup: keep the job UI alive and retry.
      failures++;
      if (failures > 15) throw new Error(CONNECTION_ERROR);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    const secs = Math.floor((Date.now() - started) / 1000);
    if (data.state === 'done') return data;
    if (data.state === 'error') throw new Error(data.error || 'Enhancement failed.');
    if (data.state === 'queued') {
      setProgress('Waiting in queue…', secs + 's', 0, true);
    } else if (data.kind === 'video' && data.progress > 1) {
      setProgress('Enhancing your video…', data.progress + '% · ' + secs + 's',
        data.progress, false);
    } else {
      // Images report no intermediate progress — show honest elapsed time,
      // never a fake percentage.
      setProgress(
        'Enhancing your ' + (data.kind || kind) +
          '… this can take a minute on the free server',
        secs + 's', 0, true);
    }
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
  try {
    let created;
    if (currentFile) {
      setProgress('Uploading…', '0%', 0, false);
      const form = new FormData();
      form.append('target', target);
      form.append('file', currentFile);
      created = await uploadWithProgress(form, (pct) => {
        setProgress('Uploading…', pct + '%', pct, false);
      });
    } else {
      setProgress('Starting…', '', 0, true);
      const r = await fetchJson('/api/enhance/sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target }),
      }, 60000);
      if (!r.ok) throw new Error(r.data.error || CONNECTION_ERROR);
      created = r.data;
    }
    // Upload finished: switch to honest enhancing state (elapsed seconds).
    setProgress(
      'Enhancing… this can take a minute on the free server', '0s', 0, true);
    const data = await poll(created.jobId, currentKind);
    setProgress('Almost done — fetching your file…', '', 0, true);
    // Fetch the result ONCE as a blob: preview and download share it,
    // so the one-time download token is only spent a single time.
    let fileResp;
    try {
      fileResp = await fetch('/api/enhance/file/' + data.downloadToken);
    } catch (_) {
      throw new Error(CONNECTION_ERROR);
    }
    if (!fileResp.ok) {
      const d = await fileResp.json().catch(() => ({}));
      throw new Error(d.error || 'Could not fetch the enhanced file.');
    }
    const blob = await fileResp.blob();
    resultBlobUrl = URL.createObjectURL(blob);
    resultName = data.downloadName || 'enhanzo-enhanced';
    $('sizeLine').innerHTML =
      `${data.before.width}×${data.before.height} · ${fmtSize(data.before.size)}` +
      ` &nbsp;→&nbsp; <b>${data.after.width}×${data.after.height} · ${fmtSize(data.after.size)}</b>` +
      (data.note ? `<br><span class="note">${data.note}</span>` : '');
    buildCompare(data);
    show('resultBox');
  } catch (e) {
    // Back to preview with file + chosen option still selected: one-tap retry.
    show('previewBox');
    showError(friendlyError(e));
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
