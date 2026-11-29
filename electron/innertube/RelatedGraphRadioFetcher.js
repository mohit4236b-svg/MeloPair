const https = require('https');

function parseDurationSeconds(text = '') {
  const parts = String(text).trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function extractTracksFromJson(obj, out = [], seen = new Set()) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) extractTracksFromJson(item, out, seen);
    return out;
  }

  // Case 1: playlistPanelVideoRenderer (from /next RDAMVM)
  if (obj.playlistPanelVideoRenderer) {
    const r = obj.playlistPanelVideoRenderer;
    const videoId = r.videoId || r.navigationEndpoint?.watchEndpoint?.videoId;
    const title = r.title?.runs?.map((x) => x.text).join('') || '';
    const artist = r.longBylineText?.runs?.[0]?.text || r.shortBylineText?.runs?.[0]?.text || '';
    const thumbs = r.thumbnail?.thumbnails || [];
    const artwork = thumbs[thumbs.length - 1]?.url || '';
    const durText = r.lengthText?.runs?.[0]?.text || '';
    if (videoId && title && !seen.has(videoId)) {
      seen.add(videoId);
      out.push({
        id: videoId,
        title,
        artist,
        artwork,
        thumbnail: artwork,
        duration: parseDurationSeconds(durText),
        durationText: durText,
      });
    }
  }

  // Case 2: musicResponsiveListItemRenderer (from /browse MPTRt_ / playlists)
  if (obj.musicResponsiveListItemRenderer) {
    const r = obj.musicResponsiveListItemRenderer;
    const videoId =
      r.playlistItemData?.videoId ||
      r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
    const flex = r.flexColumns || [];
    const title = flex[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.map((x) => x.text).join('') || '';
    const artist = flex[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text || '';
    const thumbs = r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
    const artwork = thumbs[thumbs.length - 1]?.url || '';
    if (videoId && title && !seen.has(videoId)) {
      seen.add(videoId);
      out.push({
        id: videoId,
        title,
        artist,
        artwork,
        thumbnail: artwork,
        duration: 0,
      });
    }
  }

  for (const key of Object.keys(obj)) {
    if (key !== 'playlistPanelVideoRenderer' && key !== 'musicResponsiveListItemRenderer') {
      extractTracksFromJson(obj[key], out, seen);
    }
  }
  return out;
}

class RelatedGraphRadioFetcher {
  constructor(visitorSessionManager) {
    this.visitorSessionManager = visitorSessionManager;
  }

  _postWebRemix(endpoint, payloadObj) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({
        context: { client: this.visitorSessionManager.getWebRemixClientContext() },
        ...payloadObj,
      });
      const headers = this.visitorSessionManager.getWebRemixHeaders();
      headers['Content-Length'] = Buffer.byteLength(body);

      const req = https.request(
        `https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`,
        { method: 'POST', headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        }
      );
      req.on('error', reject);
      req.setTimeout(7000, () => req.destroy(new Error(`${endpoint} timeout`)));
      req.write(body);
      req.end();
    });
  }

  async fetchRdamvmQueue(videoId) {
    try {
      const text = await this._postWebRemix('next', {
        videoId,
        playlistId: `RDAMVM${videoId}`,
        isAudioOnly: true,
      });
      const json = JSON.parse(text || '{}');
      return extractTracksFromJson(json);
    } catch (_) {
      return [];
    }
  }

  async fetchRelatedBrowseId(videoId) {
    try {
      const text = await this._postWebRemix('next', { videoId, isAudioOnly: true });
      const match = text.match(/"browseId"\s*:\s*"(MPTRt_[^"]+)"/);
      return match ? match[1] : null;
    } catch (_) {
      return null;
    }
  }

  async fetchRelatedPools(relatedBrowseId) {
    try {
      const text = await this._postWebRemix('browse', { browseId: relatedBrowseId });
      const playlistIds = [...new Set([...text.matchAll(/"browseId"\s*:\s*"((?:VL|RDCLAK)[^"]+)"/g)].map((m) => m[1]))].slice(0, 10);
      const artistIds = [...new Set([...text.matchAll(/"browseId"\s*:\s*"(UC[^"]+)"/g)].map((m) => m[1]))].slice(0, 10);
      const similarSongs = extractTracksFromJson(JSON.parse(text || '{}'));
      return { similarSongs, recommendedPlaylistIds: playlistIds, similarArtistIds: artistIds };
    } catch (_) {
      return { similarSongs: [], recommendedPlaylistIds: [], similarArtistIds: [] };
    }
  }

  async fetchPlaylistTracks(playlistBrowseId, limit = 25) {
    try {
      const text = await this._postWebRemix('browse', { browseId: playlistBrowseId });
      return extractTracksFromJson(JSON.parse(text || '{}')).slice(0, limit);
    } catch (_) {
      return [];
    }
  }

  async fetchHybridRadioPool(seedVideoId, seedArtist = '', seedTitle = '', rotationIndex = 0) {
    await this.visitorSessionManager.ensureFreshVisitorData();

    const [rdamvmTracks, relatedId] = await Promise.all([
      this.fetchRdamvmQueue(seedVideoId),
      this.fetchRelatedBrowseId(seedVideoId),
    ]);

    const pools = relatedId
      ? await this.fetchRelatedPools(relatedId)
      : { similarSongs: [], recommendedPlaylistIds: [], similarArtistIds: [] };

    let playlistTracks = [];
    if (pools.recommendedPlaylistIds.length > 0) {
      const plIdx = rotationIndex % pools.recommendedPlaylistIds.length;
      playlistTracks = await this.fetchPlaylistTracks(pools.recommendedPlaylistIds[plIdx], 25);
    }

    if (rotationIndex === 0) {
      return [
        ...rdamvmTracks.slice(0, 9),
        ...pools.similarSongs.slice(0, 10),
        ...playlistTracks.slice(0, 7),
      ];
    }
    return [...playlistTracks, ...pools.similarSongs, ...rdamvmTracks];
  }
}

module.exports = { RelatedGraphRadioFetcher };
