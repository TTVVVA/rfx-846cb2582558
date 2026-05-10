const TEXT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".m3u8": "application/vnd.apple.mpegurl; charset=utf-8",
  ".m3u": "audio/x-mpegurl; charset=utf-8",
  ".ts": "video/mp2t",
  ".mp4": "video/mp4"
};

const STATIC_CACHE = {
  html: "no-store",
  code: "public, max-age=300, must-revalidate",
  asset: "public, max-age=31536000, immutable"
};

const LOG_LIMIT = 300;
const memoryLogs = [];
const memorySessions = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return optionsResponse();

    try {
      // Raiz "/" -> redirect 302 para /activity preservando querystring
      // (o Discord URL Mapping chama "/" e precisa de receber 2xx ou redirect)
      if (url.pathname === "/") {
        const dest = new URL(request.url);
        dest.pathname = "/activity";
        return Response.redirect(dest.toString(), 302);
      }

      if (url.pathname === "/activity" || url.pathname === "/activity/") {
        return serveActivityHtml(request, env);
      }

      if (url.pathname === "/activity/app.js") return serveStatic(request, env, "/activity/app.js", "code");
      if (url.pathname === "/activity/styles.css") return serveStatic(request, env, "/activity/styles.css", "code");
      if (url.pathname.startsWith("/activity/assets/")) return serveStatic(request, env, url.pathname, "asset");
      if (url.pathname.startsWith("/activity/lib/")) return serveStatic(request, env, url.pathname, "code");
      if (url.pathname.startsWith("/activity/css/") || url.pathname.startsWith("/activity/js/")) return serveStatic(request, env, url.pathname, "code");
      if (url.pathname === "/sdk/index.mjs") return serveStatic(request, env, "/sdk/index.mjs", "code");

      if (url.pathname === "/activity/session") return handleSession(request, env, ctx);
      if (url.pathname === "/activity/session/update-active") return handleUpdateActive(request, env, ctx);
      if (url.pathname === "/activity/channels") return handleChannels(request, env, ctx);
      if (url.pathname === "/activity/log") return handlePostLog(request, env, ctx);
      if (url.pathname === "/activity/logs") return handleGetLogs(request, env);
      if (url.pathname === "/proxy") return handleProxy(request, env, ctx);
      if (url.pathname === "/admin/session") return handleAdminSession(request, env, ctx);

      return json({ ok: false, error: "not_found", path: url.pathname }, 404);
    } catch (err) {
      await writeLog(env, ctx, "worker_error", { message: String(err?.message || err), path: url.pathname });
      return json({ ok: false, error: "worker_error", message: String(err?.message || err) }, 500);
    }
  }
};

async function serveActivityHtml(request, env) {
  const response = await fetchAsset(request, env, "/activity/index.html");
  let html = await response.text();
  html = html.replaceAll("__DISCORD_CLIENT_ID__", escapeHtml(env.DISCORD_CLIENT_ID || ""));
  return new Response(html, {
    status: 200,
    headers: staticHeaders(".html", STATIC_CACHE.html)
  });
}

async function serveStatic(request, env, pathname, kind) {
  const response = await fetchAsset(request, env, pathname);
  const ext = extension(pathname);
  const headers = staticHeaders(ext, STATIC_CACHE[kind] || STATIC_CACHE.code);
  return new Response(response.body, { status: response.status, headers });
}

async function fetchAsset(request, env, pathname) {
  if (!env.ASSETS) throw new Error("ASSETS binding missing. Check wrangler.toml.");
  const requestUrl = new URL(request.url);
  requestUrl.pathname = pathname;
  requestUrl.search = "";
  const response = await env.ASSETS.fetch(new Request(requestUrl, request));
  if (!response.ok) throw new Error(`Asset not found: ${pathname} (${response.status})`);
  return response;
}

function staticHeaders(ext, cacheControl) {
  return withSecurityHeaders({
    "content-type": TEXT_TYPES[ext] || "application/octet-stream",
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff"
  });
}

function withSecurityHeaders(headers) {
  return {
    ...headers,
    "cross-origin-resource-policy": "cross-origin",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=()",
    "content-security-policy": [
      "default-src 'self'",
      "script-src 'self' https://esm.sh https://cdn.jsdelivr.net",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: data: https:",
      "connect-src 'self' https: wss:",
      "frame-ancestors https://discord.com https://*.discord.com"
    ].join("; ")
  };
}

