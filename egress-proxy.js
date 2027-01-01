import fs from "node:fs";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { resolveDirectLink, verifyDirectLink } from "./src/doodstream/resolver.js";
import { fetchStream } from "./src/http/client.js";

const HTML_PAGE = fs.readFileSync(new URL("client/dashboard.html", import.meta.url), "utf8");
const RESOLVE_PAGE = fs.readFileSync(new URL("client/resolver.html", import.meta.url), "utf8");

const PORT = Number(process.env.PORT) || 8700;
const REQUIRED_KEY = process.env.EGRESS_PROXY_KEY || "";
const UPSTREAM_HEADER_TIMEOUT_MS = positiveInteger(
  process.env.EGRESS_PROXY_HEADER_TIMEOUT_MS,
  15_000,
);

const PROXY_ALLOWED_EXTRA = process.env.PROXY_ALLOWED_DOMAINS;

const ALLOWED_BASE = [
  "itsnitrox.tech",
  "web.nxsha.app",
  "nxsha.app",
  // Metadata hosts fetched by AnitrailAPI's relay extractors. Only the JSON
  // endpoints ride this proxy — media/segment hosts stay off it on purpose so
  // video bytes never consume this service's bandwidth.
  "screenscape.me",
  "punkflix.net",
  "proxy.yenime.net",
  "proxy1.flikhub.net",
  "q.vidgold.vip",
  // v6 (play4u) metadata. `/api/watch.php` answers 403 to Cloudflare's
  // datacenter IP while answering 200 to residential IPs, so the single JSON
  // lookup rides this proxy.
  "play4u.org",
  // play4u's segment CDN — the same datacenter block applies to it. Listed to
  // measure whether Vercel's egress IP can carry playback at all. Serving video
  // through this proxy bills its bandwidth, so keeping these on the allowlist
  // is a capability, not a recommendation: only opt in deliberately.
  "chronovexx.vip",
  "valerianna.top",
  "nyxelstrom.date",
  "kaelithor.top",
  "elysianora.top",
  "kinetixora.trade",
  "zephyrine.top",
  "vesperlyn.vip",
  "neopulse.vip",
  "gothamnet.vip",
  "uprising.best",
  // Alternate nxsha host. `web.nxsha.app` returns 403 to Vercel's egress IP
  // while answering 200 to residential IPs, so nxsha needs a host that does
  // not apply the same datacenter block.
  "nxsha.space",
  "ydc1wes.me",
  "dpdns.org",
  "clarionwellbeing.cfd",
  "animanga.fun",
  "lizer123.site",
  "korso420dim.com",
  "tripplestream.online",
  "goodstream.cc",
  "doodstream.com",
  "playmogo.com",
  "dood.ws",
  "dood.video",
  "dood.so",
  "dood.sh",
  "dood.pm",
  "doodcdn.com",
  "dood.li",
  "myvidplay.com",
  "do7go.com",
  "cloudatacdn.com",
  "cloudadsts.com",
  "cloudadus.com",
  "dooodster.com",
  "porntn.com",
  "nvs2.porntn.com",
  "vidsrc.to",
  "vidsrc2.ru",
  "vidsrcme.ru",
  "vidsrcme.su",
  "vidsrc-me.ru",
  "vidsrc-embed.ru",
  "vidsrc-embed.su",
  "vidsrc.io",
  "quorumofquiddity.site",
];

if (PROXY_ALLOWED_EXTRA) {
  for (const d of PROXY_ALLOWED_EXTRA.split(",")) {
    const h = parseAllowedDomain(d);
    if (h) ALLOWED_BASE.push(h);
  }
}



const RE_HTTP = /^https?:$/;

const JSON_OK = JSON.stringify({ ok: true });
const JSON_MISSING = JSON.stringify({ error: "missing url" });
const JSON_INVALID = JSON.stringify({ error: "invalid url" });
const JSON_PROTO = JSON.stringify({ error: "only http/https supported" });
const JSON_HOST = JSON.stringify({ error: "host not allowed" });
const JSON_FORBIDDEN = JSON.stringify({ error: "forbidden" });
const JSON_BODY_TOO_LARGE = JSON.stringify({ error: "request body too large" });
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const CT_JSON = { "content-type": "application/json" };
const CONFIG_JSON = JSON.stringify({
  allowedHosts: ALLOWED_BASE.length,
  keyRequired: !!REQUIRED_KEY,
  headerTimeout: Math.round(UPSTREAM_HEADER_TIMEOUT_MS / 1000),
});

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeHost(host) {
  return host.toLowerCase().replace(/\.$/, "");
}

