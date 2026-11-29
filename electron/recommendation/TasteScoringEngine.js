const fs = require('fs');
const path = require('path');

const HOURS_48_MS = 48 * 60 * 60 * 1000;
const DAYS_7_MS = 7 * 24 * 60 * 60 * 1000;

function normalizePrimaryArtist(artist = '') {
  return String(artist || '')
    .split(/\s*(?:&|,|\/|;|\bfeat(?:uring)?\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)[0]
    .trim()
    .toLowerCase();
}

class TasteScoringEngine {
  constructor(storageDir = null) {
    this.storagePath = storageDir ? path.join(storageDir, 'melopair_taste_scoring.json') : null;
    this.tracksMap = {};
    this.artistsMap = {};
    this._load();
  }

  _load() {
    if (!this.storagePath) return;
    try {
      if (fs.existsSync(this.storagePath)) {
        const data = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
        this.tracksMap = data?.tracks || {};
        this.artistsMap = data?.artists || {};
      }
    } catch (_) {}
  }

  _saveCapped() {
    const cap = (obj, max) => {
      const keys = Object.keys(obj);
      if (keys.length > max) {
        for (const k of keys.slice(0, keys.length - max)) delete obj[k];
      }
    };
    cap(this.tracksMap, 500);
    cap(this.artistsMap, 200);
    if (!this.storagePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
      fs.writeFileSync(this.storagePath, JSON.stringify({ tracks: this.tracksMap, artists: this.artistsMap }));
    } catch (_) {}
  }

  recordCompletion(track) {
    const id = String(track?.id || '').trim();
    if (!id) return;
    const tObj = this.tracksMap[id] || {};
    tObj.lastPlayedAtMs = Date.now();
    tObj.playCount = (tObj.playCount || 0) + 1;
    tObj.completedCount = (tObj.completedCount || 0) + 1;
    this.tracksMap[id] = tObj;

    const artistKey = String(track?.artist || '').trim().toLowerCase();
    if (artistKey) {
      const aObj = this.artistsMap[artistKey] || {};
      aObj.completedCount = (aObj.completedCount || 0) + 1;
      this.artistsMap[artistKey] = aObj;
    }
    this._saveCapped();
  }

  recordEarlySkip(track) {
    const id = String(track?.id || '').trim();
    if (!id) return;
    const tObj = this.tracksMap[id] || {};
    tObj.lastPlayedAtMs = Date.now();
    tObj.playCount = (tObj.playCount || 0) + 1;
    tObj.earlySkipCount = (tObj.earlySkipCount || 0) + 1;
    this.tracksMap[id] = tObj;

    const artistKey = String(track?.artist || '').trim().toLowerCase();
    if (artistKey) {
      const aObj = this.artistsMap[artistKey] || {};
      aObj.earlySkipCount = (aObj.earlySkipCount || 0) + 1;
      this.artistsMap[artistKey] = aObj;
    }
    this._saveCapped();
  }

  rankAndDiversify(candidates = [], activeQueueIds = new Set(), seedArtist = '') {
    const now = Date.now();
    const seenKeys = new Set();
    const deduped = candidates.filter((track) => {
      const id = String(track?.id || '').trim();
      const normKey = `${String(track?.title || '').trim().toLowerCase()}|${String(track?.artist || '').trim().toLowerCase()}`;
      if (!id || activeQueueIds.has(id) || seenKeys.has(id) || seenKeys.has(normKey)) return false;
      seenKeys.add(id);
      seenKeys.add(normKey);
      return true;
    });

    const scored = deduped
      .map((track) => {
        const tObj = this.tracksMap[track.id];
        const aObj = this.artistsMap[String(track.artist || '').trim().toLowerCase()];
        let score = Math.random() * 12;

        if (tObj) {
          const lastPlayed = Number(tObj.lastPlayedAtMs) || 0;
          const age = now - lastPlayed;
          if (lastPlayed > 0 && age < HOURS_48_MS) score -= 100;
          else if (lastPlayed > 0 && age < DAYS_7_MS) score -= 35;

          const skips = Number(tObj.earlySkipCount) || 0;
          if (skips > 0) score -= 50 * skips;
          if ((Number(tObj.playCount) || 0) === 0) score += 25;
        } else {
          score += 25;
        }

        if (aObj) {
          if ((Number(aObj.earlySkipCount) || 0) >= 2) score -= 25;
          if ((Number(aObj.completedCount) || 0) > 0 || (Number(aObj.likedCount) || 0) > 0) score += 15;
        }
        if (normalizePrimaryArtist(track.artist) === normalizePrimaryArtist(seedArtist)) {
          score -= 5;
        }

        return { track, score };
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.track);

    // Enforce Artist Spacing: no two tracks by same primary artist within 3 slots (including seedArtist as slot 0)
    const result = [];
    const resultArtists = [];
    const seedNorm = normalizePrimaryArtist(seedArtist);
    if (seedNorm) resultArtists.push(seedNorm);
    const pool = [...scored];
    while (pool.length > 0) {
      const recentArtists = new Set(resultArtists.slice(-3));
      let pickIdx = pool.findIndex((t) => {
        const norm = normalizePrimaryArtist(t.artist);
        return !norm || !recentArtists.has(norm);
      });
      if (pickIdx < 0) pickIdx = 0;
      const picked = pool.splice(pickIdx, 1)[0];
      result.push(picked);
      resultArtists.push(normalizePrimaryArtist(picked.artist));
    }
    return result;
  }
}

module.exports = { TasteScoringEngine };
