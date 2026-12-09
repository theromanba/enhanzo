'use strict';
// Enhanzo — free video + image quality enhancer.
// Zero npm dependencies: Node http + FFmpeg/ffprobe only.
// Users upload their OWN image/video; there is no URL downloading.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseBoundary, parseMultipart } = require('./src/multipart');
const { probe, plan, enhance } = require('./src/enhance');

const PORT = parseInt(process.env.PORT || '4173', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TMP_DIR = process.env.TMP_DIR || path.join(__dirname, 'tmp');
const MAX_UPLOAD_MB = parseFloat(process.env.MAX_UPLOAD_MB || '200');
const MAX_IMAGE_MB = parseFloat(process.env.MAX_IMAGE_MB || '25');
const MAX_CONCURRENT = parseInt(process.env.MAX_CONCURRENT_JOBS || '1', 10);
const JOB_TTL_MS = 30 * 60 * 1000;
const TOKEN_TTL_MS = 15 * 60 * 1000;
const RATE_LIMIT = parseInt(process.env.RATE_LIMIT_UPLOADS || '30', 10);
const RATE_WINDOW_MS = 10 * 60 * 1000;

fs.mkdirSync(TMP_DIR, { recursive: true });

const jobs = new Map(); // jobId -> job
const tokens = new Map(); // token -> {jobId, expires}
const rateHits = new Map(); // ip -> [timestamps]
let running = 0;
const queue = [];

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; " +
    "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; " +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
}

function sendJson(res, status, obj) {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(obj);
  securityHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function rateLimited(ip) {
  const now = Date.now();
  const hits = (rateHits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateHits.set(ip, hits);
  return hits.length > RATE_LIMIT;
}

function cleanupJob(job) {
  for (const f of [job.inputPath, job.outputPath]) {
    if (f) fs.unlink(f, () => {});
  }
  if (job.token) tokens.delete(job.token);
  jobs.delete(job.id);
}

setInterval(() => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (now - job.createdAt > JOB_TTL_MS) cleanupJob(job);
  }
  for (const [token, rec] of tokens) {
    if (now > rec.expires) tokens.delete(token);
  }
}, 60 * 1000).unref();

function pumpQueue() {
  while (running < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    if (!jobs.has(job.id)) continue;
    running++;
    runJob(job).finally(() => { running--; pumpQueue(); });
  }
}

async function runJob(job) {
  job.state = 'processing';
  job.progress = 1;
  try {
    const finalPlan = await enhance(job.inputPath, job.outputPath, job.info, job.plan,
      (pct) => { job.progress = Math.max(job.progress, pct); });
    job.plan = { ...job.plan, ...finalPlan };
    const outStat = fs.statSync(job.outputPath);
    job.outputSize = outStat.size;
    job.token = crypto.randomBytes(24).toString('hex');
    tokens.set(job.token, { jobId: job.id, expires: Date.now() + TOKEN_TTL_MS });
    job.state = 'done';
    job.progress = 100;
    fs.unlink(job.inputPath, () => {});
  } catch (e) {
    job.state = 'error';
    job.error = e.userMessage || 'Enhancement failed. Please try a different file.';
    console.error('job', job.id, e.message);
  }
}

async function createJob(inputPath, target, inputSize) {
  const info = await probe(inputPath);
  if (info.kind === 'image' && inputSize > MAX_IMAGE_MB * 1024 * 1024) {
    const err = new Error(`Images can be up to ${MAX_IMAGE_MB} MB.`);
    err.status = 413;
    throw err;
  }
  const p = plan(info, target || 'original');
  const id = crypto.randomBytes(12).toString('hex');
  const job = {
    id,
    state: 'queued',
    progress: 0,
    createdAt: Date.now(),
    inputPath,
    outputPath: path.join(TMP_DIR, id + '-out.' + p.ext),
    info: { ...info, size: inputSize },
    plan: p,
    inputSize,
    outputSize: null,
    token: null,
    error: null,
  };
  jobs.set(id, job);
  queue.push(job);
  pumpQueue();
  return job;
}

function jobView(job) {
  const v = {
    jobId: job.id,
    state: job.state,
    progress: job.progress,
    kind: job.info.kind,
    before: {
      width: job.info.width, height: job.info.height,
      duration: job.info.duration || null, size: job.inputSize,
    },
    after: {
      width: job.plan.outW, height: job.plan.outH, size: job.outputSize,
    },
    capped: !!job.plan.capped,
    note: job.plan.note || null,
  };
  if (job.state === 'done') {
    v.downloadToken = job.token;
    v.downloadName = job.plan.downloadName;
  }
  if (job.state === 'error') v.error = job.error;
  return v;
}