function corsHeaders(extra = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, range, if-range, if-none-match, if-modified-since",
    "access-control-expose-headers": "content-type, content-length, content-range, accept-ranges, cache-control, etag, last-modified",
    ...extra
  };
}

function optionsResponse() {
  return new Response(null, { status: 204, headers: corsHeaders({ "cache-control": "public, max-age=86400" }) });
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: corsHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders
    })
  });
}

async function handleSession(request, env, ctx) {
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const url = new URL(request.url);
  const guildId = url.searchParams.get("guildId") || "";
  const voiceChannelId = url.searchParams.get("voiceChannelId") || "";

  if (guildId && !validDiscordSnowflake(guildId)) return json({ ok: false, error: "invalid_guildId" }, 400);
  if (voiceChannelId && !validDiscordSnowflake(voiceChannelId)) return json({ ok: false, error: "invalid_voiceChannelId" }, 400);

  // Cascata: sessÃ£o exacta â†’ guild default â†’ sessÃ£o global
  const keys = [
    `session:${guildId}:${voiceChannelId}`,
    `session:${guildId}:default`,
    `session:default`
  ];

  let session = null;

  // 1. KV persistente (produÃ§Ã£o)
  if (env.SESSION_KV) {
    for (const key of keys) {
      const value = await env.SESSION_KV.get(key, "json").catch(() => null);
      if (value) { session = value; break; }
    }
  }

  // 2. MemÃ³ria do isolate (sem KV)
  if (!session) {
    for (const key of keys) {
      if (memorySessions.has(key)) { session = memorySessions.get(key); break; }
    }
  }

  // 3. Fallback do wrangler.toml (CHANNELS_URL) â€” sempre disponÃ­vel sem setup extra
  if (!session && env.CHANNELS_URL) {
    session = {
      guildId: guildId || null,
      voiceChannelId: voiceChannelId || null,
      channelsUrl: env.CHANNELS_URL,
      activeChannelUrl: env.ACTIVE_CHANNEL_URL || null,
      activeChannelName: env.ACTIVE_CHANNEL_NAME || "SessÃ£o por configuraÃ§Ã£o do Worker",
      updatedAt: new Date().toISOString(),
      source: "env_fallback"
    };
  }

  if (!session) {
    await writeLog(env, ctx, "session_fetch_miss", { guildId, voiceChannelId });
    return json({ ok: false, error: "session_not_found", message: "SessÃ£o nÃ£o encontrada" }, 404);
  }

  await writeLog(env, ctx, "session_fetch_ok", { guildId, voiceChannelId, hasChannelsUrl: Boolean(session.channelsUrl), source: session.source || "stored" });
  return json({ ok: true, session });
}

async function handleUpdateActive(request, env, ctx) {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ ok: false, error: "invalid_json" }, 400);

  const guildId = String(body.guildId || "");
  const voiceChannelId = String(body.voiceChannelId || "");
  const activeChannelUrl = String(body.activeChannelUrl || "");
  const activeChannelName = String(body.activeChannelName || "");
  const mutationId = String(body.mutationId || "");
  const clientId = String(body.clientId || "");

  if (!activeChannelUrl) return json({ ok: false, error: "missing_activeChannelUrl" }, 400);
  if (guildId && !validDiscordSnowflake(guildId)) return json({ ok: false, error: "invalid_guildId" }, 400);
  if (voiceChannelId && !validDiscordSnowflake(voiceChannelId)) return json({ ok: false, error: "invalid_voiceChannelId" }, 400);

  const key = `session:${guildId || "default"}:${voiceChannelId || "default"}`;

  // Ler sessÃ£o existente para merge (preserva channelsUrl etc.)
  let session = null;
  if (env.SESSION_KV) {
    session = await env.SESSION_KV.get(key, "json").catch(() => null);
  }
  if (!session && memorySessions.has(key)) session = memorySessions.get(key);

  // Fallback: criar sessÃ£o mÃ­nima se nÃ£o existir ainda
  if (!session) {
    session = {
      guildId: guildId || null,
      voiceChannelId: voiceChannelId || null,
      channelsUrl: env.CHANNELS_URL || null,
      source: "auto_created"
    };
  }

  // Server-authoritative timestamp: last-arrival-wins, no client clock dependency.
  const now = new Date().toISOString();
  session.activeChannelUrl = activeChannelUrl;
  session.activeChannelName = activeChannelName;
  session.activeUpdatedAt = now;
  session.updatedAt = now;
  if (mutationId) session.activeMutationId = mutationId;
  if (clientId) session.activeUpdatedBy = clientId;

  if (env.SESSION_KV) {
    ctx.waitUntil(env.SESSION_KV.put(key, JSON.stringify(session)));
  } else {
    memorySessions.set(key, session);
  }

  await writeLog(env, ctx, "active_channel_updated", {
    key, activeChannelName, activeUpdatedAt: now, mutationId, clientId
  });

  return json({ ok: true, session });
}

