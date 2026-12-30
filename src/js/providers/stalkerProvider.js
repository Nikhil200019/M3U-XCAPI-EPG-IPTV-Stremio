// Stalker / Ministra (MAG) portal provider: login with portal URL + MAC.
// Live TV only. Stream links are requested at play time (they expire).
const fetch = require("node-fetch");
const crypto = require("crypto");
const { helpers } = require("./xtreamProvider");
const { wordRe, parseList, isPPVCat, ppvRe } = helpers;

const UA =
  "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG250 stbapp ver: 2 rev: 250 Safari/533.3";

function portalRoots(cfgUrl) {
  const u = new URL(cfgUrl);
  const origin = u.origin;
  let root = origin + u.pathname.replace(/\/+$/, "").replace(/\/c$/i, "");
  const list = [
    root + "/portal.php",
    root + "/server/load.php",
    root + "/stalker_portal/server/load.php",
    origin + "/portal.php",
    origin + "/server/load.php",
    origin + "/stalker_portal/server/load.php",
  ];
  return { origin, root, endpoints: [...new Set(list)] };
}

function ids(mac) {
  const sn = crypto.createHash("md5").update(mac).digest("hex").slice(0, 13).toUpperCase();
  const dev = crypto.createHash("sha256").update(mac).digest("hex").toUpperCase();
  return { sn, dev };
}

