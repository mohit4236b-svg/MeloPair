const https = require('https');

// Exact Android InnerTube client cascade (D:\MeloPairAndroid\...\InnerTubeAudioPlugin.kt)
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

// Map<videoId, { url, mimeType, contentLength, expiresAt, userAgent, source }>
const streamCache = new Map();
// Map<videoId, Promise<...>> for in-flight request deduplication
const inFlightRequests = new Map();

let cachedApiKey = null;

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
    req.setTimeout(options.timeout || 10000, () => {
      req.destroy(new Error('Request timeout'));
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

function getUrlExpirationMs(streamUrl) {
  try {
    const parsed = new URL(streamUrl);
    const expireSec = Number(parsed.searchParams.get('expire'));
    if (Number.isFinite(expireSec) && expireSec > 0) {
      return expireSec * 1000;
    }
  } catch (_) {}
  return Date.now() + 5 * 60 * 60 * 1000;
}

function selectBestAudioFormat(adaptiveFormats = []) {
  const audioFormats = adaptiveFormats.filter(
    (f) => String(f?.mimeType || '').startsWith('audio/') && typeof f?.url === 'string' && f.url.startsWith('http')
  );
  if (audioFormats.length === 0) return null;

  // Strictly prioritize Chromium-native audio/webm Opus (251 -> 250 -> 249) over audio/mp4 (140)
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

async function fetchInnerTubeApiKey(videoId) {
  if (cachedApiKey) return cachedApiKey;
  const page = await requestText(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&gl=US`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  const apiKey = page.body.match(/\bINNERTUBE_API_KEY\s*["']?\s*[:=]\s*["']([^"']+)["']/)?.[1];
  if (apiKey) cachedApiKey = apiKey;
  return apiKey;
}

async function probeStreamUrl(url, userAgent) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': userAgent, 'Range': 'bytes=0-0' },
      signal: AbortSignal.timeout(3500),
    });
    return res.status === 200 || res.status === 206;
  } catch (_) {
    return false;
  }
}

async function resolveFromInnerTube(videoId) {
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
          timeout: 8000,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'Origin': 'https://www.youtube.com',
            'Referer': `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
            'User-Agent': client.userAgent,
          },
        }
      );
      if (response.statusCode < 200 || response.statusCode >= 300) continue;
      const player = JSON.parse(response.body);
      const format = selectBestAudioFormat(player?.streamingData?.adaptiveFormats || []);
      if (format?.url && await probeStreamUrl(format.url, client.userAgent)) {
        return {
          url: format.url,
          mimeType: String(format.mimeType || 'audio/mp4').split(';')[0],
          contentLength: Number(format.contentLength) || null,
          expiresAt: getUrlExpirationMs(format.url),
          userAgent: client.userAgent,
          source: `innertube-${client.name.toLowerCase()}`,
        };
      }
    } catch (_) {
      // Try next client in cascade
    }
  }
  return null;
}

async function resolveStream(videoId, { forceRefresh = false } = {}) {
  if (!videoId) return null;
  const start = Date.now();

  if (!forceRefresh && streamCache.has(videoId)) {
    const cached = streamCache.get(videoId);
    // Evict 10 minutes before YouTube URL expiry
    if (Date.now() < cached.expiresAt - 10 * 60 * 1000) {
      console.log(`[AudioPerf] resolveStream ${videoId}: ${Date.now() - start}ms (cache hit)`);
      return cached;
    }
    streamCache.delete(videoId);
  }

  if (inFlightRequests.has(videoId)) {
    return inFlightRequests.get(videoId);
  }

  const promise = (async () => {
    try {
      const resolved = await resolveFromInnerTube(videoId);
      if (resolved) {
        streamCache.set(videoId, resolved);
        console.log(`[AudioPerf] resolveStream ${videoId}: ${Date.now() - start}ms (${resolved.source})`);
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
