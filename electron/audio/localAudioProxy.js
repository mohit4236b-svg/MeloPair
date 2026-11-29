const http = require('http');
const { resolveStream, invalidateStream } = require('./innertubeStreamResolver');

let proxyServer = null;
let proxyPort = 0;

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

async function fetchUpstream(streamInfo, rangeHeader, signal) {
  const headers = {
    'User-Agent': streamInfo.userAgent,
    'Range': rangeHeader || 'bytes=0-',
  };
  return fetch(streamInfo.url, { method: 'GET', headers, signal });
}

async function handleStreamRequest(req, res, videoId) {
  const reqStart = Date.now();
  const rangeHeader = req.headers.range || 'bytes=0-';
  const abortController = new AbortController();

  req.on('close', () => {
    abortController.abort();
  });

  try {
    let streamInfo = await resolveStream(videoId);
    if (!streamInfo?.url) {
      setCorsHeaders(res);
      res.writeHead(404);
      res.end('Stream not found');
      return;
    }

    let upstream = await fetchUpstream(streamInfo, rangeHeader, abortController.signal);

    // On upstream 403/410, invalidate cached URL once and retry seamlessly
    if (upstream.status === 403 || upstream.status === 410) {
      invalidateStream(videoId);
      streamInfo = await resolveStream(videoId, { forceRefresh: true });
      if (!streamInfo?.url) {
        setCorsHeaders(res);
        res.writeHead(502);
        res.end('Stream refresh failed');
        return;
      }
      upstream = await fetchUpstream(streamInfo, rangeHeader, abortController.signal);
    }

    if (!upstream.ok && upstream.status !== 206) {
      setCorsHeaders(res);
      res.writeHead(upstream.status || 502);
      res.end('Upstream error');
      return;
    }

    setCorsHeaders(res);
    const outHeaders = {
      'Content-Type': upstream.headers.get('content-type') || streamInfo.mimeType || 'audio/mp4',
      'Accept-Ranges': 'bytes',
    };
    const contentRange = upstream.headers.get('content-range');
    const contentLength = upstream.headers.get('content-length');
    if (contentRange) outHeaders['Content-Range'] = contentRange;
    if (contentLength) outHeaders['Content-Length'] = contentLength;

    res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);

    if (!upstream.body) {
      res.end();
      return;
    }

    const reader = upstream.body.getReader();
    let loggedFirstByte = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!loggedFirstByte) {
        loggedFirstByte = true;
        console.log(`[AudioPerf] proxyFirstByte ${videoId}: ${Date.now() - reqStart}ms`);
      }
      if (!res.writableEnded) {
        res.write(Buffer.from(value));
      }
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (err?.name === 'AbortError') return;
    if (!res.headersSent) {
      setCorsHeaders(res);
      res.writeHead(502);
      res.end('Proxy stream error');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

function startLocalAudioProxy() {
  if (proxyServer && proxyPort) return Promise.resolve(proxyPort);

  return new Promise((resolve, reject) => {
    proxyServer = http.createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        setCorsHeaders(res);
        res.writeHead(204);
        res.end();
        return;
      }

      const urlPath = (req.url || '').split('?')[0];
      const match = urlPath.match(/^\/stream\/([^/]+)$/);
      if (match && req.method === 'GET') {
        const videoId = decodeURIComponent(match[1]);
        handleStreamRequest(req, res, videoId);
        return;
      }

      setCorsHeaders(res);
      res.writeHead(404);
      res.end('Not found');
    });

    proxyServer.on('error', reject);
    proxyServer.listen(0, '127.0.0.1', () => {
      proxyPort = proxyServer.address().port;
      console.log(`[LocalAudioProxy] Listening on http://127.0.0.1:${proxyPort}`);
      resolve(proxyPort);
    });
  });
}

function getLocalAudioProxyPort() {
  return proxyPort;
}

module.exports = {
  startLocalAudioProxy,
  getLocalAudioProxyPort,
};
