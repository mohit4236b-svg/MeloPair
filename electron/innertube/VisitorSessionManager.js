const https = require('https');
const fs = require('fs');
const path = require('path');

const TTL_MS = 24 * 60 * 60 * 1000;
const WEB_REMIX_VERSION = '1.20260213.01.00';

class VisitorSessionManager {
  constructor(storageDir = null) {
    this.storagePath = storageDir ? path.join(storageDir, 'melopair_visitor_session.json') : null;
    this.cachedVisitorData = null;
    this.fetchedAtMs = 0;
    this.gl = 'IN';
    this.hl = 'en';
    this._load();
  }

  _load() {
    try {
      const locale = Intl.DateTimeFormat().resolvedOptions().locale || 'en-IN';
      const parts = locale.split('-');
      if (parts[1]) this.gl = parts[1].toUpperCase();
      if (parts[0]) this.hl = parts[0].toLowerCase();
    } catch (_) {}

    if (!this.storagePath) return;
    try {
      if (fs.existsSync(this.storagePath)) {
        const data = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
        if (data?.visitorData) {
          this.cachedVisitorData = data.visitorData;
          this.fetchedAtMs = Number(data.fetchedAtMs) || 0;
        }
      }
    } catch (_) {}
  }

  _save() {
    if (!this.storagePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      fs.writeFileSync(
        this.storagePath,
        JSON.stringify({ visitorData: this.cachedVisitorData, fetchedAtMs: this.fetchedAtMs, gl: this.gl })
      );
    } catch (_) {}
  }

  getDeviceRegionGl() {
    return this.gl || 'IN';
  }

  async ensureFreshVisitorData() {
    if (this.cachedVisitorData && Date.now() - this.fetchedAtMs < TTL_MS) {
      return this.cachedVisitorData;
    }

    try {
      const payload = JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: WEB_REMIX_VERSION,
            gl: this.getDeviceRegionGl(),
            hl: this.hl || 'en',
          },
        },
      });

      const body = await new Promise((resolve, reject) => {
        const req = https.request(
          'https://music.youtube.com/youtubei/v1/visitor_id?prettyPrint=false',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
              'Origin': 'https://music.youtube.com',
              'Referer': 'https://music.youtube.com/',
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          }
        );
        req.on('error', reject);
        req.setTimeout(5000, () => req.destroy(new Error('visitor_id timeout')));
        req.write(payload);
        req.end();
      });

      const parsed = JSON.parse(body || '{}');
      const fresh = parsed?.responseContext?.visitorData;
      if (fresh) {
        this.cachedVisitorData = fresh;
        this.fetchedAtMs = Date.now();
        this._save();
      }
    } catch (_) {}

    return this.cachedVisitorData;
  }

  getWebRemixHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      'Origin': 'https://music.youtube.com',
      'Referer': 'https://music.youtube.com/',
    };
    if (this.cachedVisitorData) {
      headers['X-Goog-Visitor-Id'] = this.cachedVisitorData;
    }
    return headers;
  }

  getWebRemixClientContext() {
    const client = {
      clientName: 'WEB_REMIX',
      clientVersion: WEB_REMIX_VERSION,
      gl: this.getDeviceRegionGl(),
      hl: this.hl || 'en',
    };
    if (this.cachedVisitorData) {
      client.visitorData = this.cachedVisitorData;
    }
    return client;
  }
}

module.exports = { VisitorSessionManager };
