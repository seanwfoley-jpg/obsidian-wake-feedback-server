// Obsidian Wake feedback screenshot upload — Cloudflare Worker + KV.
//
// Why this exists: FormSubmit file attachments hang / return 500 even for a
// 0.2 MB shrunk screenshot. So the website uploads the screenshot here first,
// gets back a URL, and sends that URL as a plain text field through FormSubmit.
//
//   GET  /health      -> { ok: true, service: "obsidian-wake-feedback" }
//   POST /upload      -> raw image body (Content-Type: image/*), or
//                        multipart/form-data with a "file" field.
//                        201 { id, url, contentType, size, expiresAt }
//   GET  /image/<id>  -> the stored image bytes
//
// Images live in KV under img:<id> with a 30-day TTL and expiry metadata.

export const MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const ALLOWED_ORIGINS = new Set([
  "https://obsidian-wake-studios.pages.dev",
  "http://localhost:8788",
  "http://127.0.0.1:8788",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
]);

const TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  // Only the studio site (and local dev) may upload from a browser.
  // Requests with no Origin (curl, health checks) are not CORS-bound.
  if (ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

// Sniff magic bytes so a renamed non-image cannot be stored/served as one.
export function sniffImageType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(String.fromCharCode(...bytes.slice(0, 6)))) {
    return "image/gif";
  }
  return null;
}

function randomId() {
  const buf = new Uint8Array(16); // 128 bits, unguessable
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleUpload(request, env) {
  if (!env.FEEDBACK_IMAGES) {
    return json(request, 500, { ok: false, error: "storage_not_configured" });
  }
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BYTES) {
    return json(request, 413, { ok: false, error: "too_large", maxBytes: MAX_BYTES });
  }

  let bytes;
  let declaredType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (declaredType === "multipart/form-data") {
    let form;
    try {
      form = await request.formData();
    } catch {
      return json(request, 400, { ok: false, error: "bad_multipart" });
    }
    const file = form.get("file") || form.get("attachment") || form.get("screenshot");
    if (!file || typeof file.arrayBuffer !== "function") {
      return json(request, 400, { ok: false, error: "no_file" });
    }
    declaredType = (file.type || "").toLowerCase();
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
  }

  if (bytes.length === 0) {
    return json(request, 400, { ok: false, error: "empty" });
  }
  if (bytes.length > MAX_BYTES) {
    return json(request, 413, { ok: false, error: "too_large", maxBytes: MAX_BYTES });
  }
  const sniffed = sniffImageType(bytes);
  if (!sniffed || !TYPES[sniffed]) {
    return json(request, 415, { ok: false, error: "not_an_image", allowed: Object.keys(TYPES) });
  }
  // Trust the bytes, not the header: serve back exactly what was sniffed.
  const contentType = sniffed;

  const id = randomId();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TTL_SECONDS * 1000);
  await env.FEEDBACK_IMAGES.put(`img:${id}`, bytes, {
    expirationTtl: TTL_SECONDS,
    metadata: {
      contentType,
      size: bytes.length,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  });

  const url = new URL(`/image/${id}.${TYPES[contentType]}`, request.url).toString();
  return json(request, 201, {
    ok: true,
    id,
    url,
    contentType,
    size: bytes.length,
    expiresAt: expiresAt.toISOString(),
  });
}

async function handleGetImage(request, env, rawId) {
  if (!env.FEEDBACK_IMAGES) {
    return json(request, 500, { ok: false, error: "storage_not_configured" });
  }
  const id = rawId.replace(/\.(jpg|jpeg|png|webp|gif)$/i, "");
  if (!/^[a-f0-9]{32}$/.test(id)) {
    return json(request, 404, { ok: false, error: "not_found" });
  }
  const { value, metadata } = await env.FEEDBACK_IMAGES.getWithMetadata(`img:${id}`, {
    type: "arrayBuffer",
  });
  if (!value) {
    return json(request, 404, { ok: false, error: "not_found_or_expired" });
  }
  const contentType = (metadata && metadata.contentType) || "application/octet-stream";
  return new Response(value, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(value.byteLength),
      "Content-Disposition": `inline; filename="feedback-${id}.${TYPES[contentType] || "bin"}"`,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      ...(metadata && metadata.expiresAt ? { "X-Expires-At": metadata.expiresAt } : {}),
      ...corsHeaders(request),
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return json(request, 200, { ok: true, service: "obsidian-wake-feedback" });
    }
    if (url.pathname === "/upload" && request.method === "POST") {
      return handleUpload(request, env);
    }
    const m = url.pathname.match(/^\/image\/([^/]+)$/);
    if (m && request.method === "GET") {
      return handleGetImage(request, env, decodeURIComponent(m[1]));
    }
    return json(request, 404, { ok: false, error: "not_found" });
  },
};