function parseAllowedDomain(value) {
  const candidate = value.trim();
  if (!candidate) return "";
  try {
    const normalized = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
    return normalizeHost(new URL(normalized).hostname);
  } catch {
    return "";
  }
}

function isAllowedHost(host) {
  if (!host) return false;
  const h = normalizeHost(host);
  return ALLOWED_BASE.some((b) => h === b || h.endsWith("." + b));
}

const DROP_REQ = new Set([
  "host", "content-length", "connection", "transfer-encoding",
  "keep-alive", "proxy-connection", "proxy-authorization", "te",
  "trailers", "x-proxy-key", "forwarded", "upgrade", "authorization",
  "cookie", "set-cookie", "x-api-key", "x-auth-token",
  // Vercel stamps these on every inbound request; forwarding them tells the
  // upstream we are on Vercel and leaks the original caller's IP.
  "x-real-ip", "x-vercel-id",
]);

const DROP_RES = new Set([...DROP_REQ, "content-encoding"]);

const DROP_PREFIXES = ["cf-", "x-amz-cf-", "x-amzn-", "x-forwarded-", "x-vercel-"];

function isDropped(name, dropSet) {
  const lower = name.toLowerCase();
  if (dropSet.has(lower)) return true;
  for (let i = 0; i < DROP_PREFIXES.length; i++) {
    if (lower.startsWith(DROP_PREFIXES[i])) return true;
  }
  return false;
}

function forwardHeaders(headers, dropSet) {
  const out = {};
  const iter = headers[Symbol.iterator] ? headers : Object.entries(headers);
  for (const [k, v] of iter) {
    if (!isDropped(k, dropSet) && v !== undefined) {
      out[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  return out;
}

function sendJson(res, status, body) {
  res.writeHead(status, CT_JSON);
  res.end(body);
}

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("request body too large");
    this.code = "ERR_BODY_TOO_LARGE";
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        fail(new RequestBodyTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.once("end", () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.once("aborted", () => fail(new Error("request aborted")));
    req.once("error", fail);
  });
}

function hasValidKey(provided) {
  if (typeof provided !== "string") return false;
  const expected = Buffer.from(REQUIRED_KEY);
  const received = Buffer.from(provided);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function parseTarget(value, base) {
  let parsed;
  try {
    parsed = new URL(value, base);
  } catch {
    return { error: "invalid" };
  }
  if (!RE_HTTP.test(parsed.protocol)) return { error: "protocol" };
  if (!isAllowedHost(parsed.hostname)) return { error: "host" };
  return { url: parsed };
}

function sendTargetError(res, error) {
  if (error === "host") return sendJson(res, 403, JSON_HOST);
  if (error === "protocol") return sendJson(res, 400, JSON_PROTO);
  return sendJson(res, 400, JSON_INVALID);
}

function safeTargetForLog(value) {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid target>";
  }
}

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function cancelBody(response) {
  try {
    if (response.body instanceof Readable) {
      response.body.destroy();
    } else {
      await response.body?.cancel();
    }
  } catch {}
}

function proxyError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function fetchAllowedTarget(target, { method, headers, body, signal }) {
  let currentUrl = target;
  let currentMethod = method;
  let currentBody = body;

  for (let redirects = 0; ; redirects += 1) {
    const upstream = await fetch(currentUrl, {
      method: currentMethod,
      headers,
      body: currentBody,
      signal,
      redirect: "manual",
    });

    if (!isRedirect(upstream.status)) return { upstream, target: currentUrl };

    const upstreamHeaders = upstream.headers;
    const location = typeof upstreamHeaders?.get === 'function' ? upstreamHeaders.get("location") : (upstreamHeaders?.location || upstreamHeaders?.Location || null);
    await cancelBody(upstream);
    if (!location) throw proxyError("ERR_REDIRECT_MISSING_LOCATION");
    if (redirects >= MAX_REDIRECTS) throw proxyError("ERR_TOO_MANY_REDIRECTS");

    const next = parseTarget(location, currentUrl);
    if (next.error) throw proxyError(`ERR_REDIRECT_${next.error.toUpperCase()}`);

    if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && currentMethod === "POST")) {
      currentMethod = "GET";
      currentBody = undefined;
    }
    currentUrl = next.url.toString();
  }
}