async function handleAdminSession(request, env, ctx) {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const auth = request.headers.get("authorization") || "";
  if (env.ADMIN_TOKEN && auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ ok: false, error: "unauthorized" }, 401);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ ok: false, error: "invalid_json" }, 400);

  const guildId = String(body.guildId || "default");
  const voiceChannelId = String(body.voiceChannelId || "default");
  if (guildId !== "default" && !validDiscordSnowflake(guildId)) return json({ ok: false, error: "invalid_guildId" }, 400);
  if (voiceChannelId !== "default" && !validDiscordSnowflake(voiceChannelId)) return json({ ok: false, error: "invalid_voiceChannelId" }, 400);

  const session = {
    guildId: guildId === "default" ? null : guildId,
    voiceChannelId: voiceChannelId === "default" ? null : voiceChannelId,
    channelsUrl: body.channelsUrl || null,
    channels: Array.isArray(body.channels) ? body.channels.slice(0, 500) : undefined,
    activeChannelUrl: body.activeChannelUrl || null,
    activeChannelName: body.activeChannelName || null,
    updatedAt: new Date().toISOString(),
    source: "admin_session"
  };

  if (session.channelsUrl) {
    const parsed = safeUrl(session.channelsUrl);
    if (!parsed.ok) return json({ ok: false, error: "invalid_channelsUrl", reason: parsed.error }, 400);
  }

  const key = `session:${guildId}:${voiceChannelId}`;
  if (env.SESSION_KV) await env.SESSION_KV.put(key, JSON.stringify(session));
  else memorySessions.set(key, session);

  await writeLog(env, ctx, "admin_session_update", { key, hasChannelsUrl: Boolean(session.channelsUrl) });
  return json({ ok: true, key, session });
}

async function handleChannels(request, env, ctx) {
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const url = new URL(request.url);
  const source = url.searchParams.get("url") || "";
  const parsed = safeUrl(source);
  if (!parsed.ok) return json({ ok: false, error: "invalid_url", reason: parsed.error }, 400);
  if (!isAllowedUpstream(parsed.url, env)) return json({ ok: false, error: "upstream_not_allowed" }, 403);

  // FIX #3: aceita tambÃ©m playlists com extensÃ£o na querystring (ex: output=m3u8, type=m3u)
  const path = parsed.url.pathname.toLowerCase();
  const qs = parsed.url.search.toLowerCase();
  const looksLikePlaylist =
    path.endsWith(".m3u") ||
    path.endsWith(".m3u8") ||
    qs.includes("output=m3u") ||
    qs.includes("type=m3u") ||
    qs.includes("format=m3u");

  if (!looksLikePlaylist) {
    return json({
      ok: false,
      error: "invalid_playlist_extension",
      message: "A lista precisa terminar em .m3u ou .m3u8 (ou ter output=m3u/type=m3u na querystring)"
    }, 400);
  }

  // Prefer service binding for same-account Worker URLs to avoid host_not_allowed.
  const upstream = await fetchChannelsUpstream(request, env, parsed.url)
    .catch((err) => ({ ok: false, status: 502, statusText: String(err?.message || err), text: async () => "" }));

  await writeLog(env, ctx, "channels_upstream_status", { url: redactUrl(parsed.url), status: upstream.status });

  if (!upstream.ok) {
    return json({ ok: false, error: "upstream_error", upstreamStatus: upstream.status, message: upstream.statusText }, 502);
  }

  const text = await upstream.text();
  if (!text.includes("#EXTM3U")) return json({ ok: false, error: "invalid_playlist", message: "Resposta nÃ£o parece ser M3U/M3U8" }, 400);

  const channels = parseM3U(text, parsed.url).slice(0, 1000);
  return json({ ok: true, count: channels.length, channels });
}

