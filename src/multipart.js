'use strict';
// Minimal streaming multipart/form-data parser.
// Streams the file part to disk; only small text fields are kept in memory.
// Enforces a hard byte cap on the whole request body while streaming.
const fs = require('fs');

function parseBoundary(contentType) {
  if (!contentType) return null;
  const m = /multipart\/form-data\s*;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  return (m[1] || m[2]).trim();
}

// parseMultipart(req, { boundary, filePath, maxBytes })
// -> Promise<{ fields: {name:value}, file: {fieldName, filename, contentType, size} | null }>
// Rejects with err.status = 413 when maxBytes exceeded, 400 on malformed body.
function parseMultipart(req, opts) {
  const { boundary, filePath, maxBytes } = opts;
  const delim = Buffer.from('--' + boundary);
  const dataEnd = Buffer.concat([Buffer.from('\r\n'), delim]); // ends a part's data
  return new Promise((resolve, reject) => {
    const fields = {};
    let file = null;
    let fileStream = null;
    let fileSize = 0;
    let total = 0;
    let buf = Buffer.alloc(0);
    let state = 'preamble'; // preamble -> headers -> data -> headers ... -> done
    let current = null; // {name, filename, contentType, isFile, chunks:[] for text}
    let settled = false;

    function fail(status, message) {
      if (settled) return;
      settled = true;
      if (fileStream) fileStream.destroy();
      const err = new Error(message);
      err.status = status;
      reject(err);
    }

    function writeData(chunk) {
      if (!chunk.length) return;
      if (current.isFile) {
        fileSize += chunk.length;
        if (!fileStream.write(chunk)) {
          req.pause();
          fileStream.once('drain', () => req.resume());
        }
      } else {
        current.chunks.push(chunk);
        const len = current.chunks.reduce((a, c) => a + c.length, 0);
        if (len > 64 * 1024) fail(400, 'Form field too large.');
      }
    }

    function endPart() {
      if (current.isFile) {
        file = {
          fieldName: current.name,
          filename: current.filename,
          contentType: current.contentType,
          size: fileSize,
        };
      } else {
        fields[current.name] = Buffer.concat(current.chunks).toString('utf8');
      }
      current = null;
    }

    function startPart(headerText) {
      const nameM = /name="([^"]*)"/.exec(headerText);
      const fileM = /filename="([^"]*)"/.exec(headerText);
      const typeM = /content-type:\s*([^\r\n]+)/i.exec(headerText);
      const isFile = !!(fileM && fileM[1]);
      current = {
        name: nameM ? nameM[1] : '',
        filename: fileM ? fileM[1] : null,
        contentType: typeM ? typeM[1].trim() : null,
        isFile,
        chunks: [],
      };
      if (isFile) {
        if (file || fileStream) return fail(400, 'Only one file is allowed.');
        fileStream = fs.createWriteStream(filePath);
        fileStream.on('error', () => fail(500, 'Could not store upload.'));
      }
    }

    // Process as much of buf as possible. Returns false when more data is needed.
    function process() {
      for (;;) {
        if (settled) return;
        if (state === 'preamble') {
          const idx = buf.indexOf(delim);
          if (idx === -1) {
            // Keep only a possible partial delimiter tail.
            if (buf.length > delim.length) buf = buf.slice(buf.length - delim.length);
            return;
          }
          buf = buf.slice(idx + delim.length);
          state = 'afterDelim';
        } else if (state === 'afterDelim') {
          if (buf.length < 2) return;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { // "--" => final boundary
            state = 'done';
            buf = buf.slice(2);
            finish();
            return;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) { // CRLF => next part headers
            buf = buf.slice(2);
            state = 'headers';
          } else {
            return fail(400, 'Malformed multipart body.');
          }
        } else if (state === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) {
            if (buf.length > 64 * 1024) return fail(400, 'Malformed multipart headers.');
            return;
          }
          const headerText = buf.slice(0, idx).toString('utf8');
          buf = buf.slice(idx + 4);
          startPart(headerText);
          if (settled) return;
          state = 'data';
        } else if (state === 'data') {
          const idx = buf.indexOf(dataEnd);
          if (idx === -1) {
            // Flush everything except a tail that could be a partial delimiter.
            const keep = dataEnd.length;
            if (buf.length > keep) {
              writeData(buf.slice(0, buf.length - keep));
              buf = buf.slice(buf.length - keep);
            }
            return;
          }
          writeData(buf.slice(0, idx));
          buf = buf.slice(idx + dataEnd.length);
          endPart();
          state = 'afterDelim';
        } else {
          return;
        }
      }
    }

    function finish() {
      if (settled) return;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve({ fields, file });
      };
      if (fileStream) {
        fileStream.end(done);
      } else {
        done();
      }
    }

    req.on('data', (chunk) => {
      if (settled) return; // drain and discard; caller sends the error response
      total += chunk.length;
      if (total > maxBytes) {
        fail(413, 'Upload is too large.');
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      process();
    });
    req.on('end', () => {
      if (settled) return;
      process();
      if (!settled && state !== 'done') fail(400, 'Incomplete upload.');
    });
    req.on('error', () => fail(400, 'Upload failed.'));
    req.on('aborted', () => fail(400, 'Upload was interrupted. Please try again.'));
    req.on('close', () => {
      if (!settled && state !== 'done') {
        fail(400, 'Upload was interrupted. Please try again.');
      }
    });
  });
}

module.exports = { parseBoundary, parseMultipart };