function headers(mac, token) {
  const h = {
    "User-Agent": UA,
    "X-User-Agent": "Model: MAG250; Link: WiFi",
    Accept: "*/*",
    Cookie: `mac=${encodeURIComponent(mac)}; stb_lang=en; timezone=GMT`,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function getJson(url, mac, token, timeout = 20000) {
  const r = await fetch(url, { headers: headers(mac, token), timeout });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("portal returned non-JSON");
  }
}

// Handshake (+ profile). Session is cached on the addon instance.
async function login(addon, force = false) {
  const cfg = addon.config;
  const mac = String(cfg.stalkerMac || "").trim().toUpperCase();
  if (!cfg.stalkerUrl || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) {
    throw new Error("Stalker URL or MAC missing/invalid (MAC format AA:BB:CC:DD:EE:FF)");
  }
  if (!force && addon._stalker && Date.now() - addon._stalker.at < 20 * 60 * 1000) {
    return addon._stalker;
  }
  const { origin, root, endpoints } = portalRoots(cfg.stalkerUrl);
  const tried = [];
  for (const ep of endpoints) {
    try {
      const hs = await getJson(`${ep}?type=stb&action=handshake&token=&JsHttpRequest=1-xml`, mac, null, 15000);
      const token = hs && hs.js && hs.js.token;
      if (!token) {
        tried.push(`${ep}: no token`);
        continue;
      }
      const { sn, dev } = ids(mac);
      try {
        const prof = await getJson(
          `${ep}?type=stb&action=get_profile&hd=1&num_banks=2&sn=${sn}&stb_type=MAG250&client_type=STB&video_out=hdmi&device_id=${dev}&device_id2=${dev}&signature=&auth_second_step=1&hw_version=1.7-BD-00&not_valid_token=0&api_signature=263&prehash=&JsHttpRequest=1-xml`,
          mac,
          token,
          15000,
        );
        const p = (prof && prof.js) || {};
        console.log(
          "[STALKER] profile:",
          JSON.stringify({
            status: p.status,
            blocked: p.blocked,
            expire_billing_date: p.expire_billing_date,
            end_date: p.end_date,
            tariff_plan: p.tariff_plan_id,
            keys: Object.keys(p).length,
          }),
        );
      } catch (e) {
        console.log("[STALKER] get_profile failed (continuing):", e.message);
      }
      try {
        const info = await getJson(`${ep}?type=account_info&action=get_main_info&JsHttpRequest=1-xml`, mac, token, 10000);
        const i = (info && info.js) || {};
        console.log(
          "[STALKER] account:",
          JSON.stringify({ end_date: i.end_date, expire: i.expire_billing_date, phone: i.phone, status: i.status, tariff: i.tariff_plan }),
        );
      } catch (e) {
        console.log("[STALKER] account info unavailable:", e.message);
      }
      addon._stalker = { ep, mac, token, origin, root, at: Date.now() };
      console.log("[STALKER] logged in via", ep);
      return addon._stalker;
    } catch (e) {
      tried.push(`${ep}: ${e.message}`);
    }
  }
  throw new Error("Stalker handshake failed. Tried: " + tried.join(" | "));
}

// Call with one automatic re-login if the token was rejected
async function call(addon, query, timeout) {
  let ses = await login(addon);
  const url = (s) => `${s.ep}?${query}&JsHttpRequest=1-xml`;
  try {
    const j = await getJson(url(ses), ses.mac, ses.token, timeout);
    if (j && j.js !== undefined && j.js !== false) return j;
    throw new Error("empty/unauthorised response");
  } catch (e) {
    ses = await login(addon, true);
    return getJson(url(ses), ses.mac, ses.token, timeout);
  }
}

async function getGenres(addon) {
  const j = await call(addon, "type=itv&action=get_genres");
  const map = {};
  for (const g of Array.isArray(j.js) ? j.js : []) {
    if (g && g.id !== undefined && g.id !== "*") map[String(g.id)] = String(g.title || g.name || "").trim();
  }
  return map;
}

// Paged list (used for per-genre PPV refresh, and as a fallback for the full load)
async function orderedList(addon, genreId) {
  const out = [];
  let total = Infinity;
  for (let page = 1; page <= 200 && out.length < total; page++) {
    const j = await call(
      addon,
      `type=itv&action=get_ordered_list&genre=${encodeURIComponent(genreId)}&force_ch_link_check=&fav=0&sortby=number&hd=0&p=${page}`,
    );
    const js = j.js || {};
    const data = Array.isArray(js.data) ? js.data : Array.isArray(js) ? js : [];
    total = parseInt(js.total_items, 10) || data.length;
    if (!data.length) break;
    out.push(...data);
  }
  return out;
}

function absLogo(ses, logo) {
  if (!logo) return undefined;
  if (/^https?:\/\//i.test(logo)) return logo;
  if (logo.startsWith("/")) return ses.origin + logo;
  return `${ses.root}/misc/logos/320/${logo}`;
}

function mapChannel(ses, ch, genres, forcePPV) {
  const category = genres[String(ch.tv_genre_id)] || "Other";
  const id = `iptv_live_${ch.id}`;
  const logo = absLogo(ses, ch.logo);
  return {
    id,
    name: String(ch.name || "").trim(),
    type: "tv",
    url: "", // resolved at play time via create_link
    stalkerCmd: ch.cmd,
    logo,
    category,
    isPPV: forcePPV || isPPVCat(category),
    attributes: { "tvg-logo": logo, "tvg-id": String(ch.id), "group-title": category },
  };
}

async function fetchData(addon) {
  addon.channels = [];
  addon.movies = [];
  addon.series = [];
  addon.epgData = {};
  const ses = await login(addon, true);
  let genres = {};
  try {
    genres = await getGenres(addon);
  } catch (e) {
    console.log("[STALKER] get_genres failed:", e.message);
  }
  console.log(`[STALKER] ${Object.keys(genres).length} genres loaded`);
  let raw = [];
  try {
    const j = await call(addon, "type=itv&action=get_all_channels", 60000);
    raw = j.js && Array.isArray(j.js.data) ? j.js.data : Array.isArray(j.js) ? j.js : [];
    if (!raw.length) console.log("[STALKER] get_all_channels returned no channels. Response:", JSON.stringify(j).slice(0, 300));
  } catch (e) {
    console.log("[STALKER] get_all_channels failed:", e.message);
  }
  if (!raw.length) {
    console.log("[STALKER] falling back to paged get_ordered_list");
    try {
      raw = await orderedList(addon, "*");
    } catch (e) {
      console.log("[STALKER] get_ordered_list failed:", e.message);
    }
  }
  console.log(`[STALKER] ${raw.length} channels, ${Object.keys(genres).length} genres`);
  if (!raw.length) {
    console.log("[STALKER] 0 channels from the portal itself (not the filter). Likely an expired/unsubscribed MAC or no live package assigned.");
  }
  addon._liveCatNames = Object.values(genres);
  let channels = raw.filter((c) => c && c.id !== undefined && c.cmd).map((c) => mapChannel(ses, c, genres, false));

  // Same KEEP/EXCLUDE filter as the Xtream provider
  const keepRe = wordRe(parseList(process.env.KEEP_CATEGORIES));
  const dropRe = wordRe(parseList(process.env.EXCLUDE_CATEGORIES));
  if (keepRe || dropRe) {
    const before = channels.length;
    channels = channels.filter((c) => {
      const cat = c.category;
      if (dropRe && dropRe.test(cat)) return false;
      if (keepRe && !keepRe.test(cat) && !isPPVCat(cat)) return false;
      return true;
    });
    console.log(`[FILTER] channels ${before} -> ${channels.length}`);
  }
  if (ppvRe) {
    addon.ppvChannels = channels.filter((c) => c.isPPV);
    addon.channels = channels.filter((c) => !c.isPPV);
    addon.ppvCategories = [
      ...new Set(
        Object.values(genres).filter((n) => n && isPPVCat(n) && !(dropRe && dropRe.test(n))),
      ),
    ];
    console.log(`[PPV] split: ${addon.channels.length} static TV, ${addon.ppvChannels.length} PPV (PPV not cached)`);
  } else {
    addon.channels = channels;
  }
}

// Fresh PPV only: per PPV genre, paged. Returns array or null on failure.
async function refreshPPV(addon) {
  if (!ppvRe) return null;
  try {
    const ses = await login(addon);
    const genres = await getGenres(addon);
    const dropRe = wordRe(parseList(process.env.EXCLUDE_CATEGORIES));
    const ppvGenres = Object.entries(genres).filter(([, n]) => isPPVCat(n) && !(dropRe && dropRe.test(n)));
    addon.ppvCategories = [...new Set(ppvGenres.map(([, n]) => n))];
    console.log(`[PPV] ${Object.keys(genres).length} genres, ${ppvGenres.length} PPV genres after exclude`);
    const results = await Promise.all(
      ppvGenres.map(async ([id, name]) => {
        try {
          return (await orderedList(addon, id)).map((c) => mapChannel(ses, { ...c, tv_genre_id: id }, genres, true));
        } catch (e) {
          console.log(`[PPV] ${name}: ${e.message}`);
          return null;
        }
      }),
    );
    const ok = results.filter(Boolean);
    if (ppvGenres.length && !ok.length) return null;
    const out = ok.flat();
    console.log(`[PPV] fetched ${out.length} channels from ${ok.length}/${ppvGenres.length} genres`);
    return out;
  } catch (e) {
    console.log("[PPV] refresh failed:", e.message);
    return null;
  }
}

// Called when a stream is requested: turns the channel's cmd into a playable URL
async function resolveStream(addon, channel) {
  const strip = (c) => {
    const i = String(c || "").indexOf("http");
    return i >= 0 ? String(c).slice(i).trim() : "";
  };
  try {
    const j = await call(
      addon,
      `type=itv&action=create_link&cmd=${encodeURIComponent(channel.stalkerCmd)}&series=&forced_storage=undefined&disable_ad=0&download=0`,
    );
    const u = strip(j.js && j.js.cmd);
    if (u) return u;
  } catch (e) {
    console.log("[STALKER] create_link failed:", e.message);
  }
  const direct = strip(channel.stalkerCmd);
  return direct && !/localhost|127\.0\.0\.1/.test(direct) ? direct : null;
}

module.exports = { fetchData, refreshPPV, resolveStream };
