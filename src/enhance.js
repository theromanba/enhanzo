'use strict';
// Media probing + FFmpeg enhancement pipeline.
// Enhancement = lanczos upscale + light denoise + unsharp mask + mild
// contrast/saturation. It is NOT AI detail invention: detail that was
// never in the source cannot be recreated.
const { spawn } = require('child_process');

const IMAGE_FORMATS = ['image2', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'bmp_pipe'];
const VIDEO_FORMATS = ['mov', 'mp4', 'matroska', 'webm', 'avi'];

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { shell: false });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      p.kill('SIGKILL');
    }, timeoutMs) : null;
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        const e = new Error(cmd + ' timed out');
        e.userMessage = 'Enhancement took too long on the free server. Please try a smaller file or a lower setting.';
        reject(e);
      } else if (code === 0) resolve(out);
      else reject(new Error(cmd + ' exited ' + code + ': ' + err.slice(-400)));
    });
  });
}

async function probe(filePath) {
  let raw;
  try {
    raw = await run('ffprobe', [
      '-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath,
    ]);
  } catch (e) {
    const err = new Error('This file is not a supported image or video.');
    err.status = 422;
    throw err;
  }
  const data = JSON.parse(raw);
  const streams = data.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  const formatName = (data.format && data.format.format_name) || '';
  const duration = parseFloat((data.format && data.format.duration) || '0') || 0;
  if (!v || !v.width || !v.height) {
    const err = new Error('This file is not a supported image or video.');
    err.status = 422;
    throw err;
  }
  const parts = formatName.split(',');
  const isImage = parts.some((p) => IMAGE_FORMATS.includes(p.trim()));
  const isVideo = parts.some((p) => VIDEO_FORMATS.includes(p.trim()));
  if (!isImage && !isVideo) {
    const err = new Error(
      'Unsupported file type. Images: PNG, JPG, WebP, BMP. Videos: MP4, MOV, WebM, MKV, AVI.');
    err.status = 422;
    throw err;
  }
  return {
    kind: isImage ? 'image' : 'video',
    width: v.width,
    height: v.height,
    duration: isImage ? 0 : duration,
    hasAudio: !!a,
    pixFmt: v.pix_fmt || '',
    codec: v.codec_name || '',
    size: parseInt((data.format && data.format.size) || '0', 10) || 0,
  };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// Safe output budget for a 512MB free instance.
const MAX_OUTPUT_PIXELS = parseInt(process.env.MAX_OUTPUT_PIXELS || '16000000', 10);

// Decide output geometry + format. Throws 422 on invalid target for the kind.
function plan(info, target) {
  if (info.kind === 'video') {
    let outH = info.height;
    if (target === '720p') outH = Math.max(info.height, 720);
    else if (target === '1080p') outH = Math.max(info.height, 1080);
    else if (target !== 'original') {
      const err = new Error('For videos choose 720p, 1080p or original-enhanced.');
      err.status = 422;
      throw err;
    }
    outH = even(outH);
    const outW = even(info.width * (outH / info.height));
    // Target ~2x source bitrate (honest high-bitrate encode, no padding),
    // with a quality floor by output height and a 40 Mbps cap.
    const srcBitrate = info.duration > 0 && info.size > 0
      ? (info.size * 8) / info.duration : 0;
    const floor = outH >= 1080 ? 8e6 : outH >= 720 ? 4e6 : 2e6;
    const targetBitrate = Math.round(
      Math.min(40e6, Math.max(floor, srcBitrate * 2)));
    return {
      outW, outH, ext: 'mp4', mime: 'video/mp4',
      downloadName: 'enhanzo-enhanced.mp4', targetBitrate,
    };
  }
  let factor = 1;
  if (target === '2x') factor = 2;
  else if (target === '4x') factor = 4;
  else if (target !== 'original') {
    const err = new Error('For images choose 2x, 4x or original-enhanced.');
    err.status = 422;
    throw err;
  }
  // Cap output for the free server's ~512MB RAM: max dimension 8000px AND
  // max total ~16MP. A 2160x3840 photo at 2x would be 33MP and OOM-crashed
  // the live instance; instead scale to the largest size within budget
  // (still bigger than input when possible, never below original size).
  const requestedFactor = factor;
  const maxDim = Math.max(info.width, info.height);
  const dimFactor = 8000 / maxDim;
  const pixelFactor = Math.sqrt(MAX_OUTPUT_PIXELS / (info.width * info.height));
  factor = Math.max(1, Math.min(factor, dimFactor, pixelFactor));
  const capped = factor < requestedFactor;
  const outW = Math.round(info.width * factor);
  const outH = Math.round(info.height * factor);
  const note = capped
    ? `Output limited to ${outW}×${outH} for the free server (full ${requestedFactor}x would be too large).`
    : null;
  const hasAlpha = /a$|alpha|rgba|bgra|ya/.test(info.pixFmt) && info.codec === 'png';
  const base = { outW, outH, capped, note };
  return hasAlpha
    ? { ...base, ext: 'png', mime: 'image/png', downloadName: 'enhanzo-enhanced.png' }
    : { ...base, ext: 'jpg', mime: 'image/jpeg', downloadName: 'enhanzo-enhanced.jpg' };
}

const fs = require('fs');

// nlmeans is excellent but very slow on multi-megapixel images (a 6MP photo
// took ~40s on a free CPU and looked frozen). Use it only for small images;
// larger ones get strong hqdn3d denoise, which is ~9x faster locally.
const NLMEANS_MAX_PIXELS = 1.5 * 1000 * 1000;
function imageDenoiseFilter(info) {
  return info.width * info.height <= NLMEANS_MAX_PIXELS
    ? 'nlmeans=s=4:p=5:r=9'
    : 'hqdn3d=6:4.5:9:6.75';
}

// Run FFmpeg enhancement. onProgress(percent 0-100) for video; images jump to 100.
// Resolves with final output descriptor {ext, mime, downloadName} — an image
// may switch JPG->PNG when max-quality JPG still isn't >=1.5x the input size.
async function enhance(inputPath, outputPath, info, p, onProgress) {
  const result = await runEnhance(inputPath, outputPath, info, p, onProgress);
  if (info.kind === 'image' && p.ext === 'jpg' && info.size > 0) {
    const outSize = fs.statSync(outputPath).size;
    if (outSize < info.size * 1.5) {
      // Re-encode the ALREADY enhanced JPG as PNG (fast) instead of running
      // the whole heavy filter chain a second time.
      const pngPlan = { ...p, ext: 'png', mime: 'image/png', downloadName: 'enhanzo-enhanced.png' };
      const tmpPng = outputPath + '.png';
      await run('ffmpeg', ['-y', '-v', 'error', '-i', outputPath,
        '-frames:v', '1', '-f', 'image2', '-c:v', 'png', tmpPng], 120000);
      fs.renameSync(tmpPng, outputPath);
      return pngPlan;
    }
  }
  return result;
}

function runEnhance(inputPath, outputPath, info, p, onProgress) {
  const preset = process.env.FFMPEG_PRESET || 'medium';
  // Heavy chain: deband -> strong denoise -> lanczos upscale ->
  // contrast-adaptive sharpen + unsharp -> colour lift.
  // Small images can afford nlmeans denoise; large ones use hqdn3d (fast).
  const vf = info.kind === 'video'
    ? [
        'gradfun=1.2:8',
        'hqdn3d=4:3:6:4.5',
        `scale=${p.outW}:${p.outH}:flags=lanczos+accurate_rnd`,
        'cas=0.7',
        'unsharp=5:5:0.6:5:5:0.0',
        'eq=contrast=1.06:saturation=1.12:brightness=0.01',
        'format=yuv420p',
      ].join(',')
    : (p.outW * p.outH > 8 * 1000 * 1000
      // Large output: sharpen at INPUT size before upscale so cas/unsharp
      // never hold multiple huge frames; only cheap eq runs after scale.
      ? [
          'gradfun=1.2:8',
          imageDenoiseFilter(info),
          'cas=0.8',
          'unsharp=5:5:0.8:5:5:0.0',
          `scale=${p.outW}:${p.outH}:flags=lanczos+accurate_rnd`,
          'eq=contrast=1.06:saturation=1.12:brightness=0.01',
        ].join(',')
      : [
          'gradfun=1.2:8',
          imageDenoiseFilter(info),
          `scale=${p.outW}:${p.outH}:flags=lanczos+accurate_rnd`,
          'cas=0.8',
          'unsharp=5:5:0.8:5:5:0.0',
          'eq=contrast=1.06:saturation=1.12:brightness=0.01',
        ].join(','));
  let args;
  if (info.kind === 'video') {
    const br = p.targetBitrate || 4e6;
    args = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
      '-i', inputPath, '-vf', vf,
      '-c:v', 'libx264', '-preset', preset,
      '-b:v', String(br), '-maxrate', String(br), '-bufsize', String(br * 2),
      '-pix_fmt', 'yuv420p'];
    if (info.hasAudio) args.push('-c:a', 'aac', '-b:a', '192k');
    else args.push('-an');
    args.push('-movflags', '+faststart', outputPath);
  } else {
    args = ['-y', '-v', 'error', '-filter_threads', '2', '-threads', '2',
      '-i', inputPath, '-vf', vf, '-frames:v', '1'];
    if (p.ext === 'jpg') args.push('-q:v', '1', '-f', 'image2', '-c:v', 'mjpeg');
    else args.push('-f', 'image2', '-c:v', 'png');
    args.push(outputPath);
  }
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { shell: false });
    let err = '';
    let buf = '';
    // Clean timeout instead of hanging until the platform kills us.
    const timeoutMs = parseInt(process.env.JOB_TIMEOUT_MS ||
      (info.kind === 'image' ? '180000' : '900000'), 10);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeoutMs);
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line.trim());
        if (m && info.duration > 0) {
          const pct = Math.min(99, Math.floor((parseInt(m[1], 10) / 1e6 / info.duration) * 100));
          onProgress(pct);
        }
      }
    });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const e = new Error('Enhancement timed out');
        e.userMessage = 'Enhancement took too long on the free server. Please try a smaller file or a lower setting.';
        reject(e);
      } else if (code === 0) { onProgress(100); resolve(p); }
      else reject(new Error('Enhancement failed: ' + err.slice(-400)));
    });
  });
}

module.exports = { probe, plan, enhance, imageDenoiseFilter, NLMEANS_MAX_PIXELS, MAX_OUTPUT_PIXELS };