function createUpstreamRequestContext(req, res) {
  const controller = new AbortController();
  const abortForClientClose = () => {
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("client connection closed", "AbortError"));
    }
  };
  const headerTimer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("upstream response timeout", "TimeoutError"));
    }
  }, UPSTREAM_HEADER_TIMEOUT_MS);

  req.once("aborted", abortForClientClose);
  res.once("close", abortForClientClose);

  return {
    signal: controller.signal,
    clearHeaderTimeout: () => clearTimeout(headerTimer),
    dispose: () => {
      clearTimeout(headerTimer);
      req.removeListener("aborted", abortForClientClose);
      res.removeListener("close", abortForClientClose);
    },
  };
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  let target = "";
  const method = req.method || "GET";
  let upstreamContext = null;

  try {
    const reqUrl = new URL(req.url, "http://localhost:" + PORT);
    const pathname = reqUrl.pathname;

    if (pathname === "/health" || pathname === "/healthz") {
      res.writeHead(200, CT_JSON);
      res.end(JSON_OK);
      return;
    }

    if (pathname === "/api/config") {
      sendJson(res, 200, CONFIG_JSON);
      return;
    }

    if (pathname === "/resolve" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=600",
      });
      res.end(RESOLVE_PAGE);
      return;
    }

    if (pathname === "/api/resolve" && method === "POST") {
      try {
        const headerKey = req.headers["x-proxy-key"];
        const provided = typeof headerKey === "string" ? headerKey : "";
        if (REQUIRED_KEY && !hasValidKey(provided)) {
          sendJson(res, 403, JSON_FORBIDDEN);
          return;
        }
        const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        const videoId = (body.videoId || "").trim();
        if (!videoId || !/^[a-z0-9]+$/i.test(videoId)) {
          sendJson(res, 400, JSON.stringify({ error: "Invalid video ID" }));
          return;
        }
        const result = await resolveDirectLink(videoId);
        const verification = await verifyDirectLink(result.directLink, result.referer);
        if (!verification.ok) {
          sendJson(res, 502, JSON.stringify({ error: "Direct link check failed" }));
          return;
        }
        sendJson(res, 200, JSON.stringify({
          videoId: result.videoId,
          title: result.title,
          directLink: result.directLink,
          referer: result.referer,
          contentLength: verification.contentLength,
        }));
      } catch (error) {
        sendJson(res, 400, JSON.stringify({ error: error.message || "Could not resolve direct link" }));
      }
      return;
    }

    if (pathname === "/api/stream" && (method === "GET" || method === "HEAD")) {
      const directLink = reqUrl.searchParams.get("url");
      const referer = reqUrl.searchParams.get("referer") || directLink;
      if (!directLink) {
        sendJson(res, 400, JSON.stringify({ error: "Direct link URL is required" }));
        return;
      }
      if (REQUIRED_KEY) {
        const provided = reqUrl.searchParams.get("key") || "";
        if (!hasValidKey(provided)) { sendJson(res, 403, JSON_FORBIDDEN); return; }
      }
      const parsed = parseTarget(directLink);
      if (parsed.error) { sendTargetError(res, parsed.error); return; }
      try {
        const headers = { referer };
        if (req.headers.range) headers.range = req.headers.range;
        const upstream = await fetchStream(directLink, headers);
        res.writeHead(upstream.statusCode, upstream.headers);
        if (method === "HEAD") { upstream.stream.resume(); res.end(); return; }
        upstream.stream.pipe(res);
      } catch (err) {
        sendJson(res, 502, JSON.stringify({ error: err.message || "Proxy playback failed" }));
      }
      return;
    }

    if ((pathname === "/" || pathname === "") && !reqUrl.searchParams.has("url")) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=600",
      });
      res.end(HTML_PAGE);
      return;
    }

    if (REQUIRED_KEY) {
      const headerKey = req.headers["x-proxy-key"];
      const provided = typeof headerKey === "string" ? headerKey : reqUrl.searchParams.get("key") || "";
      if (!hasValidKey(provided)) {
        sendJson(res, 403, JSON_FORBIDDEN);
        return;
      }
    }

    target = reqUrl.searchParams.get("url");
    if (!target) {
      sendJson(res, 400, JSON_MISSING);
      return;
    }

    const parsedTarget = parseTarget(target);
    if (parsedTarget.error) {
      sendTargetError(res, parsedTarget.error);
      return;
    }
    target = parsedTarget.url.toString();

    let body;
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      body = await readBody(req);
    }

    const upHeaders = forwardHeaders(req.headers, DROP_REQ);
    // Drop the client's own encoding token first: `upHeaders` is a plain object,
    // so `Accept-Encoding` and `accept-encoding` are distinct keys and Node's
    // Headers would merge them into "gzip, br, identity". Since `content-encoding`
    // is stripped from the response below, any body the upstream still compresses
    // would arrive corrupt. Asking for `identity` is the only safe option.
    delete upHeaders["accept-encoding"];
    delete upHeaders["Accept-Encoding"];
    upHeaders["Accept-Encoding"] = "identity";

    upstreamContext = createUpstreamRequestContext(req, res);
    const { upstream, target: finalTarget } = await fetchAllowedTarget(target, {
      method,
      headers: upHeaders,
      body: body || undefined,
      signal: upstreamContext.signal,
    });
    upstreamContext.clearHeaderTimeout();
    target = finalTarget;

    const status = upstream.status;
    const outHeaders = forwardHeaders(upstream.headers, DROP_RES);

    if (status >= 400) {
      // Keep the upstream's own status. Collapsing every failure to 502 hides
      // the difference between "title not found" (404) and "we are blocked"
      // (403) and "slow down" (429), which is exactly what a caller needs to
      // decide whether to retry. The body is still replaced so an upstream HTML
      // error page is not mistaken for a successful JSON answer.
      await cancelBody(upstream);
      sendJson(res, status, JSON.stringify({ error: "upstream " + status }));
      upstreamContext.dispose();
      return;
    }

    res.writeHead(status, outHeaders);
    if (upstream.body) {
      const nodeStream = upstream.body instanceof Readable
        ? upstream.body
        : Readable.fromWeb(upstream.body);
      const dispose = () => upstreamContext?.dispose();
      nodeStream.once("error", () => {
        dispose();
        if (!res.destroyed) res.destroy();
      });
      res.once("finish", dispose);
      res.once("close", dispose);
      nodeStream.pipe(res);
    } else {
      res.end();
      upstreamContext.dispose();
    }

    console.log(`[${status}] ${method} ${safeTargetForLog(target)} ${Date.now() - t0}ms`);

  } catch (err) {
    upstreamContext?.dispose();
    if (err?.code === "ERR_BODY_TOO_LARGE") {
      if (!res.headersSent && !res.destroyed) sendJson(res, 413, JSON_BODY_TOO_LARGE);
      return;
    }
    if (req.aborted || res.destroyed) return;
    const elapsed = Date.now() - t0;
    const code =
      err?.name === "TimeoutError"
        ? "timeout"
        : typeof err?.code === "string"
          ? err.code
          : "error";
    console.log(`[ERR] ${method} ${safeTargetForLog(target)} ${elapsed}ms ${code}`);
    if (!res.headersSent) {
      sendJson(res, 502, JSON.stringify({ error: "proxy " + code }));
    } else {
      try { res.destroy(); } catch {}
    }
  }
});

server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;
server.requestTimeout = 120_000;
server.timeout = 0;

function gracefulShutdown() {
  console.log("Shutting down...");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

server.listen(PORT, () => {
  console.log("Egress proxy listening on port " + PORT + (REQUIRED_KEY ? " (key)" : " (open)"));
});