async function handleUpload(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (rateLimited(ip)) {
    return sendJson(res, 429, { error: 'Too many uploads. Please wait a minute and try again.' });
  }
  const boundary = parseBoundary(req.headers['content-type']);
  if (!boundary) return sendJson(res, 400, { error: 'Expected a file upload.' });
  const tmpName = crypto.randomBytes(16).toString('hex') + '-in';
  const inputPath = path.join(TMP_DIR, tmpName);
  let parsed;
  try {
    parsed = await parseMultipart(req, {
      boundary, filePath: inputPath, maxBytes: MAX_UPLOAD_MB * 1024 * 1024,
    });
  } catch (e) {
    fs.unlink(inputPath, () => {});
    return sendJson(res, e.status || 400, {
      error: e.status === 413
        ? `File is too large. Maximum is ${MAX_UPLOAD_MB} MB.`
        : e.message,
    });
  }
  if (!parsed.file || parsed.file.size === 0) {
    fs.unlink(inputPath, () => {});
    return sendJson(res, 400, { error: 'Please choose an image or video file.' });
  }
  try {
    const job = await createJob(inputPath, parsed.fields.target, parsed.file.size);
    return sendJson(res, 202, jobView(job));
  } catch (e) {
    fs.unlink(inputPath, () => {});
    return sendJson(res, e.status || 500, { error: e.message });
  }
}

async function handleSample(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (rateLimited(ip)) {
    return sendJson(res, 429, { error: 'Too many uploads. Please wait a minute and try again.' });
  }
  let body = '';
  req.on('data', (d) => { body += d; if (body.length > 4096) req.destroy(); });
  req.on('end', async () => {
    let target = '2x';
    try { target = JSON.parse(body || '{}').target || '2x'; } catch (_) {}
    const sampleSrc = path.join(PUBLIC_DIR, 'sample.jpg');
    if (!fs.existsSync(sampleSrc)) {
      return sendJson(res, 500, { error: 'Sample is unavailable.' });
    }
    const inputPath = path.join(TMP_DIR, crypto.randomBytes(16).toString('hex') + '-in');
    fs.copyFileSync(sampleSrc, inputPath);
    try {
      const size = fs.statSync(inputPath).size;
      const job = await createJob(inputPath, target, size);
      return sendJson(res, 202, jobView(job));
    } catch (e) {
      fs.unlink(inputPath, () => {});
      return sendJson(res, e.status || 500, { error: e.message });
    }
  });
}

function handleFile(req, res, token) {
  const rec = tokens.get(token);
  if (!rec || Date.now() > rec.expires) {
    return sendJson(res, 410, { error: 'This download link has expired or was already used.' });
  }
  const job = jobs.get(rec.jobId);
  if (!job || job.state !== 'done' || !fs.existsSync(job.outputPath)) {
    return sendJson(res, 410, { error: 'This download link has expired or was already used.' });
  }
  tokens.delete(token); // one-time use
  securityHeaders(res);
  res.writeHead(200, {
    'Content-Type': job.plan.mime,
    'Content-Length': job.outputSize,
    'Content-Disposition': `attachment; filename="${job.plan.downloadName}"`,
  });
  const stream = fs.createReadStream(job.outputPath);
  stream.pipe(res);
  stream.on('close', () => cleanupJob(job));
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/about.html': ['about.html', 'text/html; charset=utf-8'],
  '/contact.html': ['contact.html', 'text/html; charset=utf-8'],
  '/privacy.html': ['privacy.html', 'text/html; charset=utf-8'],
  '/terms.html': ['terms.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sample.jpg': ['sample.jpg', 'image/jpeg'],
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (req.method === 'GET' && p === '/healthz') {
    return sendJson(res, 200, { ok: true, service: 'enhanzo' });
  }
  if (req.method === 'GET' && p === '/robots.txt') {
    securityHeaders(res);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n');
  }
  if (req.method === 'GET' && p === '/sitemap.xml') {
    const base = process.env.PUBLIC_BASE_URL || '';
    const pages = ['/', '/about.html', '/contact.html', '/privacy.html', '/terms.html'];
    securityHeaders(res);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    return res.end('<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
      pages.map((pg) => `<url><loc>${base}${pg}</loc></url>`).join('') + '</urlset>\n');
  }
  if (req.method === 'POST' && p === '/api/enhance') return handleUpload(req, res);
  if (req.method === 'POST' && p === '/api/enhance/sample') return handleSample(req, res);
  const statusM = /^\/api\/enhance\/status\/([a-f0-9]+)$/.exec(p);
  if (req.method === 'GET' && statusM) {
    const job = jobs.get(statusM[1]);
    if (!job) return sendJson(res, 404, { error: 'Job not found or expired.' });
    return sendJson(res, 200, jobView(job));
  }
  const fileM = /^\/api\/enhance\/file\/([a-f0-9]+)$/.exec(p);
  if (req.method === 'GET' && fileM) return handleFile(req, res, fileM[1]);
  if (req.method === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    const filePath = path.join(PUBLIC_DIR, file);
    if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Not found.' });
    securityHeaders(res);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=300' });
    return fs.createReadStream(filePath).pipe(res);
  }
  return sendJson(res, 404, { error: 'Not found.' });
});

server.listen(PORT, HOST, () => {
  console.log(`Enhanzo listening on ${HOST}:${PORT}`);
});
