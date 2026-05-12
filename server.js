const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const crypto = require("node:crypto");
const QRCode = require("qrcode");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");

let authCookie = "";
let wbiCache = null;

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32,
  15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19,
  29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml; charset=utf-8",
  ".ico": "image/x-icon"
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(text);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        req.destroy();
        reject(new Error("Request body is too large."));
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function normalizeCookie(cookie) {
  return String(cookie || "")
    .split(";")
    .map(part => part.trim())
    .filter(Boolean)
    .join("; ");
}

function cookieHeaderFromSetCookie(setCookies) {
  return (setCookies || [])
    .map(cookie => String(cookie).split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function mergeCookieHeaders(current, next) {
  const map = new Map();
  for (const source of [current, next]) {
    for (const part of normalizeCookie(source).split(";")) {
      const item = part.trim();
      if (!item) continue;
      const eq = item.indexOf("=");
      if (eq <= 0) continue;
      map.set(item.slice(0, eq), item.slice(eq + 1));
    }
  }
  return Array.from(map.entries()).map(([key, value]) => `${key}=${value}`).join("; ");
}

function extractKeyFromWbiUrl(value) {
  return String(value || "").split("/").pop().split(".")[0] || "";
}

function sanitizeWbiValue(value) {
  return String(value).replace(/[!'()*]/g, "");
}

function buildQuery(params) {
  return Object.keys(params)
    .sort()
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(sanitizeWbiValue(params[key]))}`)
    .join("&");
}

async function getWbiMixinKey() {
  const now = Date.now();
  if (wbiCache && wbiCache.expiresAt > now) return wbiCache.mixinKey;

  const data = await fetchBili("/x/web-interface/nav", {}, { skipWbi: true });
  const imgKey = extractKeyFromWbiUrl(data.data?.wbi_img?.img_url);
  const subKey = extractKeyFromWbiUrl(data.data?.wbi_img?.sub_url);
  const rawKey = imgKey + subKey;
  if (!rawKey) throw new Error("无法获取 B 站 WBI 签名密钥。");

  const mixinKey = WBI_MIXIN_KEY_ENC_TAB.map(index => rawKey[index] || "").join("").slice(0, 32);
  wbiCache = { mixinKey, expiresAt: now + 10 * 60 * 1000 };
  return mixinKey;
}

async function signWbiParams(params) {
  const signedParams = {
    ...params,
    wts: Math.round(Date.now() / 1000)
  };
  const query = buildQuery(signedParams);
  const mixinKey = await getWbiMixinKey();
  signedParams.w_rid = crypto.createHash("md5").update(query + mixinKey).digest("hex");
  return signedParams;
}

function parsePositiveInt(value, fallback, options = {}) {
  const number = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  if (options.max) return Math.min(number, options.max);
  return number;
}

function parseMid(input) {
  const text = String(input || "").trim();
  if (/^\d+$/.test(text)) return text;

  const spaceMatch = text.match(/space\.bilibili\.com\/(\d+)/i);
  if (spaceMatch) return spaceMatch[1];

  const queryMatch = text.match(/[?&](?:mid|uid|vmid)=(\d+)/i);
  if (queryMatch) return queryMatch[1];

  return "";
}

function simplifyBiliError(data, fallback = "Bilibili request failed.") {
  if (!data || typeof data !== "object") return fallback;
  const code = data.code ?? "unknown";
  const message = data.message || data.msg || fallback;
  if (code === -101) return "账号未登录。请扫码登录后重试。";
  if (code === -352) return "请求触发风控。请稍后再试，或重启服务后重新扫码登录。";
  if (code === 22115) return "该用户隐藏了关注/粉丝列表，当前登录态无法查看。";
  return `${message} (code: ${code})`;
}

async function fetchBili(endpoint, params = {}, options = {}) {
  const url = new URL(endpoint, "https://api.bilibili.com");
  const requestParams = options.wbi ? await signWbiParams(params) : params;
  for (const [key, value] of Object.entries(requestParams)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    headers: {
      "accept": "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "cache-control": "no-cache",
      "pragma": "no-cache",
      "referer": options.referer || "https://www.bilibili.com/",
      "origin": "https://www.bilibili.com",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      ...(authCookie ? { "cookie": authCookie } : {})
    }
  });

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Bilibili returned ${response.status}: ${text.slice(0, 120)}`);
  }

  if (!response.ok) {
    throw new Error(`Bilibili returned HTTP ${response.status}: ${simplifyBiliError(data)}`);
  }

  return data;
}

async function getCurrentLoginUser() {
  if (!authCookie) return null;
  const data = await fetchBili("/x/web-interface/nav", {}, { skipWbi: true });
  if (data.code !== 0 || !data.data?.isLogin || !data.data?.mid) return null;
  return {
    mid: String(data.data.mid),
    name: data.data.uname || "",
    face: data.data.face || "",
    level: Number(data.data.level_info?.current_level ?? 0),
    vipStatus: Number(data.data.vipStatus ?? 0)
  };
}

async function fetchPassport(endpoint, params = {}) {
  const url = new URL(endpoint, "https://passport.bilibili.com");
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    redirect: "manual",
    headers: {
      "accept": "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "cache-control": "no-cache",
      "pragma": "no-cache",
      "referer": "https://www.bilibili.com/",
      "origin": "https://www.bilibili.com",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      ...(authCookie ? { "cookie": authCookie } : {})
    }
  });

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Bilibili passport returned ${response.status}: ${text.slice(0, 120)}`);
  }

  return {
    data,
    setCookies: typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : []
  };
}

function mapUserCard(cardData, mid) {
  const card = cardData?.card || cardData || {};
  return {
    mid: String(card.mid || mid || ""),
    name: card.name || card.uname || "",
    face: card.face || "",
    sign: card.sign || "",
    follower: Number(card.fans ?? card.follower ?? 0),
    following: Number(card.attention ?? card.friend ?? 0),
    officialTitle: card.Official?.title || card.official_verify?.desc || "",
    officialType: Number(card.Official?.type ?? card.official_verify?.type ?? -1),
    level: Number(card.level_info?.current_level ?? 0),
    vipStatus: Number(card.vip?.status ?? 0)
  };
}

function proxyImageUrl(value) {
  if (!value) return "";
  return `/api/image?url=${encodeURIComponent(value)}`;
}

function mapFollower(item) {
  return {
    mid: String(item.mid || item.uid || ""),
    name: item.uname || item.name || "",
    face: item.face || "",
    sign: item.sign || "",
    mtime: item.mtime || 0,
    officialTitle: item.official_verify?.desc || item.official?.title || "",
    officialType: Number(item.official_verify?.type ?? item.official?.type ?? -1),
    vipStatus: Number(item.vip?.vipStatus ?? item.vip?.status ?? 0)
  };
}

function mapStat(data, mid) {
  return {
    mid: String(data?.mid || mid),
    following: Number(data?.following ?? 0),
    follower: Number(data?.follower ?? 0)
  };
}

async function handleApi(req, res, url) {
  try {
    if (req.method === "GET" && url.pathname === "/api/image") {
      const imageUrl = new URL(String(url.searchParams.get("url") || ""));
      const host = imageUrl.hostname.toLowerCase();
      const allowed = host === "hdslb.com" || host.endsWith(".hdslb.com")
        || host === "biliimg.com" || host.endsWith(".biliimg.com")
        || host === "bilibili.com" || host.endsWith(".bilibili.com");

      if (!allowed || !/^https?:$/.test(imageUrl.protocol)) {
        sendText(res, 400, "Unsupported image host");
        return;
      }

      const imageResponse = await fetch(imageUrl, {
        headers: {
          "accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          "referer": "https://www.bilibili.com/",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
        }
      });

      if (!imageResponse.ok) {
        sendText(res, imageResponse.status, "Image request failed");
        return;
      }

      const buffer = Buffer.from(await imageResponse.arrayBuffer());
      res.writeHead(200, {
        "content-type": imageResponse.headers.get("content-type") || "image/jpeg",
        "cache-control": "public, max-age=86400"
      });
      res.end(buffer);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/session") {
      const user = await getCurrentLoginUser();
      sendJson(res, 200, { hasCookie: Boolean(authCookie), user });
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/api/session") {
      authCookie = "";
      sendJson(res, 200, { hasCookie: false });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/login/qrcode") {
      const result = await fetchPassport("/x/passport-login/web/qrcode/generate");
      if (result.data.code !== 0 || !result.data.data?.url || !result.data.data?.qrcode_key) {
        sendJson(res, 502, { error: simplifyBiliError(result.data, "生成二维码失败。"), raw: result.data });
        return;
      }

      const qrcodeUrl = result.data.data.url;
      const image = await QRCode.toDataURL(qrcodeUrl, {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 240,
        color: {
          dark: "#18202a",
          light: "#ffffff"
        }
      });

      sendJson(res, 200, {
        key: result.data.data.qrcode_key,
        url: qrcodeUrl,
        image
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/login/qrcode/poll") {
      const key = String(url.searchParams.get("key") || "").trim();
      if (!/^[a-f0-9]{32}$/i.test(key)) {
        sendJson(res, 400, { error: "二维码 key 无效，请重新生成二维码。" });
        return;
      }

      const result = await fetchPassport("/x/passport-login/web/qrcode/poll", { qrcode_key: key });
      if (result.data.code !== 0) {
        sendJson(res, 502, { error: simplifyBiliError(result.data, "检查扫码状态失败。"), raw: result.data });
        return;
      }

      const statusCode = Number(result.data.data?.code);
      if (statusCode === 0) {
        const loginCookie = cookieHeaderFromSetCookie(result.setCookies);
        if (loginCookie) {
          authCookie = mergeCookieHeaders(authCookie, loginCookie);
        }
        const user = await getCurrentLoginUser();

        sendJson(res, 200, {
          status: user ? "success" : "pending",
          hasCookie: Boolean(authCookie),
          user,
          message: user ? "登录成功。" : "扫码已确认，但未收到有效登录态，请重新生成二维码。",
          url: result.data.data?.url || "",
          refreshToken: result.data.data?.refresh_token || ""
        });
        return;
      }

      const statusText = {
        86101: "等待扫码",
        86090: "已扫码，等待手机确认",
        86038: "二维码已过期"
      }[statusCode] || result.data.data?.message || "等待确认";

      sendJson(res, 200, {
        status: statusCode === 86038 ? "expired" : "pending",
        code: statusCode,
        hasCookie: Boolean(authCookie),
        message: statusText
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/user") {
      const requestedMid = parseMid(url.searchParams.get("mid"));
      const loginUser = requestedMid ? null : await getCurrentLoginUser();
      const mid = requestedMid || loginUser?.mid || "";
      if (!mid) {
        sendJson(res, 401, { error: "请先扫码登录，系统会自动使用当前登录账号。" });
        return;
      }

      const data = await fetchBili("/x/web-interface/card", { mid });
      if (data.code !== 0) {
        sendJson(res, 502, { error: simplifyBiliError(data), raw: data });
        return;
      }

      const user = mapUserCard(data.data, mid);
      user.faceProxy = proxyImageUrl(user.face);
      sendJson(res, 200, { user, raw: data.data });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/followers") {
      const requestedMid = parseMid(url.searchParams.get("mid"));
      const loginUser = requestedMid ? null : await getCurrentLoginUser();
      const mid = requestedMid || loginUser?.mid || "";
      const page = parsePositiveInt(url.searchParams.get("page"), 1);
      const pageSize = parsePositiveInt(url.searchParams.get("pageSize"), 50, { max: 50 });

      if (!mid) {
        sendJson(res, 401, { error: "请先扫码登录，系统会自动使用当前登录账号。" });
        return;
      }

      const data = await fetchBili("/x/relation/followers", {
        vmid: mid,
        pn: page,
        ps: pageSize,
        order: "desc"
      }, {
        wbi: true,
        referer: `https://space.bilibili.com/${mid}/fans/fans`
      });

      if (data.code !== 0) {
        sendJson(res, 502, { error: simplifyBiliError(data), raw: data });
        return;
      }

      const list = Array.isArray(data.data?.list)
        ? data.data.list.map(item => {
            const user = mapFollower(item);
            user.faceProxy = proxyImageUrl(user.face);
            return user;
          })
        : [];
      sendJson(res, 200, {
        list,
        page,
        pageSize,
        total: Number(data.data?.total ?? 0),
        reVersion: data.data?.re_version ?? 0
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/followings") {
      const requestedMid = parseMid(url.searchParams.get("mid"));
      const loginUser = requestedMid ? null : await getCurrentLoginUser();
      const mid = requestedMid || loginUser?.mid || "";
      const page = parsePositiveInt(url.searchParams.get("page"), 1);
      const pageSize = parsePositiveInt(url.searchParams.get("pageSize"), 50, { max: 50 });

      if (!mid) {
        sendJson(res, 401, { error: "请先扫码登录，系统会自动使用当前登录账号。" });
        return;
      }

      const data = await fetchBili("/x/relation/followings", {
        vmid: mid,
        pn: page,
        ps: pageSize,
        order: "desc"
      }, {
        wbi: true,
        referer: `https://space.bilibili.com/${mid}/relation/follow`
      });

      if (data.code !== 0) {
        sendJson(res, 502, { error: simplifyBiliError(data), raw: data });
        return;
      }

      const list = Array.isArray(data.data?.list)
        ? data.data.list.map(item => {
            const user = mapFollower(item);
            user.faceProxy = proxyImageUrl(user.face);
            return user;
          })
        : [];
      sendJson(res, 200, {
        list,
        page,
        pageSize,
        total: Number(data.data?.total ?? 0),
        reVersion: data.data?.re_version ?? 0
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stats") {
      const body = await readRequestBody(req);
      const payload = body ? JSON.parse(body) : {};
      const mids = Array.from(new Set((payload.mids || []).map(parseMid).filter(Boolean))).slice(0, 50);

      if (!mids.length) {
        sendJson(res, 400, { error: "没有可查询的 UID。" });
        return;
      }

      const results = [];
      for (const mid of mids) {
        try {
          const data = await fetchBili("/x/relation/stat", { vmid: mid });
          if (data.code === 0) {
            results.push({ ok: true, ...mapStat(data.data, mid) });
          } else {
            results.push({ ok: false, mid, error: simplifyBiliError(data) });
          }
        } catch (error) {
          results.push({ ok: false, mid, error: error.message });
        }
        await sleep(120);
      }

      sendJson(res, 200, { results });
      return;
    }

    sendJson(res, 404, { error: "API endpoint not found." });
  } catch (error) {
    sendJson(res, 500, { error: error.message || "Internal server error." });
  }
}

function serveStatic(req, res, url) {
  const rawPath = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const safePath = path.normalize(rawPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendText(res, 403, "Forbidden");
    return;
  }

  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      sendText(res, 404, "Not found");
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME_TYPES[extension] || "application/octet-stream",
      "cache-control": "no-store"
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url);
    return;
  }
  serveStatic(req, res, url);
});

server.listen(PORT, () => {
  console.log(`Bilibili follower ranker is running at http://localhost:${PORT}`);
});