async function fetchChannelsUpstream(request, env, upstreamUrl) {
  const sameWorkersHost = upstreamUrl.hostname.endsWith(".workers.dev");
  const hasServiceBinding = env.M3U_WORKER && typeof env.M3U_WORKER.fetch === "function";

  if (sameWorkersHost && hasServiceBinding) {
    const internalPath = `${upstreamUrl.pathname}${upstreamUrl.search}`;
    return env.M3U_WORKER.fetch(new Request(`https://m3u-internal${internalPath}`, {
      method: "GET",
      headers: upstreamRequestHeaders(request, upstreamUrl.toString())
    }));
  }

  return fetch(upstreamUrl.toString(), {
    headers: upstreamRequestHeaders(request, upstreamUrl.toString()),
    cf: { cacheTtl: 30, cacheEverything: false }
  });
}

async function handleProxy(request, env, ctx) {
  await writeLog(env, ctx, "proxy_entry", {
    method: request.method,
    url: String(request.url || "").slice(0, 220)
  });
  if (request.method !== "GET" && request.method !== "HEAD") return json({ ok: false, error: "method_not_allowed" }, 405);
  const currentUrl = new URL(request.url);
  const target = currentUrl.searchParams.get("url") || "";
  const parsed = safeUrl(target);
  if (!parsed.ok) return json({ ok: false, error: "invalid_url", reason: parsed.error }, 400);

  // Special route for internal M3U URLs returned by m3u gateway lists.
  if (parsed.url.hostname === "m3u-internal") {
    if (!env.M3U_WORKER) return json({ ok: false, error: "m3u_binding_unavailable" }, 503);
    const internalPath = `${parsed.url.pathname}${parsed.url.search}`;
    const upstream = await env.M3U_WORKER.fetch(new Request(`https://m3u-internal${internalPath}`, {
      method: request.method,
      headers: upstreamRequestHeaders(request, target),
      redirect: "manual"
    })).catch((err) => ({ ok: false, status: 502, statusText: String(err?.message || err), headers: new Headers(), body: null, text: async () => "" }));

    await writeLog(env, ctx, "proxy_m3u_internal", {
      path: internalPath,
      status: upstream.status
    });

    if ([301, 302, 307, 308].includes(upstream.status)) {
      const location = upstream.headers.get("location") || "";
      if (!location) return json({ ok: false, error: "redirect_no_location" }, 502);
      const finalUrl = new URL(location, parsed.url.toString());
      if (finalUrl.hostname === "m3u-internal") {
        return json({ ok: false, error: "redirect_loop", location }, 502);
      }
      return fetchAndProxy(request, env, ctx, currentUrl, finalUrl);
    }

    if (!upstream.ok) {
      return json({ ok: false, error: "m3u_internal_error", upstreamStatus: upstream.status }, 502);
    }

    return proxyResponse(upstream, parsed.url, currentUrl);
  }
  if (!isAllowedUpstream(parsed.url, env)) return json({ ok: false, error: "upstream_not_allowed" }, 403);

  // FIX #4: passa referer + origin ao upstream
  const upstreamHeaders = upstreamRequestHeaders(request, parsed.url.toString());

  const upstream = await fetchUpstream(request, env, parsed.url, {
    method: request.method,
    headers: upstreamHeaders,
    redirect: "manual",
    cf: { cacheTtl: isLikelyManifest(parsed.url) ? 2 : 60, cacheEverything: false }
  }).catch((err) => ({ ok: false, status: 502, statusText: String(err?.message || err), headers: new Headers(), body: null, text: async () => "" }));

  await writeLog(env, ctx, "proxy_upstream_status", {
    url: redactUrl(parsed.url),
    status: upstream.status,
    range: request.headers.get("range") || null,
    sentReferer: upstreamHeaders.get("referer") || null,
    sentOrigin: upstreamHeaders.get("origin") || null,
    sentCookie: upstreamHeaders.get("cookie") ? "present" : null,
    isManifest: isLikelyManifest(parsed.url, upstream.headers.get("content-type") || "")
  });

  // Follow upstream redirects for standard proxy path to avoid returning
  // opaque 30x responses to HLS.js in Discord WebView runtime.
  if ([301, 302, 307, 308].includes(upstream.status)) {
    const location = upstream.headers.get("location") || "";
    await writeLog(env, ctx, "proxy_upstream_redirect", {
      url: redactUrl(parsed.url),
      status: upstream.status,
      location: location ? location.slice(0, 200) : ""
    });
    if (!location) {
      return json({ ok: false, error: "redirect_no_location", upstreamStatus: upstream.status }, 502);
    }
    let finalUrl;
    try {
      finalUrl = new URL(location, parsed.url.toString());
    } catch {
      return json({ ok: false, error: "redirect_invalid_location" }, 502);
    }
    return fetchAndProxy(request, env, ctx, currentUrl, finalUrl);
  }

  if (!upstream.ok) {
    return json({
      ok: false,
      error: "upstream_error",
      upstreamStatus: upstream.status,
      message: upstream.statusText,
      url: redactUrl(parsed.url)
    }, 502);
  }

  const upstreamContentType = upstream.headers.get("content-type") || guessContentType(parsed.url.pathname);

  if (isLikelyManifest(parsed.url, upstreamContentType)) {
    const originalManifest = await upstream.text();
    const rewritten = rewriteHlsManifest(originalManifest, parsed.url, currentUrl.origin);
    return new Response(rewritten, {
      status: upstream.status,
      headers: corsHeaders({
        "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
        "cache-control": "no-store",
        "x-proxy-upstream-status": String(upstream.status)
      })
    });
  }

  const headers = corsHeaders({
    "content-type": upstreamContentType,
    "cache-control": upstream.headers.get("cache-control") || "public, max-age=60",
    "x-proxy-upstream-status": String(upstream.status)
  });

  for (const name of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

async function fetchAndProxy(request, env, ctx, currentUrl, targetUrl) {
  const upstream = await fetch(targetUrl.toString(), {
    method: request.method,
    headers: upstreamRequestHeaders(request, targetUrl.toString()),
    redirect: "follow"
  }).catch((err) => ({ ok: false, status: 502, statusText: String(err?.message || err), headers: new Headers(), body: null, text: async () => "" }));

  await writeLog(env, ctx, "proxy_external_follow", {
    host: targetUrl.hostname,
    status: upstream.status
  });

  if (!upstream.ok) {
    return json({ ok: false, error: "upstream_error", upstreamStatus: upstream.status }, 502);
  }

  return proxyResponse(upstream, targetUrl, currentUrl);
}

function proxyResponse(upstream, upstreamUrl, currentUrl) {
  const upstreamContentType = upstream.headers.get("content-type") || guessContentType(upstreamUrl.pathname);
  if (isLikelyManifest(upstreamUrl, upstreamContentType)) {
    return upstream.text().then((text) => {
      const rewritten = rewriteHlsManifest(text, upstreamUrl, currentUrl.origin);
      return new Response(rewritten, {
        status: upstream.status,
        headers: corsHeaders({
          "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
          "cache-control": "no-store",
          "x-proxy-upstream-status": String(upstream.status)
        })
      });
    });
  }

  const headers = corsHeaders({
    "content-type": upstreamContentType,
    "cache-control": upstream.headers.get("cache-control") || "public, max-age=60",
    "x-proxy-upstream-status": String(upstream.status)
  });
  for (const h of ["content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function fetchUpstream(request, env, parsedUrl, fetchOptions) {
  const isWorkersHost = parsedUrl.hostname.endsWith(".workers.dev");
  if (isWorkersHost) {
    const binding = resolveBinding(parsedUrl.hostname, env);
    if (binding) {
      const internalUrl = `https://internal${parsedUrl.pathname}${parsedUrl.search}`;
      const resp = await binding.fetch(new Request(internalUrl, {
        method: fetchOptions.method || "GET",
        headers: fetchOptions.headers,
        redirect: "manual"
      }));
      if ([301, 302, 307, 308].includes(resp.status)) {
        const location = resp.headers.get("location");
        if (!location) return resp;
        const finalUrl = new URL(location, parsedUrl.toString());
        if (!isAllowedUpstream(finalUrl, env)) {
          return new Response("redirect target not allowed", { status: 403 });
        }
        return fetch(finalUrl.toString(), {
          method: fetchOptions.method || "GET",
          headers: fetchOptions.headers,
          redirect: "follow"
        });
      }
      return resp;
    }
  }
  return fetch(parsedUrl.toString(), {
    ...fetchOptions,
    redirect: "follow"
  });
}

function resolveBinding(hostname, env) {
  if (hostname.includes("benfica-sempre-m3u") && env.M3U_WORKER) return env.M3U_WORKER;
  if (hostname.includes("benfica-sempre-remote") && env.REMOTE_WORKER) return env.REMOTE_WORKER;
  return null;
}

async function handlePostLog(request, env, ctx) {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ ok: false, error: "invalid_json" }, 400);
  const event = String(body.event || "unknown").slice(0, 80);
  await writeLog(env, ctx, event, sanitizeLogDetails(body));
  return json({ ok: true });
}

async function handleGetLogs(request, env) {
  if (request.method !== "GET") return json({ ok: false, error: "method_not_allowed" }, 405);
  const auth = request.headers.get("authorization") || "";
  if (env.ADMIN_TOKEN && auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ ok: false, error: "unauthorized" }, 401);

  if (env.LOGS_KV) {
    const list = await env.LOGS_KV.get("activity_logs", "json");
    return json({ ok: true, logs: list || [] });
  }
  return json({ ok: true, logs: memoryLogs.slice(-LOG_LIMIT) });
}

function parseM3U(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const channels = [];
  let pending = null;
  let variantCount = 1;

  for (const line of lines) {
    if (line.startsWith("#EXTINF")) {
      pending = parseExtInf(line);
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF")) {
      pending = { name: `HLS variante ${variantCount++}`, attrs: parseAttrs(line) };
      const resolution = pending.attrs.RESOLUTION;
      const bandwidth = pending.attrs.BANDWIDTH;
      if (resolution || bandwidth) pending.name += ` ${resolution || ""}${bandwidth ? ` ${Math.round(Number(bandwidth) / 1000)}kbps` : ""}`.trim();
      continue;
    }

    if (line.startsWith("#")) continue;

    if (pending) {
      const channelUrl = new URL(line, baseUrl).toString();
      channels.push({
        id: crypto.randomUUID ? crypto.randomUUID() : `${channels.length + 1}`,
        name: pending.name || `Canal ${channels.length + 1}`,
        url: channelUrl,
        logo: pending.attrs?.["tvg-logo"] || pending.attrs?.logo || null,
        group: pending.attrs?.["group-title"] || null
      });
      pending = null;
    }
  }

  if (!channels.length && isLikelyManifest(baseUrl)) {
    channels.push({ id: "manifest", name: "Stream HLS", url: baseUrl.toString(), logo: null, group: null });
  }

  return channels;
}

function parseExtInf(line) {
  const comma = line.indexOf(",");
  const attrsPart = comma >= 0 ? line.slice(0, comma) : line;
  const name = comma >= 0 ? line.slice(comma + 1).trim() : "Canal";
  return { name, attrs: parseAttrs(attrsPart) };
}

function parseAttrs(text) {
  const attrs = {};
  const re = /([A-Za-z0-9_-]+)=("([^"]*)"|([^\s,]*))/g;
  let match;
  while ((match = re.exec(text))) {
    attrs[match[1]] = (match[3] !== undefined ? match[3] : match[4]) || "";
  }
  return attrs;
}

