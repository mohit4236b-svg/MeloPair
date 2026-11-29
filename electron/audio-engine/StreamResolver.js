const https = require('https');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const INNERTUBE_CLIENTS = [
  {
    name: 'VISIONOS',
    version: '0.1',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  },
  {
    name: 'ANDROID_VR',
    version: '1.65.10',
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
  },
  {
    name: 'ANDROID',
    version: '21.03.38',
    userAgent: 'com.google.android.youtube/21.03.38 (Linux; U; Android 14) gzip',
  },
  {
    name: 'IOS',
    version: '21.03.1',
    userAgent: 'com.google.ios.youtube/21.03.1 (iPhone16,2; U; CPU iOS 18_2 like Mac OS X;)',
  },
];

const streamCache = new Map();
const inFlightRequests = new Map();

function getYtDlpPath() {
  const packagedBin = process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'yt-dlp.exe') : '';
  if (packagedBin && fs.existsSync(packagedBin)) return packagedBin;
  const localBin = path.join(__dirname, '..', '..', 'yt-dlp.exe');
  if (fs.existsSync(localBin)) return localBin;
  return 'yt-dlp';
}

function requestText(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(options.timeout || 5000, () => req.destroy(new Error('Request timeout')));
    if (options.body) req.write(options.body);
    req.end();
  });
}

function getUrlExpirationMs(streamUrl) {
  try {
    const expireSec = Number(new URL(streamUrl).searchParams.get('expire'));
    if (Number.isFinite(expireSec) && expireSec > 0) return expireSec * 1000;
  } catch (_) {}
  return Date.now() + 5 * 60 * 60 * 1000;
}

function selectBestWebmOrAudio(adaptiveFormats = []) {
  const audioFormats = adaptiveFormats.filter(
    (f) => String(f?.mimeType || '').startsWith('audio/') && typeof f?.url === 'string' && f.url.startsWith('http')
  );
  if (audioFormats.length === 0) return null;

  const preferredItags = new Map([[251, 4], [250, 3], [249, 2], [140, 1]]);
  audioFormats.sort((a, b) => {
    const isWebmA = String(a.mimeType || '').includes('audio/webm') ? 1 : 0;
    const isWebmB = String(b.mimeType || '').includes('audio/webm') ? 1 : 0;
    if (isWebmA !== isWebmB) return isWebmB - isWebmA;
    const rankA = preferredItags.get(Number(a.itag)) ?? 0;
    const rankB = preferredItags.get(Number(b.itag)) ?? 0;
    if (rankA !== rankB) return rankB - rankA;
    return Number(b.bitrate || 0) - Number(a.bitrate || 0);
  });
  return audioFormats[0];
}

async function probeRange(url, userAgent) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': userAgent, 'Range': 'bytes=0-1023' },
      signal: AbortSignal.timeout(4000),
    });
    return res.status === 200 || res.status === 206;
  } catch (_) {
    return false;
  }
}

async function resolveTier1InnerTube(videoId) {
  for (const client of INNERTUBE_CLIENTS) {
    try {
      const body = JSON.stringify({
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
        context: {
          client: {
            clientName: client.name,
            clientVersion: client.version,
            hl: 'en',
            gl: 'US',
          },
        },
      });
      const response = await requestText(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          body,
          timeout: 5000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': client.userAgent,
          },
        }
      );
      if (response.statusCode < 200 || response.statusCode >= 300) continue;
      const player = JSON.parse(response.body);
      const adaptiveFormats = player?.streamingData?.adaptiveFormats || [];
      const webmFormats = adaptiveFormats
        .filter((f) => String(f?.mimeType || '').includes('audio/webm') && typeof f?.url === 'string' && f.url.startsWith('http'))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
      for (const format of webmFormats) {
        if (await probeRange(format.url, client.userAgent)) {
          return {
            url: format.url,
            mimeType: String(format.mimeType).split(';')[0],
            expiresAt: getUrlExpirationMs(format.url),
            userAgent: client.userAgent,
            source: `tier1-${client.name.toLowerCase()}`,
          };
        }
      }
    } catch (_) {}
  }
  return null;
}

function resolveTier2YtDlp(videoId) {
  return new Promise((resolve) => {
    const ytDlp = getYtDlpPath();
    const args = [
      '--force-ipv4',
      '--no-playlist',
      '--no-warnings',
      '-f', 'bestaudio[ext=webm]/bestaudio',
      '-j',
      `https://www.youtube.com/watch?v=${videoId}`,
    ];
    const proc = spawn(ytDlp, args, { windowsHide: true });
    let stdout = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_) {}
      resolve(null);
    }, 15000);

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) return resolve(null);
      try {
        const info = JSON.parse(stdout.trim().split(/\r?\n/).pop());
        const fmt = info?.requested_formats?.find((f) => f?.url) || info;
        if (!fmt?.url) return resolve(null);
        const ua = fmt.http_headers?.['User-Agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
        const ext = String(fmt.ext || '').toLowerCase();
        const mimeType = ext === 'webm' ? 'audio/webm' : (ext === 'm4a' ? 'audio/mp4' : 'audio/webm');
        resolve({
          url: fmt.url,
          mimeType,
          expiresAt: getUrlExpirationMs(fmt.url),
          userAgent: ua,
          source: 'tier2-ytdlp',
        });
      } catch (_) {
        resolve(null);
      }
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function resolveStream(videoId, { forceRefresh = false } = {}) {
  if (!videoId) return null;
  const start = Date.now();

  if (!forceRefresh && streamCache.has(videoId)) {
    const cached = streamCache.get(videoId);
    if (Date.now() < cached.expiresAt - 10 * 60 * 1000) {
      console.log(`[AudioEngine] resolveStream ${videoId}: ${Date.now() - start}ms (cache hit)`);
      return cached;
    }
    streamCache.delete(videoId);
  }

  if (inFlightRequests.has(videoId)) {
    return inFlightRequests.get(videoId);
  }

  const promise = (async () => {
    try {
      let resolved = await resolveTier1InnerTube(videoId);
      if (!resolved) {
        resolved = await resolveTier2YtDlp(videoId);
      }
      if (resolved) {
        streamCache.set(videoId, resolved);
        console.log(`[AudioEngine] resolveStream ${videoId}: ${Date.now() - start}ms (${resolved.source}, ${resolved.mimeType})`);
      }
      return resolved;
    } finally {
      inFlightRequests.delete(videoId);
    }
  })();

  inFlightRequests.set(videoId, promise);
  return promise;
}

function invalidateStream(videoId) {
  streamCache.delete(videoId);
}

module.exports = {
  resolveStream,
  invalidateStream,
};
