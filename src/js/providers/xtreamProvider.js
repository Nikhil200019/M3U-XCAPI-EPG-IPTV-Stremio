// xtreamProvider.js
// Extended to support series (shows) via Xtream API:
// - fetchData now retrieves series list when includeSeries !== false
// - fetchSeriesInfo lazily queries per-series episodes (get_series_info)
// episodes are transformed into Stremio 'videos' (season/episode).
const fetch = require("node-fetch");

// ---- PPV support -------------------------------------------------------
// PPV categories = category name containing PPV_KEYWORD(S) as a whole word.
// They always bypass KEEP_CATEGORIES (EXCLUDE_CATEGORIES still applies).
const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const parseList = (v) =>
  (v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const wordRe = (list) =>
  list.length
    ? new RegExp("(^|[^a-z0-9])(" + list.map(escRe).join("|") + ")([^a-z0-9]|$)", "i")
    : null;
const ppvList = parseList(process.env.PPV_KEYWORD || "ppv");
const ppvRe = wordRe(ppvList);
const isPPVCat = (cat) => !!ppvRe && ppvRe.test(String(cat || ""));

async function fetchData(addonInstance) {
  const { config } = addonInstance;
  const {
    xtreamUrl,
    xtreamUsername,
    xtreamPassword,
    xtreamUseM3U,
    xtreamOutput,
  } = config;

  if (!xtreamUrl || !xtreamUsername || !xtreamPassword) {
    throw new Error("Xtream credentials incomplete");
  }

  addonInstance.channels = [];
  addonInstance.movies = [];
  if (config.includeSeries !== false) addonInstance.series = [];
  addonInstance.epgData = {};

  const liveOnly = !!addonInstance.liveOnly;

  if (xtreamUseM3U && !liveOnly) {
    // M3U plus mode (series heuristic limited)
    const url =
      `${xtreamUrl}/get.php?username=${encodeURIComponent(xtreamUsername)}` +
      `&password=${encodeURIComponent(xtreamPassword)}` +
      `&type=m3u_plus` +
      (xtreamOutput ? `&output=${encodeURIComponent(xtreamOutput)}` : "");
    const resp = await fetch(url, {
      timeout: 30000,
      headers: { "User-Agent": "Stremio M3U/EPG Addon (xtreamProvider/m3u)" },
    });
    if (!resp.ok) throw new Error("Xtream M3U fetch failed");
    const text = await resp.text();
    const items = addonInstance.parseM3U(text);

    addonInstance.channels = items.filter((i) => i.type === "tv");
    addonInstance.movies = items.filter((i) => i.type === "movie");

    if (config.includeSeries !== false) {
      const seriesCandidates = items.filter((i) => i.type === "series");
      // Reduce duplication by grouping by cleaned series name
      const seen = new Map();
      for (const sc of seriesCandidates) {
        const baseName = sc.name.replace(/\bS\d{1,2}E\d{1,2}\b.*$/i, "").trim();
        if (!seen.has(baseName)) {
          seen.set(baseName, {
            id: `iptv_series_${cryptoHash(baseName)}`,
            series_id: cryptoHash(baseName),
            name: baseName,
            type: "series",
            poster: sc.logo || sc.attributes?.["tvg-logo"],
            plot: sc.attributes?.["plot"] || "",
            category: sc.category,
            attributes: {
              "tvg-logo": sc.logo || sc.attributes?.["tvg-logo"],
              "group-title": sc.category || sc.attributes?.["group-title"],
              plot: sc.attributes?.["plot"] || "",
            },
          });
        }
      }
      addonInstance.series = Array.from(seen.values());
    }
  } else {
    // JSON API mode
    const base = `${xtreamUrl}/player_api.php?username=${encodeURIComponent(xtreamUsername)}&password=${encodeURIComponent(xtreamPassword)}`;
    // Fetch streams + category lists in parallel to map category_id -> category_name
    const [liveResp, vodResp, liveCatsResp, vodCatsResp] = await Promise.all([
      fetch(`${base}&action=get_live_streams`, { timeout: 30000 }),
      liveOnly ? null : fetch(`${base}&action=get_vod_streams`, { timeout: 30000 }),
      fetch(`${base}&action=get_live_categories`, { timeout: 20000 }).catch(
        () => null,
      ),
      liveOnly
        ? null
        : fetch(`${base}&action=get_vod_categories`, { timeout: 20000 }).catch(
            () => null,
          ),
    ]);

    if (!liveResp.ok) throw new Error("Xtream live streams fetch failed");
    if (!liveOnly && !vodResp.ok)
      throw new Error("Xtream VOD streams fetch failed");
    const live = await liveResp.json();
    const vod = liveOnly ? [] : await vodResp.json();

    let liveCatMap = {};
    addonInstance._liveCatNames = null;
    let vodCatMap = {};
    try {
      if (liveCatsResp && liveCatsResp.ok) {
        const arr = await liveCatsResp.json();
        if (Array.isArray(arr)) {
          for (const c of arr) {
            if (c && c.category_id && c.category_name)
              liveCatMap[c.category_id] = c.category_name;
          }
        }
      }
    } catch {
      /* ignore */
    }
    addonInstance._liveCatNames = Object.values(liveCatMap);
    try {
      if (vodCatsResp && vodCatsResp.ok) {
        const arr = await vodCatsResp.json();
        if (Array.isArray(arr)) {
          for (const c of arr) {
            if (c && c.category_id && c.category_name)
              vodCatMap[c.category_id] = c.category_name;
          }
        }
      }
    } catch {
      /* ignore */
    }

    addonInstance.channels = (Array.isArray(live) ? live : []).map((s) => {
      const cat =
        liveCatMap[s.category_id] || s.category_name || s.category_id || "Live";
      return {
        id: `iptv_live_${s.stream_id}`,
        name: s.name,
        type: "tv",
        url: `${xtreamUrl}/live/${xtreamUsername}/${xtreamPassword}/${s.stream_id}.${xtreamOutput || "m3u8"}`,
        logo: s.stream_icon,
        category: cat,
        epg_channel_id: s.epg_channel_id,
        attributes: {
          "tvg-logo": s.stream_icon,
          "tvg-id": s.epg_channel_id,
          "group-title": cat,
        },
      };
    });

    addonInstance.movies = (Array.isArray(vod) ? vod : []).map((s) => {
      const cat = vodCatMap[s.category_id] || s.category_name || "Movies";
      return {
        id: `iptv_vod_${s.stream_id}`,
        name: s.name,
        type: "movie",
        url: `${xtreamUrl}/movie/${xtreamUsername}/${xtreamPassword}/${s.stream_id}.${s.container_extension}`,
        poster: s.stream_icon,
        plot: s.plot,
        year: s.releasedate ? new Date(s.releasedate).getFullYear() : null,
        category: cat,
        attributes: {
          "tvg-logo": s.stream_icon,
          "group-title": cat,
          plot: s.plot,
        },
      };
    });

    if (config.includeSeries !== false && !liveOnly) {
      try {
        const [seriesResp, seriesCatsResp] = await Promise.all([
          fetch(`${base}&action=get_series`, { timeout: 35000 }),
          fetch(`${base}&action=get_series_categories`, {
            timeout: 20000,
          }).catch(() => null),
        ]);
        let seriesCatMap = {};
        try {
          if (seriesCatsResp && seriesCatsResp.ok) {
            const arr = await seriesCatsResp.json();
            if (Array.isArray(arr)) {
              for (const c of arr) {
                if (c && c.category_id && c.category_name)
                  seriesCatMap[c.category_id] = c.category_name;
              }
            }
          }
        } catch {
          /* ignore */
        }
        if (seriesResp.ok) {
          const seriesList = await seriesResp.json();
          if (Array.isArray(seriesList)) {
            addonInstance.series = seriesList.map((s) => {
              const cat =
                seriesCatMap[s.category_id] || s.category_name || "Series";
              return {
                id: `iptv_series_${s.series_id}`,
                series_id: s.series_id,
                name: s.name,
                type: "series",
                poster: s.cover,
                plot: s.plot,
                category: cat,
                attributes: {
                  "tvg-logo": s.cover,
                  "group-title": cat,
                  plot: s.plot,
                },
              };
            });
          }
        }
      } catch (e) {
        // Series optional
      }
    }
  }

  // Optional channel trimming by category name (env KEEP_CATEGORIES / EXCLUDE_CATEGORIES,
  // comma-separated whole-word, case-insensitive). Unset = keep everything.
  const parseList = (v) =>
    (v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const keepList = parseList(process.env.KEEP_CATEGORIES);
  const dropList = parseList(process.env.EXCLUDE_CATEGORIES);
  if (keepList.length || dropList.length) {
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const toRe = (list) =>
      list.length
        ? new RegExp("(^|[^a-z0-9])(" + list.map(esc).join("|") + ")([^a-z0-9]|$)", "i")
        : null;
    const keepRe = toRe(keepList);
    const dropRe = toRe(dropList);
    const before = addonInstance.channels.length;
    const allCats = new Set();
    const keptCats = new Set();
    addonInstance.channels = addonInstance.channels.filter((c) => {
      const cat = String(c.category || "");
      allCats.add(cat);
      if (dropRe && dropRe.test(cat)) return false;
      if (keepRe && !keepRe.test(cat) && !isPPVCat(cat)) return false;
      keptCats.add(cat);
      return true;
    });
    console.log(
      `[FILTER] channels ${before} -> ${addonInstance.channels.length}; categories ${allCats.size} -> ${keptCats.size}`,
    );
    console.log("[FILTER] kept categories:", [...keptCats].join(" ; ").slice(0, 3000));
    console.log(
      "[FILTER] dropped categories:",
      [...allCats].filter((x) => !keptCats.has(x)).join(" ; ").slice(0, 3000),
    );
  }

  for (const c of addonInstance.channels) c.isPPV = isPPVCat(c.category);
  if (ppvRe) {
    // PPV is dynamic: keep it OUT of the cached static list (and out of Redis).
    addonInstance.ppvChannels = addonInstance.channels.filter((c) => c.isPPV);
    // PPV genre list = all PPV category names (even ones with no events now)
    const dropRe2 = wordRe(parseList(process.env.EXCLUDE_CATEGORIES));
    const names = (addonInstance._liveCatNames || addonInstance.ppvChannels.map((c) => c.category))
      .map((n) => String(n || "").trim())
      .filter((n) => n && isPPVCat(n) && !(dropRe2 && dropRe2.test(n)));
    addonInstance.ppvCategories = [...new Set(names)];
    addonInstance.channels = addonInstance.channels.filter((c) => !c.isPPV);
    console.log(
      `[PPV] split: ${addonInstance.channels.length} static TV, ${addonInstance.ppvChannels.length} PPV (PPV not cached)`,
    );
  }

  // EPG handling:
  if (config.enableEpg) {
    const customEpgUrl =
      config.epgUrl && typeof config.epgUrl === "string" && config.epgUrl.trim()
        ? config.epgUrl.trim()
        : null;
    const epgSource = customEpgUrl
      ? customEpgUrl
      : `${xtreamUrl}/xmltv.php?username=${encodeURIComponent(xtreamUsername)}&password=${encodeURIComponent(xtreamPassword)}`;

    try {
      const epgResp = await fetch(epgSource, { timeout: 45000 });
      if (epgResp.ok) {
        const epgContent = await epgResp.text();
        addonInstance.epgData = await addonInstance.parseEPG(epgContent);
      }
    } catch {
      // Ignore EPG errors
    }
  }
}

async function fetchSeriesInfo(addonInstance, seriesId) {
  // For xtream JSON API only
  const { config } = addonInstance;
  if (!seriesId) return { videos: [] };
  if (
    !config ||
    !config.xtreamUrl ||
    !config.xtreamUsername ||
    !config.xtreamPassword
  )
    return { videos: [] };

  const base = `${config.xtreamUrl}/player_api.php?username=${encodeURIComponent(config.xtreamUsername)}&password=${encodeURIComponent(config.xtreamPassword)}`;
  try {
    const infoResp = await fetch(
      `${base}&action=get_series_info&series_id=${encodeURIComponent(seriesId)}`,
      { timeout: 25000 },
    );
    if (!infoResp.ok) return { videos: [] };
    const infoJson = await infoResp.json();
    const videos = [];
    // Xtream returns episodes keyed by season: { "1": [ { id, title, container_extension, episode_num, season, ...}, ... ], "2": [...] }
    const episodesObj = infoJson.episodes || {};
    Object.keys(episodesObj).forEach((seasonKey) => {
      const seasonEpisodes = episodesObj[seasonKey];
      if (Array.isArray(seasonEpisodes)) {
        for (const ep of seasonEpisodes) {
          const epId = ep.id;
          const container = ep.container_extension || "mp4";
          const url = `${config.xtreamUrl}/series/${encodeURIComponent(config.xtreamUsername)}/${encodeURIComponent(config.xtreamPassword)}/${epId}.${container}`;
          // Convert released date to ISO 8601 format
          let releasedRaw = ep.releasedate || ep.added || null;
          let releasedISO = null;
          if (releasedRaw) {
            releasedRaw = String(releasedRaw).trim();
            // Unix timestamp (all digits)
            if (/^\d{9,13}$/.test(releasedRaw)) {
              const ts =
                releasedRaw.length <= 10
                  ? parseInt(releasedRaw, 10) * 1000
                  : parseInt(releasedRaw, 10);
              const d = new Date(ts);
              if (!isNaN(d.getTime())) releasedISO = d.toISOString();
            } else {
              // Try parsing as date string
              const d = new Date(releasedRaw);
              if (!isNaN(d.getTime())) releasedISO = d.toISOString();
            }
          }

          videos.push({
            id: `iptv_series_ep_${epId}`,
            title: ep.title || `Episode ${ep.episode_num}`,
            season: parseInt(ep.season || seasonKey, 10),
            episode: parseInt(ep.episode_num || ep.episode || 0, 10),
            released: releasedISO,
            thumbnail:
              ep.info?.movie_image ||
              ep.info?.episode_image ||
              ep.info?.cover_big ||
              null,
            url,
            stream_id: epId,
          });
        }
      }
    });
    // Sort by season then episode
    videos.sort((a, b) => a.season - b.season || a.episode - b.episode);
    return { videos, fetchedAt: Date.now() };
  } catch {
    return { videos: [] };
  }
}

function cryptoHash(text) {
  return require("crypto")
    .createHash("md5")
    .update(text)
    .digest("hex")
    .slice(0, 12);
}

// Fetch ONLY the PPV categories' streams (tiny requests, no 7 MB list).
// Returns an array of channels (possibly empty) or null on failure.
async function refreshPPV(addonInstance) {
  const { xtreamUrl, xtreamUsername, xtreamPassword, xtreamOutput } =
    addonInstance.config;
  if (!ppvRe) {
    console.log("[PPV] disabled: no PPV_KEYWORD");
    return null;
  }
  if (!xtreamUrl || !xtreamUsername || !xtreamPassword) {
    console.log("[PPV] skipped: Xtream credentials missing in config");
    return null;
  }
  const base = `${xtreamUrl}/player_api.php?username=${encodeURIComponent(xtreamUsername)}&password=${encodeURIComponent(xtreamPassword)}`;
  try {
    const t0 = Date.now();
    const catsResp = await fetch(`${base}&action=get_live_categories`, {
      timeout: 15000,
    });
    if (!catsResp.ok) {
      console.log(`[PPV] categories request failed: HTTP ${catsResp.status}`);
      return null;
    }
    const cats = await catsResp.json();
    if (!Array.isArray(cats)) {
      console.log("[PPV] categories response was not a list");
      return null;
    }
    const dropRe = wordRe(parseList(process.env.EXCLUDE_CATEGORIES));
    const ppvCats = cats.filter(
      (c) =>
        c &&
        c.category_id &&
        isPPVCat(c.category_name) &&
        !(dropRe && dropRe.test(String(c.category_name))),
    );
    addonInstance.ppvCategories = [...new Set(ppvCats.map((c) => String(c.category_name).trim()))];
    console.log(
      `[PPV] ${cats.length} categories, ${ppvCats.length} PPV categories after exclude`,
    );
    const results = await Promise.all(
      ppvCats.map(async (c) => {
        try {
          const r = await fetch(
            `${base}&action=get_live_streams&category_id=${encodeURIComponent(c.category_id)}`,
            { timeout: 20000 },
          );
          if (!r.ok) {
            console.log(`[PPV] ${c.category_name}: HTTP ${r.status}`);
            return null;
          }
          const arr = await r.json();
          return Array.isArray(arr) ? { c, arr } : null;
        } catch (e) {
          console.log(`[PPV] ${c.category_name}: ${e.message}`);
          return null;
        }
      }),
    );
    const out = [];
    let failed = 0;
    for (const res of results) {
      if (!res) {
        failed++;
        continue;
      }
      for (const s of res.arr) {
        out.push({
          id: `iptv_live_${s.stream_id}`,
          name: s.name,
          type: "tv",
          url: `${xtreamUrl}/live/${xtreamUsername}/${xtreamPassword}/${s.stream_id}.${xtreamOutput || "m3u8"}`,
          logo: s.stream_icon,
          category: res.c.category_name,
          epg_channel_id: s.epg_channel_id,
          isPPV: true,
          attributes: {
            "tvg-logo": s.stream_icon,
            "tvg-id": s.epg_channel_id,
            "group-title": res.c.category_name,
          },
        });
      }
    }
    console.log(
      `[PPV] fetched ${out.length} channels from ${ppvCats.length - failed}/${ppvCats.length} categories in ${Date.now() - t0}ms`,
    );
    // If every category failed, report failure so the old list is kept
    if (ppvCats.length > 0 && failed === ppvCats.length) return null;
    return out;
  } catch (e) {
    console.log("[PPV] refresh failed:", e.message);
    return null;
  }
}

// Just the PPV category names (one small request) - used for the PPV genre dropdown.
async function fetchPPVCategories(addonInstance) {
  const { xtreamUrl, xtreamUsername, xtreamPassword } = addonInstance.config;
  if (!ppvRe || !xtreamUrl || !xtreamUsername || !xtreamPassword) return null;
  try {
    const r = await fetch(
      `${xtreamUrl}/player_api.php?username=${encodeURIComponent(xtreamUsername)}&password=${encodeURIComponent(xtreamPassword)}&action=get_live_categories`,
      { timeout: 15000 },
    );
    if (!r.ok) return null;
    const cats = await r.json();
    if (!Array.isArray(cats)) return null;
    const dropRe = wordRe(parseList(process.env.EXCLUDE_CATEGORIES));
    return cats
      .filter(
        (c) =>
          c &&
          c.category_name &&
          isPPVCat(c.category_name) &&
          !(dropRe && dropRe.test(String(c.category_name))),
      )
      .map((c) => String(c.category_name).trim());
  } catch (e) {
    console.log("[PPV] category list failed:", e.message);
    return null;
  }
}

module.exports = {
  helpers: { wordRe, parseList, isPPVCat, ppvRe },
  fetchPPVCategories,
  refreshPPV,
  fetchData,
  fetchSeriesInfo,
};