function rewriteHlsManifest(manifest, baseUrl, origin) {
  return manifest.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    // Reescreve URI em tags de chave e mapa de inicializaÃ§Ã£o
    if (
      trimmed.startsWith("#EXT-X-KEY") ||
      trimmed.startsWith("#EXT-X-MAP") ||
      trimmed.startsWith("#EXT-X-MEDIA") ||
      trimmed.startsWith("#EXT-X-I-FRAME-STREAM-INF") ||
      trimmed.startsWith("#EXT-X-SESSION-DATA") ||
      trimmed.startsWith("#EXT-X-SESSION-KEY")
    ) {
      return line.replace(/URI="([^"]+)"/g, (_full, uri) => {
        try {
          return `URI="${proxyUrl(new URL(uri, baseUrl), origin)}"`;
        } catch {
          return _full;
        }
      });
    }

    if (trimmed.startsWith("#")) return line;

    // Reescreve segmentos e sub-manifests
    try {
      return proxyUrl(new URL(trimmed, baseUrl), origin);
    } catch {
      return line;
    }
  }).join("\n");
}

function proxyUrl(url, origin) {
  return `/proxy?url=${encodeURIComponent(url.toString())}`;
}

// FIX #4: aceita targetUrl para passar referer/origin ao upstream
function upstreamRequestHeaders(request, targetUrl) {
  const headers = new Headers();
  for (const name of ["range", "if-range", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  // Stable browser-like UA for upstream compatibility (align with addon behavior).
  headers.set(
    "user-agent",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
  );
  headers.set("accept", "*/*");
  headers.set("accept-language", "pt-PT,pt;q=0.9,en;q=0.8");

  // Passa referer e origin do domÃ­nio do stream para evitar bloqueios por hotlink
  if (targetUrl) {
    try {
      const upstreamOrigin = new URL(targetUrl).origin;
      headers.set("referer", upstreamOrigin + "/");
      headers.set("origin", upstreamOrigin);
    } catch {
      // URL invÃ¡lida â€” ignora
    }
  }

  // Some sources require access cookie on manifest and segment requests.
  headers.set("cookie", "access=true");

  return headers;
}

function isAllowedUpstream(url, env) {
  if (!["http:", "https:"].includes(url.protocol)) return false;
  if (isPrivateHost(url.hostname)) return false;

  const allow = String(env.ALLOWED_UPSTREAM_HOSTS || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (!allow.length) return true;
  const host = url.hostname.toLowerCase();
  return allow.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return { ok: false, error: "only_http_https_allowed" };
    return { ok: true, url };
  } catch {
    return { ok: false, error: "invalid_url" };
  }
}

function isPrivateHost(host) {
  const h = host.toLowerCase();
  if (["localhost", "0.0.0.0", "127.0.0.1", "::1"].includes(h)) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

function validDiscordSnowflake(value) {
  return /^\d{5,25}$/.test(String(value));
}

function isLikelyManifest(url, contentType = "") {
  const path = typeof url === "string" ? new URL(url).pathname : url.pathname;
  const lower = path.toLowerCase();
  return lower.endsWith(".m3u8") || lower.endsWith(".m3u") || /mpegurl|m3u8|m3u/i.test(contentType);
}

function guessContentType(pathname) {
  return TEXT_TYPES[extension(pathname)] || "application/octet-stream";
}

function extension(pathname) {
  const dot = pathname.lastIndexOf(".");
  if (dot === -1) return "";
  return pathname.slice(dot).toLowerCase();
}

async function writeLog(env, ctx, event, details = {}) {
  const entry = {
    at: new Date().toISOString(),
    event: String(event).slice(0, 80),
    details: sanitizeLogDetails(details)
  };

  if (env.LOGS_KV) {
    ctx?.waitUntil((async () => {
      const current = (await env.LOGS_KV.get("activity_logs", "json")) || [];
      current.push(entry);
      await env.LOGS_KV.put("activity_logs", JSON.stringify(current.slice(-LOG_LIMIT)));
    })());
    return;
  }

  memoryLogs.push(entry);
  while (memoryLogs.length > LOG_LIMIT) memoryLogs.shift();
}

function sanitizeLogDetails(input) {
  const seen = new WeakSet();
  return JSON.parse(JSON.stringify(input || {}, (_key, value) => {
    if (typeof value === "string") {
      if (value.startsWith("http://") || value.startsWith("https://")) {
        try { return redactUrl(new URL(value)); } catch { return value.slice(0, 240); }
      }
      if (value.length > 240) return `${value.slice(0, 120)}â€¦${value.slice(-30)}`;
      return value;
    }
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[circular]";
      seen.add(value);
    }
    return value;
  }));
}

function redactUrl(url) {
  const safe = new URL(url.toString());
  for (const [key, value] of safe.searchParams.entries()) {
    if (/token|key|auth|sig|signature|password|pass|secret/i.test(key)) {
      safe.searchParams.set(key, redactValue(value));
    } else if (value.length > 80) {
      safe.searchParams.set(key, `${value.slice(0, 24)}â€¦`);
    }
  }
  return safe.toString();
}

function redactValue(value) {
  if (!value) return "";
  if (value.length <= 8) return "***";
  return `${value.slice(0, 4)}â€¦${value.slice(-4)}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]));
}

