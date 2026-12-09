# Enhanzo — Free Video & Image Quality Enhancer

Upload your own image or video, choose an enhancement, and download a sharper,
cleaner, higher-quality version. Zero npm dependencies: Node.js + FFmpeg only.

## Run

```bash
node server.js          # http://localhost:4173
npm test                # full test suite (needs ffmpeg/ffprobe)
```

Docker: `docker build -t enhanzo . && docker run -p 4173:4173 enhanzo`
Render: `render.yaml` is included (Docker, free plan, health check `/healthz`).

## How enhancement works

Heavy FFmpeg pipeline, tuned for a clearly visible difference:

- **Video:** `gradfun` deband → `hqdn3d=4:3:6:4.5` denoise → Lanczos upscale
  (720p/1080p, never downscale) → `cas=0.7` contrast-adaptive sharpen +
  `unsharp` → `eq` contrast/saturation lift → H.264 at ~2× the source bitrate
  (floor 4 Mbps @720p, 8 Mbps @1080p, cap 40 Mbps), AAC 192k audio.
- **Image:** `gradfun` → `nlmeans` denoise → Lanczos 2x/4x (max 8000px) →
  `cas=0.8` + `unsharp` → `eq` lift → JPG quality 1 (PNG when the source has
  alpha, or when JPG would not grow the file enough).

Output size roughly doubles through real high-quality encoding — no padding.

**Honest limit:** this is strong classical enhancement (upscale, denoise,
sharpen, colour), not AI detail invention. Detail that was never recorded
cannot be recreated. 4K video is excluded because free-tier CPU cannot finish
it in reasonable time.

## API

- `POST /api/enhance` — multipart upload (`file`, `target`:
  video `720p|1080p|original`, image `2x|4x|original`) → `202 {jobId, ...}`
- `POST /api/enhance/sample` — JSON `{target}` using the built-in sample image
- `GET /api/enhance/status/:jobId` — state, progress %, before/after info,
  one-time `downloadToken` when done
- `GET /api/enhance/file/:token` — one-time expiring download (15 min)
- `GET /healthz`, `/sitemap.xml`, `/robots.txt`

## Safety

Real media validated with ffprobe (image PNG/JPG/WebP/BMP; video
MP4/MOV/WebM/MKV/AVI). Streaming upload with size caps (image 25 MB, video
200 MB, env-configurable), random temp names, cleanup after download/expiry
(30 min), per-IP rate limit, security headers/CSP, FFmpeg via argument arrays
(no shell), fixed output filenames. There is no URL-downloading feature —
users enhance files they upload themselves.

## Config (env)

See `.env.example`: `PORT`, `MAX_UPLOAD_MB`, `MAX_IMAGE_MB`,
`MAX_CONCURRENT_JOBS`, `FFMPEG_PRESET`, `RATE_LIMIT_UPLOADS`,
`PUBLIC_BASE_URL`, `TMP_DIR`.

Before public launch: replace `support@example.com` in `public/contact.html`,
`privacy.html`, `terms.html`, and set `PUBLIC_BASE_URL` to the live domain.
