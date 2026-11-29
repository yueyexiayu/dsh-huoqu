import { spawn } from "node:child_process";
import { resolveHeadlessBrowser } from "./headless-browser.js";
import { observeOwnedChrome, settleKnownChromeEscapes } from './owned-process.js';
import { captureExecution, validateCaptureAttachment, captureBrowserRecord, validateBrowserExecution, HUOQU_VERSION } from "./execution.js";
import { lookup } from "node:dns/promises";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { htmlToMhtml, materializeMhtml, mhtmlBuffers, omitMissingReferences, parseMhtml } from "./archive.js";
import { blockedPageMessage, captureOutputEntries, isHttpUrl, normalizeCaptureOptions, offlinePreviewIssues, unexpectedOutputEntries } from "./parse.js";
import { redactSensitiveUrl } from "./url-safety.js";

const MAX_MHTML_BYTES = 512 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 128 * 1024 * 1024;
const MAX_EXTRA_RESOURCE_BYTES = 200 * 1024 * 1024;
const MAX_MEDIA_RESOURCE_BYTES = 640 * 1024 * 1024;
const MAX_EXTRA_TOTAL_BYTES = 1000 * 1024 * 1024;
const MAX_EXTRA_RESOURCE_COUNT = 1200;
const OUTPUT_LOCKS = new Set();
const OWNED_CHROME = new WeakMap();
const STAGE_MARKER = ".huoqu-stage.json";
const TRANSACTION_MARKER = ".huoqu-transaction.json";
const PROFILE_MARKER = ".huoqu-profile.json";
const STALE_MARKER_MS = 10 * 60 * 1000;

// A capture-local policy wrapper: every output mutation is checked immediately
// before touching disk, including both rename endpoints and recovery cleanup.
function guardedOutputFs(access) {
  const guarded = (operation, paths) => async (...args) => {
    await access?.assertWrite(...paths(args));
    return operation(...args);
  };
  return {
    mkdir: guarded(mkdir, ([target]) => [target]),
    mkdtemp: guarded(mkdtemp, ([prefix]) => [prefix]),
    writeFile: guarded(writeFile, ([target]) => [target]),
    rename: guarded(rename, ([from, to]) => [from, to]),
    rm: guarded(rm, ([target]) => [target]),
  };
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function markerIsStale(marker, fallbackMtimeMs = 0) {
  if (!marker) return false;
  const startedAt = Date.parse(marker.startedAt || "");
  const timestamp = Number.isFinite(startedAt) ? startedAt : fallbackMtimeMs;
  if (timestamp > 0 && timestamp < Date.now() - STALE_MARKER_MS) return true;
  return !processIsAlive(marker.pid);
}

async function pathExists(target) {
  try { await lstat(target); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function isSafeOutputEntry(name) {
  return typeof name === "string" && name !== "." && name !== ".."
    && /^[^/\\]+$/.test(name) && path.basename(name) === name;
}

async function readOwnershipMarker(markerPath) {
  try {
    const info = await lstat(markerPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) return null;
    const marker = JSON.parse(await readFile(markerPath, "utf8"));
    return marker?.producer === "huoqu" && marker?.formatVersion === 1 ? marker : null;
  } catch { return null; }
}

async function cleanupStaleChromeProfiles(access) {
  const { rm } = guardedOutputFs(access);
  let names;
  try { names = await readdir(os.tmpdir()); } catch { return; }
  for (const name of names) {
    if (!/^dsh-huoqu-chrome-/.test(name)) continue;
    const target = path.join(os.tmpdir(), name);
    try {
      const info = await lstat(target);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      const marker = await readOwnershipMarker(path.join(target, PROFILE_MARKER));
      if (!marker || !markerIsStale(marker, info.mtimeMs)) continue;
      await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch { /* Leave unknown or currently protected profiles for manual inspection. */ }
  }
}

function checkAbort(signal) {
  if (signal?.aborted) throw new Error("capture cancelled");
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("capture cancelled"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("capture cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isPrivateAddress(address) {
  let value = String(address || "").toLowerCase().split("%")[0];
  // WHATWG URL canonicalizes dotted IPv4-mapped literals to hexadecimal IPv6.
  if (net.isIP(value) === 6) {
    value = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
    const compatible = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
    if (mapped || compatible) {
      const high = Number.parseInt((mapped || compatible)[1], 16);
      const low = Number.parseInt((mapped || compatible)[2], 16);
      value = [high >> 8, high & 255, low >> 8, low & 255].join(".");
    }
  }
  const version = net.isIP(value);
  if (version === 4) {
    const [a, b, c] = value.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 0 && c === 2) || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }
  if (version === 6) {
    return value === "::" || value === "::1"
      || /^f[cd]/.test(value) || /^fe[89ab]/.test(value) || /^fe[c-f]/.test(value) || value.startsWith("ff")
      || /^(?:64:ff9b|2001:db8|2001:2|2002):/i.test(value)
      || /^2001:0:/i.test(value);
  }
  return true;
}

function normalizeHost(value) {
  return String(value || "").replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/g, "");
}

function isPrivateHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host || host === "localhost" || host.endsWith(".localhost")
    || host.endsWith(".local") || host.endsWith(".internal")
    || host === "metadata" || host === "metadata.google.internal") {
    return true;
  }
  if (net.isIP(host)) return isPrivateAddress(host);
  return false;
}

/**
 * The embedded Desktop BrowserHost authorizes a loopback capture by its exact origin, so allowPrivate alone
 * is not enough. Public and private-range targets keep the plain allowPrivate contract and carry no origin.
 */
function loopbackCaptureOrigin(target) {
  let url;
  try { url = new URL(String(target)); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return isLoopbackAddress(url.hostname) ? url.origin : undefined;
}

function isLoopbackAddress(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const version = net.isIP(host);
  if (version === 4) return host === "0.0.0.0" || host.split(".")[0] === "127";
  if (version !== 6) return false;
  if (host === "::1" || host === "::") return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) return Number.parseInt(mapped[1], 16) >> 8 === 127;
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  return dotted !== null && dotted[1].split(".")[0] === "127";
}

async function resolveHostname(hostname) {
  return lookup(hostname, { all: true, verbatim: true });
}

async function assertResolvedPublic(hostname, { allowPrivate = false } = {}) {
  let addresses;
  try {
    addresses = await resolveHostname(hostname);
  } catch {
    if (allowPrivate) return;
    throw new Error(`blocked a hostname whose public address could not be verified: ${hostname}`);
  }
  if (!addresses?.length) throw new Error(`blocked a hostname with no resolved address: ${hostname}`);
  if (!allowPrivate && addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error("blocked a hostname resolving to a private/local address");
  }
  return addresses;
}

async function assertNavigationAllowed(requestUrl, finalUrl, { allowPrivate = false } = {}) {
  let final;
  try { final = new URL(String(finalUrl)); }
  catch { throw new Error(`导航最终落在非网页地址：${finalUrl}`); }
  if (final.protocol !== "http:" && final.protocol !== "https:") {
    throw new Error(`导航最终落在非网页地址：${finalUrl}`);
  }
  const finalHost = normalizeHost(final.hostname);
  if (!finalHost) throw new Error("blocked a private/local navigation host");
  if (isPrivateHost(finalHost) && !allowPrivate) throw new Error("blocked a private/local navigation host");
  if (net.isIP(finalHost)) return;
  await assertResolvedPublic(finalHost, { allowPrivate });
}

async function assertAllowedResource(url, _requestUrl, { allowPrivate = false } = {}) {
  const resourceHost = normalizeHost(url.hostname);
  if (!resourceHost) throw new Error("blocked a private/local resource host");
  if (isPrivateHost(resourceHost) && !allowPrivate) {
    throw new Error(net.isIP(resourceHost) ? "blocked a private/local resource address" : "blocked a private/local resource host");
  }
  if (net.isIP(resourceHost)) {
    return { address: resourceHost, family: net.isIP(resourceHost) };
  }
  const addresses = await resolveHostname(resourceHost);
  if (!addresses?.length) throw new Error(`resource hostname did not resolve: ${resourceHost}`);
  if (!allowPrivate && addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error("blocked a hostname resolving to a private/local address");
  }
  const first = addresses[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function pinnedLookup(address, family) {
  const pinnedFamily = family === 6 ? 6 : 4;
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    if (typeof callback !== "function") return;
    if (options?.all) callback(null, [{ address, family: pinnedFamily }]);
    else callback(null, address, pinnedFamily);
  };
}

function webResponseFromIncoming(incoming, agent) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value == null) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, String(item));
  }
  const stream = new ReadableStream({
    start(controller) {
      incoming.on("data", (chunk) => {
        const bytes = chunk instanceof Uint8Array
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : new Uint8Array(chunk);
        try {
          controller.enqueue(bytes);
          if (controller.desiredSize != null && controller.desiredSize <= 0) incoming.pause();
        } catch {
          incoming.destroy();
        }
      });
      incoming.on("end", () => {
        try { controller.close(); } catch { /* already closed */ }
        agent.destroy();
      });
      incoming.on("error", (error) => {
        try { controller.error(error); } catch { /* already closed */ }
        agent.destroy();
      });
    },
    pull() { incoming.resume(); },
    cancel() {
      incoming.destroy();
      agent.destroy();
    },
  });
  return new Response(stream, { status: incoming.statusCode || 0, headers });
}

function pinnedResourceRequest(url, { signal, headers, address, family }) {
  const secure = url.protocol === "https:";
  const client = secure ? https : http;
  const lookupFn = pinnedLookup(address, family);
  const agent = new client.Agent({ keepAlive: false, lookup: lookupFn });
  const hostname = normalizeHost(url.hostname);
  return new Promise((resolve, reject) => {
    const request = client.request(url, {
      method: "GET",
      headers: { ...headers, host: url.host, "accept-encoding": "identity" },
      agent,
      lookup: lookupFn,
      servername: secure && !net.isIP(hostname) ? hostname : undefined,
      signal,
    }, (incoming) => resolve(webResponseFromIncoming(incoming, agent)));
    request.on("error", (error) => {
      agent.destroy();
      reject(error);
    });
    request.end();
  });
}

const RESOURCE_HEADERS = { accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,font/*,text/css,*/*;q=0.8" };

async function readResponseLimited(response, maxBytes, budget) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      const budgetExceeded = budget && chunk.length > budget.remaining;
      // Failed/oversized downloads also consume the shared budget. Never keep
      // fetching after an oversized chunk exhausts it (up to five are in flight).
      if (budget) budget.remaining = Math.max(0, budget.remaining - chunk.length);
      if (total > maxBytes || budgetExceeded) {
        await reader.cancel().catch(() => {});
        throw new Error(total > maxBytes ? `resource exceeds ${maxBytes} byte limit` : "extra resource download byte budget exhausted");
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function resourceByteLimit(mime, url) {
  const type = String(mime || "").split(";")[0].trim().toLowerCase();
  const pathName = String(url || "").toLowerCase().split("?")[0].split("#")[0];
  if (type.startsWith("video/") || type.startsWith("audio/") || /\.(?:mp4|webm|m4v|mov|mp3|ogg|wav|m4a)$/.test(pathName)) {
    return MAX_MEDIA_RESOURCE_BYTES;
  }
  return MAX_EXTRA_RESOURCE_BYTES;
}

function resourcePath(url) {
  return String(url || "").toLowerCase().split("?")[0].split("#")[0];
}

function isImageResource(url) {
  return /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/.test(resourcePath(url));
}

function isStylesheetOrFont(url) {
  return /\.(?:css|eot|otf|ttc|ttf|woff2?)$/.test(resourcePath(url));
}

function isOfflineSimulationError(failure) {
  return /ERR_INTERNET_DISCONNECTED/i.test(`${failure?.error || ""} ${failure?.blockedReason || ""}`);
}

async function savedLocalFile(url) {
  if (!String(url || "").startsWith("file:")) return false;
  try {
    const info = await lstat(fileURLToPath(String(url).split("#")[0]));
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function ignorableSavedFileFailure(failure) {
  // Chrome's offline emulation reports saved images as disconnected. Stylesheets
  // and fonts are never treated as that false positive, even when the file exists.
  if (isStylesheetOrFont(failure?.url) || !isImageResource(failure?.url)) return false;
  if (!isOfflineSimulationError(failure)) return false;
  return savedLocalFile(failure.url);
}

async function withoutSavedFileRejections(failures) {
  const blocking = [];
  const ignored = [];
  for (const failure of failures) {
    if (await ignorableSavedFileFailure(failure)) ignored.push(failure);
    else blocking.push(failure);
  }
  return { blocking, ignored };
}

function recordStyleFailures(failures, issues, label) {
  if (failures.some((failure) => isStylesheetOrFont(failure.url))) {
    issues.push(`${label} 离线预览有样式或字体加载失败`);
  }
}

async function fetchExtraResource(rawUrl, requestUrl, signal, budget, { allowPrivate = false } = {}) {
  const original = new URL(rawUrl);
  if (original.protocol !== "http:" && original.protocol !== "https:") throw new Error("unsupported resource protocol");
  let current = original;
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    checkAbort(signal);
    if (budget && budget.remaining <= 0) throw new Error("extra resource download byte budget exhausted");
    if (!["http:", "https:"].includes(current.protocol)) throw new Error("unsupported resource redirect protocol");
    if (current.username || current.password) throw new Error("resource URL must not contain credentials");
    const decision = await assertAllowedResource(current, requestUrl, { allowPrivate });
    const timeout = AbortSignal.timeout(resourceByteLimit("", current.href) > MAX_EXTRA_RESOURCE_BYTES ? 600_000 : 150_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await pinnedResourceRequest(current, {
      signal: requestSignal, headers: RESOURCE_HEADERS, address: decision.address, family: decision.family,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error(`HTTP ${response.status} redirect has no Location`);
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    const length = Number(response.headers.get("content-length") || 0);
    const declaredLimit = resourceByteLimit(response.headers.get("content-type"), current.href);
    const limit = Math.min(declaredLimit, budget?.remaining ?? declaredLimit);
    if (length > limit) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`resource exceeds ${limit} byte limit`);
    }
    const bytes = await readResponseLimited(response, limit, budget);
    if (!bytes.length) throw new Error("resource response was empty");
    const mime = String(response.headers.get("content-type") || "application/octet-stream").trim();
    return { url: original.href, finalUrl: current.href, mime, bytes };
  }
  throw new Error("resource exceeded redirect limit");
}

async function completeExternalResources(mhtml, initial, sourceUrl, signal, { allowPrivate = false } = {}) {
  let materialized = initial;
  const resources = [];
  const failures = [];
  const attempted = new Set();
  const budget = { remaining: MAX_EXTRA_TOTAL_BYTES };
  let totalBytes = 0;
  let requestCount = 0;

  for (let round = 0; round < 40 && attempted.size < MAX_EXTRA_RESOURCE_COUNT && budget.remaining > 0; round += 1) {
    const pending = [];
    for (const reference of materialized.externalReferences) {
      if (attempted.size >= MAX_EXTRA_RESOURCE_COUNT) break;
      let key;
      try {
        const parsed = new URL(reference);
        parsed.hash = "";
        key = parsed.href;
        if (key === sourceUrl) continue;
      } catch {
        continue;
      }
      if (attempted.has(key)) continue;
      attempted.add(key);
      pending.push(reference);
    }
    if (!pending.length) break;

    let addedThisRound = 0;
    for (let offset = 0; offset < pending.length;) {
      checkAbort(signal);
      const remainingBytes = budget.remaining;
      const remainingCount = MAX_EXTRA_RESOURCE_COUNT - requestCount;
      if (remainingBytes <= 0 || remainingCount <= 0) break;
      // Shrink concurrency near the shared budget limit; every chunk, including
      // failed/oversized reads, is charged by readResponseLimited.
      const batchSize = Math.min(5, remainingCount, Math.max(1, Math.floor(remainingBytes / MAX_EXTRA_RESOURCE_BYTES)));
      const batch = pending.slice(offset, offset + batchSize);
      offset += batch.length;
      requestCount += batch.length;
      const settled = await Promise.allSettled(batch.map(async (url) => {
        try { return { url, value: await fetchExtraResource(url, sourceUrl, signal, budget, { allowPrivate }) }; }
        catch (error) {
          checkAbort(signal);
          return { url, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      // Cancellation cannot release a job/staging lease while sibling body reads still settle.
      checkAbort(signal);
      const results = settled.map(item => { if (item.status === 'rejected') throw item.reason; return item.value; });
      for (const result of results) {
        if (!result.value) {
          failures.push({ url: result.url, error: result.error || "fetch failed" });
          continue;
        }
        resources.push(result.value);
        totalBytes += result.value.bytes.length;
        addedThisRound += 1;
      }
    }
    if (!addedThisRound) break;
    materialized = materializeMhtml(mhtml, resources);
  }
  const missing = failures.filter((failure) => /^HTTP (?:404|410)$/.test(failure.error)).map((failure) => failure.url);
  if (missing.length) materialized = omitMissingReferences(materialized, missing);
  if (materialized.externalReferences.length) {
    if (requestCount >= MAX_EXTRA_RESOURCE_COUNT) {
      failures.push({ url: "", error: `extra resources reached ${MAX_EXTRA_RESOURCE_COUNT} request limit` });
    }
    if (budget.remaining <= 0) {
      failures.push({ url: "", error: `extra resources reached ${MAX_EXTRA_TOTAL_BYTES} byte total limit` });
    }
    failures.push({
      url: "",
      error: `${materialized.externalReferences.length} external resource references remain unresolved`,
    });
  }
  return { materialized, resources, failures, totalBytes };
}

export async function chromePath(options = {}) {
  return resolveHeadlessBrowser(options).executablePath;
}

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

class ChromeDevTools {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.waiters = new Set();
    this.closed = false;
    socket.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "Chrome DevTools command failed"));
        else pending.resolve(message.result || {});
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
    socket.addEventListener('close', () => this.failAll(new Error('Chrome DevTools connection closed')));
    socket.addEventListener('error', () => this.failAll(new Error('Chrome DevTools WebSocket error')));
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  waitForEvent(method, { timeoutMs = 30_000, signal, sessionId } = {}) {
    if (this.closed) return Promise.reject(new Error('Chrome DevTools connection closed'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.listeners.delete(listener);
        this.waiters.delete(onClose);
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => finish(new Error("capture cancelled"));
      const onClose = error => finish(error);
      this.waiters.add(onClose);
      const listener = (message) => {
        if (message.method !== method) return;
        if (sessionId && message.sessionId !== sessionId) return;
        finish(null, message.params || {});
      };
      const timer = setTimeout(() => finish(new Error(`${method} timed out`)), timeoutMs);
      this.listeners.add(listener);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  send(method, params = {}, sessionId, { signal, timeoutMs = 30_000 } = {}) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Chrome DevTools connection is closed"));
    if (signal?.aborted) return Promise.reject(new Error("capture cancelled"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`${method} timed out`)), timeoutMs);
      const onAbort = () => finish(new Error("capture cancelled"));
      const finish = (error, value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      this.pending.set(id, {
        resolve: (value) => finish(null, value),
        reject: (error) => finish(error),
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        finish(error);
      }
    });
  }

  failAll(error) {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const finish of this.waiters) finish(error);
    this.waiters.clear();
    this.listeners.clear();
  }

  close() {
    this.failAll(new Error('Chrome DevTools connection closed'));
    this.socket.close(); // Transport failures remain visible to teardown.
  }
}

async function openChrome({ signal, access, operation, execution }) {
  const { mkdtemp, writeFile } = guardedOutputFs(access);
  if (typeof WebSocket !== "function") throw new Error("当前 DSH Host Node 不支持 WebSocket，无法连接本地 Chrome DevTools");
  // Resolve actual bytes/version in the operation cwd, including explicit overrides.
  const engine = resolveHeadlessBrowser({ cwd: operation.cwd });
  const binary = engine.executablePath;
  await cleanupStaleChromeProfiles(access);
  const profile = await mkdtemp(path.join(os.tmpdir(), "dsh-huoqu-chrome-"));
  let child;
  let cdp;
  let startupError;
  const owned = { profile, access, child: null, cdp: null, socket: null, pid: null, parentPid: process.pid, groupId: null };
  const chrome = {};
  OWNED_CHROME.set(chrome, owned);
  for (const key of ['profile', 'access', 'child', 'cdp']) Object.defineProperty(chrome, key, { get: () => owned[key], enumerable: true });
  try {
    owned.profileIdentity = await lstat(profile);
    await writeFile(path.join(profile, PROFILE_MARKER), `${JSON.stringify({
      producer: "huoqu", formatVersion: 1, pid: process.pid, startedAt: new Date().toISOString(),
    }, null, 2)}\n`, "utf8");
    checkAbort(signal);
    const port = await reservePort();
    checkAbort(signal);
    const args = [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-gpu",
      "--hide-scrollbars",
      "--disable-blink-features=AutomationControlled",
      "--lang=zh-CN",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ];
    if (process.platform === "linux") args.push("--disable-dev-shm-usage");
    validateBrowserExecution(execution, { kind: "launch", engine, options: { executablePath: binary, headless: true, args } });
    child = owned.child = spawn(binary, args, { cwd: operation.cwd, stdio: "ignore", detached: process.platform !== "win32" });
    owned.pid = child.pid;
    owned.groupId = process.platform !== 'win32' ? child.pid : null;
    // Attach synchronously: failed spawn emits error on a later tick without a PID.
    // Keep the listener through shutdown so a late process error cannot crash Host.
    child.on("error", (error) => { startupError ??= error; });
    await observeOwnedChrome(owned);
    let endpoint;
    for (let i = 0; i < 100; i += 1) {
      checkAbort(signal);
      if (startupError) throw startupError;
      if (child.exitCode != null || child.signalCode != null) {
        throw new Error(`Chrome exited before starting DevTools (code ${child.exitCode}, signal ${child.signalCode})`);
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(900) });
        if (response.ok) {
          endpoint = await response.json();
          break;
        }
      } catch {
        // Chrome may need a few seconds to initialize its isolated profile.
      }
      await delay(200, signal);
    }
    if (startupError) throw startupError;
    if (!endpoint?.webSocketDebuggerUrl) throw new Error("等待本地 Chrome DevTools 超时");
    checkAbort(signal);
    const socket = owned.socket = new WebSocket(endpoint.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => finish();
      const onError = () => finish(new Error('连接本地 Chrome DevTools 失败'));
      const onAbort = () => finish(signal.reason || new Error('capture cancelled'));
      const finish = error => {
        clearTimeout(timer);
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('连接本地 Chrome DevTools 超时')), 10_000);
      socket.addEventListener('open', onOpen, { once: true });
      socket.addEventListener('error', onError, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    checkAbort(signal);
    cdp = owned.cdp = new ChromeDevTools(socket);
    const runtimeVersion = await cdp.send("Browser.getVersion", {}, undefined, { signal });
    if (runtimeVersion.product !== `HeadlessChrome/${engine.browserVersion}`) {
      throw Object.assign(new Error(`Running browser identity differs from verified shell: ${runtimeVersion.product}`), { code: "BROWSER_ENGINE_MISMATCH" });
    }
    const userAgent = String(runtimeVersion.userAgent || endpoint["User-Agent"] || "").replace("HeadlessChrome", "Chrome");
    if (!userAgent) throw new Error("Verified shell did not report its actual User-Agent");
    await observeOwnedChrome(owned);
    checkAbort(signal);
    Object.assign(chrome, { mode: 'headless', backend: 'cdp-websocket', execution, engine, runtimeVersion, userAgent });
    return chrome;
  } catch (error) {
    try { await stopChrome(chrome); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${error.message}; Chrome 启动清理失败：${cleanupError.message}`, { cause: error });
    }
    throw error;
  }
}

async function openBrowser(signal, access, options, operation) {
  if (options.browserIdentity === "anonymous") {
    const execution = captureExecution(options, operation, { identity: "anonymous" });
    return openChrome({ signal, access, operation, execution });
  }
  const execution = captureExecution(options, operation, { identity: "current" });
  let mod;
  const browserUrl = new URL("../../chrome/lib/browser.js", import.meta.url);
  try { mod = await import(browserUrl.href); }
  catch (error) {
    // Only absence of this optional module is unavailability, not its dependencies.
    if (error.code !== "ERR_MODULE_NOT_FOUND" || error.url !== browserUrl.href) throw error;
    throwIfCurrentRequired(error);
    return downgrade(error);
  }
  if (typeof mod.openCaptureSession !== "function") throw new Error("Chrome 插件没有提供正式浏览器采集入口；不会匿名降级");
  let browser;
  try {
    browser = await mod.openCaptureSession(signal, { execution, operationCwd: operation.cwd });
    validateCaptureAttachment(browser, execution);
    return browser;
  } catch (error) {
    if (browser) {
      try { await browser.close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], "Chrome capture attachment failed and its cleanup also failed", { cause: error }); }
    }
    checkAbort(signal);
    if (error.code !== "CHROME_EXTENSION_UNAVAILABLE") throw error;
    throwIfCurrentRequired(error);
    return downgrade(error);
  }
  function throwIfCurrentRequired(error) {
    checkAbort(signal);
    if (options.browserIdentity !== "prefer-current") throw error;
  }
  async function downgrade(error) {
    const anonymous = captureExecution(options, operation, { identity: "anonymous" });
    const headless = await openChrome({ signal, access, operation, execution: anonymous });
    headless.fallbackReason = `${error.code || "CHROME_EXTENSION_MODULE_ABSENT"}: ${error.message}`;
    return headless;
  }
}

async function waitForExit(child, timeoutMs, alive) {
  if (!alive()) return true;
  return new Promise((resolve, reject) => {
    let poll, timer, settled = false;
    const finish = (error, gone) => {
      if (settled) return; settled = true;
      clearTimeout(timer); clearTimeout(poll);
      child.removeListener('exit', check);
      if (error) reject(error); else resolve(gone);
    };
    const check = () => { if (settled) return; clearTimeout(poll); try { if (!alive()) finish(null, true); else poll = setTimeout(check, 100); } catch (error) { finish(error); } };
    timer = setTimeout(() => { try { finish(null, !alive()); } catch (error) { finish(error); } }, timeoutMs);
    child.once('exit', check);
    check();
  });
}

async function stopChrome(chrome = {}) {
  const owned = OWNED_CHROME.get(chrome);
  if (!owned) {
    if (chrome.mode !== 'extension' || typeof chrome.close !== 'function') throw new Error('Chrome cleanup requires an original owned handle or borrowed connection');
    await chrome.close(); // Never apply owned process signals to borrowed Chrome.
    return;
  }
  if (owned.closed) return;
  if (owned.closing) return owned.closing;
  owned.closing = (async () => {
    const { child, cdp, socket, profile, groupId, access } = owned;
    const { rm } = guardedOutputFs(access);
    const failures = [];
    try { if (cdp) await cdp.close(); else socket?.close(); } catch (error) { failures.push(error); }
    const alive = () => {
      if (groupId) {
        try { process.kill(-groupId, 0); return true; }
        catch (error) { if (error.code === 'ESRCH') return false; throw error; }
      }
      return Boolean(child?.pid && child.exitCode == null && child.signalCode == null);
    };
    const signal = async name => {
      await observeOwnedChrome(owned);
      try { if (groupId) process.kill(-groupId, name); else if (child?.pid) child.kill(name); }
      catch (error) { if (error.code !== 'ESRCH') failures.push(error); }
    };
    let gone = false;
    try {
      gone = !alive();
      if (!gone) { await signal('SIGTERM'); gone = await waitForExit(child, 3000, alive); }
      if (!gone) { await signal('SIGKILL'); gone = await waitForExit(child, 2000, alive); }
      if (!gone) failures.push(Object.assign(new Error(`Chrome 进程组退出超时（PID ${child.pid}）；保留 profile：${profile}`), { code: 'BROWSER_CLEANUP_TIMEOUT', pid: owned.pid, profile }));
      await settleKnownChromeEscapes(owned);
    } catch (error) { gone = false; failures.push(error); }
    if (gone && profile) {
      try {
        let current;
        try { current = await lstat(profile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        const original = owned.profileIdentity;
        if (current) {
          if (!original || !current.isDirectory() || current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino) throw new Error('Owned Chrome profile binding changed');
          await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
        }
      } catch (error) { failures.push(new Error(`Chrome profile 清理失败，保留于 ${profile}：${error.message}`, { cause: error })); }
    }
    if (failures.length) throw Object.assign(new AggregateError(failures, failures.map(error => error.message).join('; '), { cause: failures[0] }), { code: 'BROWSER_CLEANUP_FAILED', profile });
    owned.closed = true;
  })();
  try { return await owned.closing; } finally { owned.closing = null; }
}

async function evaluate(cdp, sessionId, expression, { signal, timeoutMs = 30_000 } = {}) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: false,
  }, sessionId, { signal, timeoutMs });
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    throw new Error(details.exception?.description || details.text || "page evaluation failed");
  }
  return result.result?.value;
}

async function pageSummary(cdp, sessionId, signal) {
  const value = await evaluate(cdp, sessionId, `(() => ({
    url: location.href,
    title: document.title || "",
    textSample: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 500),
    readyState: document.readyState,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    document: {
      width: Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0),
      height: Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0),
      htmlBytes: document.documentElement?.outerHTML?.length || 0,
      textLength: document.body?.innerText?.length || 0,
    },
    images: Array.from(document.images || []).map((image) => ({
      src: image.currentSrc || image.src || "",
      loaded: Boolean(image.complete && image.naturalWidth > 0),
      width: image.naturalWidth || 0,
      height: image.naturalHeight || 0,
    })),
    stylesheets: Array.from(document.querySelectorAll('link[rel~="stylesheet"]')).map((link) => link.href),
    scripts: Array.from(document.scripts || []).length,
  }))()` , { signal });
  if (!value || typeof value !== "object") throw new Error("Chrome 未返回页面状态");
  return value;
}

async function keepPageActive(cdp, sessionId, signal) {
  await cdp.send("Page.setWebLifecycleState", { state: "active" }, sessionId, { signal, timeoutMs: 5_000 }).catch(() => {});
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, { signal, timeoutMs: 5_000 }).catch(() => {});
}

async function settlePage(cdp, sessionId, signal, waitSeconds) {
  const metrics = await evaluate(cdp, sessionId, `(() => {
    const scrollRoot = document.scrollingElement || document.documentElement;
    return {
      maxHeight: Math.min(Math.max(scrollRoot?.scrollHeight || 0, document.body?.scrollHeight || 0), 30000),
      step: Math.max(300, Math.floor((innerHeight || 800) * 0.8)),
    };
  })()`, { signal, timeoutMs: 15_000 });
  let visited = 0;
  for (let y = 0; y < metrics.maxHeight && visited < 40; y += metrics.step, visited += 1) {
    checkAbort(signal);
    await evaluate(cdp, sessionId, `window.scrollTo(0, ${Math.floor(y)})`, { signal, timeoutMs: 10_000 });
    await delay(120, signal);
  }
  await evaluate(cdp, sessionId, "window.scrollTo(0, 0)", { signal, timeoutMs: 10_000 });
  await delay(Math.max(0, waitSeconds) * 1000, signal);
  const rendered = await waitForRenderedContent(cdp, sessionId, signal);
  return { scrollHeight: rendered.scrollHeight || metrics.maxHeight, scrollSteps: visited, rendered };
}

async function waitForRenderedContent(cdp, sessionId, signal) {
  let last = "";
  let stable = 0;
  let scrollHeight = 0;
  for (let round = 0; round < 10; round += 1) {
    checkAbort(signal);
    const sample = await evaluate(cdp, sessionId, `(() => {
      window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 0);
      return (document.body?.innerText || "").length + ":" + (document.documentElement.scrollHeight || 0);
    })()`, { signal, timeoutMs: 10_000 });
    scrollHeight = Number(String(sample).split(":")[1]) || scrollHeight;
    if (sample === last) stable += 1;
    else stable = 0;
    last = String(sample);
    if (stable >= 2) break;
    await delay(500, signal);
  }
  await evaluate(cdp, sessionId, "window.scrollTo(0, 0)", { signal, timeoutMs: 10_000 }).catch(() => {});
  return { scrollHeight, stable };
}

async function readDocumentHtml(cdp, sessionId, signal) {
  // outerHTML excludes the declaration; preserve the source's document mode,
  // including legacy declarations and pages intentionally lacking a DOCTYPE.
  const serialized = "((document.doctype ? new XMLSerializer().serializeToString(document.doctype) + '\\n' : '') + document.documentElement.outerHTML)";
  const length = Number(await evaluate(cdp, sessionId, `${serialized}.length`, { signal, timeoutMs: 15_000 })) || 0;
  if (length <= 350_000) {
    return String(await evaluate(cdp, sessionId, serialized, { signal, timeoutMs: 20_000 }) || "");
  }
  const chunks = [];
  const size = 180_000;
  for (let offset = 0; offset < length; offset += size) {
    checkAbort(signal);
    const part = await evaluate(cdp, sessionId, `${serialized}.slice(${offset}, ${offset + size})`, { signal, timeoutMs: 15_000 });
    chunks.push(String(part || ""));
  }
  return chunks.join("");
}

function pageBox(page, fallback = { width: 1440, height: 1000 }) {
  const width = Math.max(1, Math.min(Math.ceil(page?.document?.width || page?.viewport?.width || fallback.width), 3840));
  const rawHeight = Math.max(1, Math.ceil(page?.document?.height || page?.viewport?.height || fallback.height));
  const height = Math.min(rawHeight, 16000);
  return { width, height, truncated: rawHeight > height };
}

async function paintOffscreen(cdp, sessionId, signal) {
  // Full-page capture misses layers that were never composited. Scroll the
  // saved page once so images and transformed cards paint before the screenshot.
  let metrics;
  try {
    metrics = await evaluate(cdp, sessionId, `(() => {
      for (const image of document.images || []) image.loading = "eager";
      const scrollRoot = document.scrollingElement || document.documentElement;
      return {
        maxHeight: Math.min(Math.max(scrollRoot?.scrollHeight || 0, document.body?.scrollHeight || 0), 16000),
        step: Math.max(400, Math.floor((innerHeight || 800) * 0.85)),
      };
    })()`, { signal, timeoutMs: 10_000 });
  } catch {
    return;
  }
  if (!metrics || typeof metrics.maxHeight !== "number" || typeof metrics.step !== "number") return;
  let visited = 0;
  for (let y = 0; y < metrics.maxHeight && visited < 24; y += metrics.step, visited += 1) {
    checkAbort(signal);
    await evaluate(cdp, sessionId, `window.scrollTo(0, ${Math.floor(y)})`, { signal, timeoutMs: 10_000 }).catch(() => {});
    await delay(60, signal);
  }
  await evaluate(cdp, sessionId, "window.scrollTo(0, 0)", { signal, timeoutMs: 10_000 }).catch(() => {});
}

async function screenshot(cdp, sessionId, signal, box) {
  const clip = {
    x: 0,
    y: 0,
    width: box.width,
    height: box.height,
    scale: 1,
  };
  let result;
  try {
    result = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip,
    }, sessionId, { signal, timeoutMs: 60_000 });
  } catch {
    checkAbort(signal);
    result = await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    }, sessionId, { signal, timeoutMs: 30_000 });
  }
  const bytes = Buffer.from(String(result.data || ""), "base64");
  if (!bytes.length) throw new Error("Chrome returned an empty screenshot");
  if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error(`Chrome 截图超过 ${MAX_SCREENSHOT_BYTES / 1024 / 1024} MiB 上限`);
  return bytes;
}

async function navigate(cdp, sessionId, url, signal, timeoutMs = 60_000) {
  const waiting = new AbortController();
  const loaded = cdp.waitForEvent("Page.loadEventFired", {
    timeoutMs, signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal, sessionId,
  });
  loaded.catch(() => {}); // Navigation may reject before its load-event promise is awaited.
  try {
    const result = await cdp.send("Page.navigate", { url }, sessionId, { signal, timeoutMs });
    if (result.errorText) throw new Error(`页面导航失败：${result.errorText}`);
    await loaded;
  } finally {
    waiting.abort();
  }
}

async function assertCaptureOwnership(outputDir, existing) {
  const unexpected = unexpectedOutputEntries(existing);
  if (unexpected.length) throw new Error(`输出目录里有其他文件，已拒绝覆盖：${outputDir}（${unexpected.join(", ")}）`);
  const entries = captureOutputEntries(existing);
  if (!entries.length) return entries;
  for (const name of entries) {
    const info = await lstat(path.join(outputDir, name));
    if (info.isSymbolicLink() || (name === "assets" ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`输出文件归属检查失败，拒绝覆盖：${name}`);
    }
  }
  try {
    for (const name of ["manifest.json", "report.json"]) {
      if ((await lstat(path.join(outputDir, name))).size > 1024 * 1024) throw new Error("metadata too large");
    }
    const manifest = JSON.parse(await readFile(path.join(outputDir, "manifest.json"), "utf8"));
    const report = JSON.parse(await readFile(path.join(outputDir, "report.json"), "utf8"));
    if (!isHttpUrl(manifest.sourceUrl) || manifest.sourceUrl !== report.source?.url
      || !Array.isArray(manifest.resources) || !report.capturedAt
      || report.localCopy?.htmlPath !== "index.html" || report.archive?.path !== "index.mhtml"
      || !["passed", "partial"].includes(report.offlineValidation?.result)
      || !entries.includes("index.html") || !entries.includes("index.mhtml")
      || (manifest.producer != null && (manifest.producer !== "huoqu" || manifest.formatVersion !== 1))) {
      throw new Error("metadata does not describe a huoqu capture");
    }
    const ownedAssets = new Set();
    for (const resource of manifest.resources) {
      if (typeof resource.path !== "string" || !/^assets\/[^/\\]+$/.test(resource.path)
        || resource.path.endsWith("/.") || resource.path.endsWith("/..")) throw new Error("invalid resource ownership path");
      ownedAssets.add(resource.path.slice("assets/".length));
    }
    if (entries.includes("assets")) {
      for (const name of await readdir(path.join(outputDir, "assets"))) {
        const info = await lstat(path.join(outputDir, "assets", name));
        if (!info.isFile() || info.isSymbolicLink() || !ownedAssets.has(name)) {
          throw new Error(`assets/${name} is not an owned regular resource file`);
        }
      }
    }
  } catch (error) {
    throw new Error(`输出目录无法确认归属 huoqu，已拒绝覆盖：${outputDir}（${error.message}）`);
  }
  return entries;
}

async function recoverInterruptedOutput(outputDir, access) {
  const { rename, rm } = guardedOutputFs(access);
  let names;
  try { names = await readdir(outputDir); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const name of names) {
    const isStage = /^\.huoqu-staging-\d+-/.test(name);
    const isTrash = /^\.huoqu-replaced-\d+-/.test(name);
    if (!isStage && !isTrash) continue;
    const target = path.join(outputDir, name);
    let info;
    try { info = await lstat(target); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    if (isStage) {
      const marker = await readOwnershipMarker(path.join(target, STAGE_MARKER));
      const fallbackPid = Number(name.match(/^\.huoqu-staging-(\d+)-/)?.[1]);
      const stale = marker ? markerIsStale(marker, info.mtimeMs)
        : !processIsAlive(fallbackPid)
          || (fallbackPid === process.pid && info.mtimeMs < Date.now() - STALE_MARKER_MS);
      if (stale) {
        const entries = await readdir(target);
        if (marker || entries.every((entry) => captureOutputEntries([entry]).length === 1)) {
          await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
      }
      continue;
    }
    const marker = await readOwnershipMarker(path.join(target, TRANSACTION_MARKER));
    if (!marker) {
      const ownerPid = Number(name.match(/^\.huoqu-replaced-(\d+)-/)?.[1]);
      const stale = !processIsAlive(ownerPid)
        || (ownerPid === process.pid && info.mtimeMs < Date.now() - STALE_MARKER_MS);
      if (stale && (await readdir(target)).length === 0) {
        await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      continue;
    }
    if (!markerIsStale(marker, info.mtimeMs)) continue;
    const oldNames = new Set(Array.isArray(marker.oldNames) ? marker.oldNames : []);
    const newNames = new Set(Array.isArray(marker.newNames) ? marker.newNames : []);
    for (const nextName of newNames) {
      if (!isSafeOutputEntry(nextName)) continue;
      const backup = path.join(target, nextName);
      const next = path.join(outputDir, nextName);
      if (oldNames.has(nextName)) {
        if (await pathExists(backup) && await pathExists(next)) await rm(next, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      } else if (await pathExists(next)) {
        await rm(next, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      }
    }
    for (const oldName of oldNames) {
      if (!isSafeOutputEntry(oldName)) continue;
      const backup = path.join(target, oldName);
      const restored = path.join(outputDir, oldName);
      if (await pathExists(backup) && !await pathExists(restored)) await rename(backup, restored);
    }
    if (isSafeOutputEntry(marker.stageName) && /^\.huoqu-staging-\d+-/.test(marker.stageName)) {
      const stage = path.join(outputDir, marker.stageName);
      if (await pathExists(stage)) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export async function createOutputStage(outputDir, access) {
  const { mkdir, mkdtemp } = guardedOutputFs(access);
  await mkdir(outputDir, { recursive: true });
  const info = await lstat(outputDir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("output_dir must be a real directory, not a symlink or file");
  await recoverInterruptedOutput(outputDir, access);
  const existing = await readdir(outputDir);
  await assertCaptureOwnership(outputDir, existing);
  const stageDir = await mkdtemp(path.join(outputDir, `.huoqu-staging-${process.pid}-`));
  const { writeFile } = guardedOutputFs(access);
  await writeFile(path.join(stageDir, STAGE_MARKER), `${JSON.stringify({
    producer: "huoqu", formatVersion: 1, pid: process.pid, startedAt: new Date().toISOString(),
  }, null, 2)}\n`, "utf8");
  return stageDir;
}

async function writeMhtmlBundle(stageDir, materialized, metadata, access, signal) {
  const { mkdir, writeFile } = guardedOutputFs(access);
  const assetsDir = path.join(stageDir, "assets");
  await mkdir(assetsDir, { recursive: true });
  const count = { bytes: 0 };
  async function* countedMhtml() {
    for (const chunk of mhtmlBuffers(materialized, metadata.url)) {
      checkAbort(signal);
      count.bytes += chunk.length;
      if (count.bytes > MAX_MHTML_BYTES) throw new Error(`MHTML 归档超过 ${MAX_MHTML_BYTES / 1024 / 1024} MiB 上限`);
      yield chunk;
    }
  }
  await writeFile(path.join(stageDir, "index.mhtml"), countedMhtml());
  await writeFile(path.join(stageDir, "index.html"), materialized.html, "utf8");
  for (const asset of materialized.assets) {
    await writeFile(path.join(assetsDir, asset.name), asset.bytes);
  }

  const readme = [
    `# ${metadata.title || "网页离线副本"}`,
    "",
    `- 来源：${metadata.url}`,
    `- 页面范围：整页（布局宽度 ${metadata.width}，文档高度 ${metadata.pageHeight || metadata.height}）`,
    "- 本地入口：`index.html`（后渲染 HTML + 本地化资源）",
    "- 单文件离线副本：`index.mhtml`（MHTML，包含静态 HTML 与资源）",
    "- 离线验证：以 `report.json` 中的结果为准",
    "- 截图：`source.png`（来源页）、`local.png`（离线 HTML）、`archive-preview.png`（MHTML 归档预览，如支持）",
    "- 资源目录：`assets/`",
    "",
    "## 说明",
    "`index.html` 保存当前访问状态的静态 DOM 与本地化资源；脚本、事件处理器和嵌入活动内容已移除，不保留原站交互。站内导航链接仍指向原站。",
    "`index.mhtml` 将静态 HTML 与本地资源封装为单文件归档，可在 Chrome 中离线打开；不复制登录态、API 或服务端功能。",
    "捕获的是当前 URL 滚动加载后的整页，不按窗口高度裁切。由脚本切换、尚未进入文档流或被站点策略拦截的内容可能缺失。检查 `report.json`。",
    "",
  ].join("\n");
  await writeFile(path.join(stageDir, "README.md"), readme, "utf8");
  return count.bytes;
}

export async function finalizeStage(stageDir, outputDir, access) {
  const { mkdir, rename, rm, writeFile } = guardedOutputFs(access);
  const stageName = path.basename(stageDir);
  const existing = (await readdir(outputDir)).filter((name) => name !== stageName);
  const replaceable = await assertCaptureOwnership(outputDir, existing);
  const newNames = (await readdir(stageDir)).filter((name) => name !== STAGE_MARKER);
  const trash = path.join(outputDir, `.huoqu-replaced-${process.pid}-${Date.now()}`);
  const moved = [];
  const promoted = [];
  try {
    await mkdir(trash);
    await writeFile(path.join(trash, TRANSACTION_MARKER), `${JSON.stringify({
      producer: "huoqu", formatVersion: 1, pid: process.pid, startedAt: new Date().toISOString(),
      stageName, oldNames: replaceable, newNames,
    }, null, 2)}\n`, "utf8");
    for (const name of replaceable) {
      await rename(path.join(outputDir, name), path.join(trash, name));
      moved.push(name);
    }
    for (const name of newNames) {
      await rename(path.join(stageDir, name), path.join(outputDir, name));
      promoted.push(name);
    }
  } catch (error) {
    const recoveryErrors = [];
    for (const name of promoted.reverse()) {
      try { await rm(path.join(outputDir, name), { recursive: true, force: true }); }
      catch (recoveryError) { recoveryErrors.push(recoveryError.message); }
    }
    for (const name of moved.reverse()) {
      try { await rename(path.join(trash, name), path.join(outputDir, name)); }
      catch (recoveryError) { recoveryErrors.push(recoveryError.message); }
    }
    if (recoveryErrors.length) {
      throw new Error(`${error.message}；回滚失败，旧文件保留于 ${trash}：${recoveryErrors.join("；")}`, { cause: error });
    }
    await rm(trash, { recursive: true, force: true });
    throw error;
  }
  // All new files are installed. Cleanup failures must never restore a partially deleted backup.
  await rm(stageDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  await rm(trash, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}

function fileUrl(filePath) {
  return pathToFileURL(filePath).href;
}

async function canonicalOutputDir(outputDir) {
  const resolved = path.resolve(String(outputDir));
  const missing = [];
  let current = resolved;
  while (true) {
    try {
      const real = await realpath(current);
      return missing.reduceRight((dir, name) => path.join(dir, name), real);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function waitForNetworkQuiet(cdp, sessionId, networkState, signal) {
  const started = Date.now();
  const maxWaitMs = 10_000;
  while (Date.now() - started < maxWaitMs) {
    checkAbort(signal);
    if (networkState.pending.size === 0 && Date.now() - networkState.lastActivity >= 1_200) break;
    await delay(200, signal);
  }
  if (networkState.pending.size > 0) {
    networkState.warnings.push(`${networkState.pending.size} 个请求在等待窗口结束时仍未完成`);
  }
  return cdp;
}

async function readEmbeddedArtifact(service, sessionId, captureId, artifact, total, signal) {
  const limit = artifact === "mhtml" ? MAX_MHTML_BYTES : 128 * 1024 * 1024;
  if (!Number.isSafeInteger(total) || total <= 0 || total > limit) throw new Error(`Invalid embedded ${artifact} size`);
  const pieces = [];
  for (let offset = 0; offset < total;) {
    checkAbort(signal);
    const length = Math.min(1024 * 1024, total - offset);
    const result = await service.execute({ sessionId, action: "capture_read", captureId, artifact, offset, length }, { signal });
    if (typeof result?.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.data)) throw new Error("Invalid embedded capture chunk");
    const bytes = Buffer.from(result.data, "base64");
    if (bytes.length !== length) throw new Error("Incomplete embedded capture chunk");
    pieces.push(bytes); offset += length;
  }
  return Buffer.concat(pieces, total);
}

export async function capturePage(input, signal, access, operation) {
  const options = normalizeCaptureOptions(input);
  checkAbort(signal);
  await access?.assertWrite(options.outputDir);
  captureExecution(options, operation);
  const outputLock = await canonicalOutputDir(options.outputDir);
  const { writeFile, rm } = guardedOutputFs(access);
  if (OUTPUT_LOCKS.has(outputLock)) throw new Error(`another capture is already writing to ${outputLock}`);
  OUTPUT_LOCKS.add(outputLock);
  let chrome;
  let embeddedCaptureId = "";
  let embeddedIncomplete = false;
  let embeddedSourceFailures = 0;
  let verifier;
  let verifierTargetId = "";
  let verifierCleanupAttempted = false;
  let stageDir;
  let finalized = false;
  let targetId = "";
  let sessionId = "";
  const warnings = [];
  const networkState = { pending: new Set(), requestUrls: new Map(), lastActivity: Date.now(), failures: [], warnings };
  let stopNetworkEvents = null;
  let chromeCleanupAttempted = false;
  const releaseChrome = async () => {
    const failures = [];
    const unsubscribe = stopNetworkEvents;
    stopNetworkEvents = null;
    try { unsubscribe?.(); } catch (error) { failures.push(error); }
    if (embeddedCaptureId) {
      const id = embeddedCaptureId;
      embeddedCaptureId = "";
      try { await operation.desktopBrowser.execute({ sessionId: operation.scope.sessionId, action: "capture_close", captureId: id }); }
      catch (error) { failures.push(error); }
    }
    if (verifier && verifier !== chrome && !verifierCleanupAttempted) {
      verifierCleanupAttempted = true;
      if (verifierTargetId) {
        try { await verifier.cdp.send("Target.closeTarget", { targetId: verifierTargetId }, undefined, { timeoutMs: 3_000 }); }
        catch { /* Owned process shutdown below remains authoritative. */ }
      }
      try { await stopChrome(verifier); } catch (error) { failures.push(error); }
    }
    if (chrome && chrome.mode !== "embedded" && !chromeCleanupAttempted) {
      chromeCleanupAttempted = true;
      // Session ownership ends at chrome.close()/stopChrome. Target.closeTarget
      // is best-effort; group or process cleanup must still succeed.
      if (targetId) {
        try { await chrome.cdp.send("Target.closeTarget", { targetId }, undefined, { timeoutMs: 3_000 }); }
        catch { /* stopChrome closes the group or terminates the process */ }
      }
      try { await stopChrome(chrome); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `Chrome 采集会话清理失败：${failures.map((error) => error.message).join("; ")}`, { cause: failures[0] });
  };

  try {
    checkAbort(signal);
    stageDir = await createOutputStage(options.outputDir, access);
    const embedded = options.backend === "dsh-embedded";
    let cdp;
    let sourcePage, scrollResult, sourceShot, capturedMhtml = "";
    let networkListener;
    let throwIfNavigationBlocked = () => {};
    if (embedded) {
      if (typeof operation.desktopBrowser?.execute !== "function") throw new Error("DSH 内置浏览器采集服务不可用；不会切换浏览器或身份");
      await assertNavigationAllowed(options.url, options.url, { allowPrivate: options.allowPrivate });
      const localOrigin = loopbackCaptureOrigin(options.url);
      const result = await operation.desktopBrowser.execute({ sessionId: operation.scope.sessionId, action: "capture_start", url: options.url,
        width: options.width, height: options.height, waitSeconds: options.waitSeconds, allowPrivate: options.allowPrivate,
        ...(localOrigin === undefined ? {} : { localOrigin }) }, { signal });
      if (typeof result?.captureId !== "string" || !result.captureId) throw new Error("DSH 内置浏览器未返回采集凭据");
      embeddedCaptureId = result.captureId;
      checkAbort(signal);
      if (!Array.isArray(result.networkEvidence) || !Array.isArray(result.networkFailures) || !Array.isArray(result.warnings)
        || typeof result.engine?.browserVersion !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(result.engine.browserVersion)) throw new Error("DSH 内置浏览器采集证据不完整");
      const checkedEvidenceHosts = new Set();
      for (const item of result.networkEvidence) {
        if (!item || typeof item.url !== "string") throw new Error("DSH 内置浏览器网络证据不完整");
        if (!isHttpUrl(item.url)) continue;
        const evidenceUrl = new URL(item.url);
        const evidenceHost = normalizeHost(evidenceUrl.hostname);
        if (checkedEvidenceHosts.has(evidenceHost)) continue;
        checkedEvidenceHosts.add(evidenceHost);
        await assertAllowedResource(evidenceUrl, options.url, { allowPrivate: options.allowPrivate });
      }
      sourcePage = result.sourcePage;
      if (!sourcePage || !Array.isArray(sourcePage.images) || !Array.isArray(sourcePage.stylesheets) || !sourcePage.document || !sourcePage.viewport) throw new Error("DSH 内置浏览器页面状态不完整");
      await assertNavigationAllowed(options.url, sourcePage.url, { allowPrivate: options.allowPrivate });
      const blocked = blockedPageMessage(sourcePage);
      if (blocked) throw new Error(blocked);
      if (sourcePage.document.textLength < 20) throw new Error("目标页面未加载出可用内容");
      warnings.push(...result.warnings);
      embeddedIncomplete = result.incomplete === true;
      embeddedSourceFailures = result.networkFailures.length;
      networkState.failures.push(...result.networkFailures);
      if (result.networkFailures.length) warnings.push(`内置浏览器有 ${result.networkFailures.length} 项来源请求失败或受限，副本可能不完整`);
      scrollResult = result.scrollResult;
      sourceShot = await readEmbeddedArtifact(operation.desktopBrowser, operation.scope.sessionId, embeddedCaptureId, "screenshot", result.screenshotBytes, signal);
      capturedMhtml = (await readEmbeddedArtifact(operation.desktopBrowser, operation.scope.sessionId, embeddedCaptureId, "mhtml", result.mhtmlBytes, signal)).toString("utf8");
      chrome = { mode: "embedded", backend: "dsh-embedded", execution: captureExecution(options, operation),
        engine: { kind: "electron", browserVersion: result.engine.browserVersion }, runtimeVersion: result.runtimeVersion || null };
    } else {
    chrome = await openBrowser(signal, access, options, operation);
    ({ cdp } = chrome);

    // Creation is an ownership barrier: do not discard a late target id on abort.
    const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
    targetId = target.targetId;
    checkAbort(signal);
    const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true }, undefined, { signal });
    sessionId = attached.sessionId;
    await cdp.send("Page.enable", {}, sessionId, { signal });
    await cdp.send("Runtime.enable", {}, sessionId, { signal });
    await cdp.send("Network.enable", { maxTotalBufferSize: 100_000_000, maxResourceBufferSize: 20_000_000 }, sessionId, { signal });
    if (chrome.userAgent) {
      await cdp.send("Network.setUserAgentOverride", {
        userAgent: chrome.userAgent,
        acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
        platform: "MacIntel",
      }, sessionId, { signal });
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId, { signal });
    await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId, { signal }).catch(() => {});
    await keepPageActive(cdp, sessionId, signal);

    let navigationBlock = null;
    const navigationWaiters = new Set();
    const blockPrivateNavigation = (error) => {
      if (navigationBlock) return;
      navigationBlock = error;
      for (const reject of navigationWaiters) reject(error);
      navigationWaiters.clear();
      cdp.send("Page.stopLoading", {}, sessionId).catch(() => {});
    };
    throwIfNavigationBlocked = () => {
      if (navigationBlock) throw navigationBlock;
    };
    const watchNavigation = (promise) => {
      throwIfNavigationBlocked();
      return new Promise((resolve, reject) => {
        const onBlock = (error) => {
          navigationWaiters.delete(onBlock);
          reject(error);
        };
        navigationWaiters.add(onBlock);
        Promise.resolve(promise).then(
          (value) => {
            navigationWaiters.delete(onBlock);
            resolve(value);
          },
          (error) => {
            navigationWaiters.delete(onBlock);
            reject(error);
          },
        );
      });
    };
    const guardRequest = async (event) => {
      const requestId = event.params?.requestId;
      const requestUrl = String(event.params?.request?.url || "");
      if (!requestId) return;
      try {
        if (isHttpUrl(requestUrl)) {
          await assertAllowedResource(new URL(requestUrl), options.url, { allowPrivate: options.allowPrivate });
        }
        await cdp.send("Fetch.continueRequest", { requestId }, sessionId);
      } catch (error) {
        blockPrivateNavigation(error);
        await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
      }
    };
    const responseChecks = new Map();
    const recheckResponseHost = (requestUrl) => {
      if (options.allowPrivate || !isHttpUrl(requestUrl)) return undefined;
      let url;
      try { url = new URL(requestUrl); } catch { return undefined; }
      const host = normalizeHost(url.hostname);
      const last = responseChecks.get(host) || 0;
      if (!host || Date.now() - last < 1000) return undefined;
      responseChecks.set(host, Date.now());
      return assertAllowedResource(url, options.url, { allowPrivate: false })
        .catch((error) => { blockPrivateNavigation(error); });
    };
    networkListener = (event) => {
      if (event.sessionId !== sessionId) return;
      if (event.method === "Fetch.requestPaused") {
        return guardRequest(event);
      }
      if (event.method === "Network.requestWillBeSent") {
        const requestId = event.params?.requestId;
        if (requestId) {
          networkState.pending.add(requestId);
          networkState.requestUrls.set(requestId, String(event.params?.request?.url || ""));
        }
        networkState.lastActivity = Date.now();
      } else if (event.method === "Network.responseReceived") {
        networkState.lastActivity = Date.now();
        return recheckResponseHost(event.params?.response?.url || "");
      } else if (event.method === "Network.loadingFinished" || event.method === "Network.loadingFailed") {
        const requestId = event.params?.requestId;
        networkState.pending.delete(requestId);
        networkState.lastActivity = Date.now();
        if (event.method === "Network.loadingFailed") {
          networkState.failures.push({
            url: networkState.requestUrls.get(requestId) || "",
            error: event.params?.errorText || "request failed",
            blockedReason: event.params?.blockedReason || "",
          });
        }
        networkState.requestUrls.delete(requestId);
      }
    };
    stopNetworkEvents = cdp.onEvent(networkListener);
    if (!options.allowPrivate) {
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      }, sessionId, { signal });
    }

    await assertNavigationAllowed(options.url, options.url, { allowPrivate: options.allowPrivate });
    const sourceWaiting = new AbortController();
    const pageLoaded = cdp.waitForEvent("Page.loadEventFired", {
      timeoutMs: 60_000, signal: signal ? AbortSignal.any([signal, sourceWaiting.signal]) : sourceWaiting.signal, sessionId,
    });
    pageLoaded.catch(() => {});
    try {
      const navigation = await watchNavigation(cdp.send("Page.navigate", { url: options.url }, sessionId, { signal, timeoutMs: 60_000 }));
      if (navigation.errorText) throw new Error(`页面导航失败：${navigation.errorText}`);
      try {
        await watchNavigation(pageLoaded);
      } catch (error) {
        if (navigationBlock) throw navigationBlock;
        checkAbort(signal);
        warnings.push(`等待 load 事件超时：${error.message}`);
      }
    } finally {
      sourceWaiting.abort();
    }
    throwIfNavigationBlocked();
    await watchNavigation(waitForNetworkQuiet(cdp, sessionId, networkState, signal));
    await keepPageActive(cdp, sessionId, signal);
    scrollResult = await watchNavigation(settlePage(cdp, sessionId, signal, options.waitSeconds));
    await watchNavigation(waitForNetworkQuiet(cdp, sessionId, networkState, signal));
    throwIfNavigationBlocked();
    sourcePage = await watchNavigation(pageSummary(cdp, sessionId, signal));
    if (sourcePage.url) await assertNavigationAllowed(options.url, sourcePage.url, { allowPrivate: options.allowPrivate });
    throwIfNavigationBlocked();
    const blocked = blockedPageMessage(sourcePage);
    if (blocked) {
      const hint = chrome.mode === "extension"
        ? blocked
        : `${blocked}。当前走的是无头 Chrome；请打开已安装 DSH 扩展的正式 Chrome 后重试。`;
      throw new Error(hint);
    }
    if (sourcePage.document.textLength < 20) {
      throw new Error(`目标页面未加载出可用内容（HTML ${sourcePage.document.htmlBytes} 字符，文本 ${sourcePage.document.textLength} 字符）`);
    }

    const sourceBox = pageBox(sourcePage, options);
    if (sourceBox.truncated) warnings.push("页面高于 16000px，截图只保存了前 16000px；HTML 副本仍包含完整文档");
    if (chrome.fallbackReason) warnings.push(`正式 Chrome 扩展不可用，已改用无头 Chrome：${chrome.fallbackReason}`);
    try {
      sourceShot = await screenshot(cdp, sessionId, signal, sourceBox);
    } catch (error) {
      checkAbort(signal);
      warnings.push(`整页截图未通过扩展通道（${error.message}），已改存当前窗口截图`);
      sourceShot = await screenshot(cdp, sessionId, signal, { width: options.width, height: options.height, truncated: false });
    }
    try {
      const archive = await cdp.send("Page.captureSnapshot", { format: "mhtml" }, sessionId, { signal, timeoutMs: 120_000 });
      capturedMhtml = String(archive.data || "");
    } catch (error) {
      checkAbort(signal);
      warnings.push(`浏览器单文件快照失败（${error.message}），已改用页面 HTML 继续本地化资源`);
    }
    if (!capturedMhtml) {
      const html = await readDocumentHtml(cdp, sessionId, signal);
      capturedMhtml = htmlToMhtml(html, sourcePage.url || options.url);
    }
    }
    await writeFile(path.join(stageDir, "source.png"), sourceShot);
    const capturedMhtmlBytes = Buffer.byteLength(capturedMhtml, "utf8");
    if (!capturedMhtml) throw new Error("Chrome 未生成有效的页面归档");
    if (capturedMhtmlBytes > MAX_MHTML_BYTES) throw new Error(`MHTML 归档超过 ${MAX_MHTML_BYTES / 1024 / 1024} MiB 上限，未写入输出目录`);
    // Validate the original HTML before materialization injects charset/CSP metadata.
    if (!parseMhtml(capturedMhtml).main.text?.trim()) {
      throw new Error("MHTML 解析没有提取到有效页面 HTML，拒绝报告成功");
    }
    const initialMaterialization = materializeMhtml(capturedMhtml);
    throwIfNavigationBlocked();
    const completedAssets = await completeExternalResources(capturedMhtml, initialMaterialization, options.url, signal, { allowPrivate: options.allowPrivate });
    const materialized = completedAssets.materialized;
    if (completedAssets.failures.length) {
      warnings.push(`${completedAssets.failures.length} 项 CSS/素材引用未能下载或仍未本地化；详见 report.json`);
    }
    if (materialized.externalReferences.length) {
      warnings.push(`仍有 ${materialized.externalReferences.length} 个资源引用指向远端，离线副本不完整`);
    }
    const offlineComplete = materialized.externalReferences.length === 0;

    const title = String(sourcePage.title || "网页离线副本").trim();
    const metadata = {
      url: redactSensitiveUrl(sourcePage.url || options.url),
      title,
      width: sourcePage.document?.width || options.width,
      height: sourcePage.document?.height || options.height,
      pageHeight: sourcePage.document?.height || options.height,
    };
    const mhtmlBytes = await writeMhtmlBundle(stageDir, materialized, metadata, access, signal);
    if (!mhtmlBytes) throw new Error("组装后的离线 MHTML 归档为空");

    let localPage = null;
    let archivePage = null;
    let localNetworkFailures = [];
    let archiveNetworkFailures = [];
    const localIssues = [];
    const archiveIssues = [];
    let localScreenshotSaved = false;
    let archiveScreenshotSaved = false;
    let networkOffline = false;
    // A capture tab belongs to this operation but shares the user's authenticated
    // browser. Offline/file-origin state only belongs in our verified owned shell.
    if (chrome.mode === "extension" || chrome.mode === "embedded") {
      verifier = await openChrome({ signal, access, operation,
        execution: captureExecution(options, operation, { identity: "anonymous", purpose: "web-regression" }) });
      stopNetworkEvents?.();
      stopNetworkEvents = null;
      networkState.pending.clear();
      networkState.requestUrls.clear();
      cdp = verifier.cdp;
      const verificationTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
      verifierTargetId = verificationTarget.targetId;
      checkAbort(signal);
      const verificationAttached = await cdp.send("Target.attachToTarget", { targetId: verifierTargetId, flatten: true }, undefined, { signal });
      sessionId = verificationAttached.sessionId;
      await cdp.send("Page.enable", {}, sessionId, { signal });
      await cdp.send("Runtime.enable", {}, sessionId, { signal });
      await cdp.send("Network.enable", {}, sessionId, { signal });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: options.width, height: options.height, deviceScaleFactor: 1, mobile: false,
      }, sessionId, { signal });
      if (!networkListener) networkListener = (event) => {
        if (event.sessionId !== sessionId) return;
        const requestId = event.params?.requestId;
        if (event.method === "Network.requestWillBeSent") {
          if (requestId) { networkState.pending.add(requestId); networkState.requestUrls.set(requestId, String(event.params?.request?.url || "")); }
          networkState.lastActivity = Date.now();
        } else if (event.method === "Network.loadingFinished" || event.method === "Network.loadingFailed") {
          networkState.pending.delete(requestId); networkState.lastActivity = Date.now();
          if (event.method === "Network.loadingFailed") networkState.failures.push({ url: networkState.requestUrls.get(requestId) || "", error: event.params?.errorText || "request failed", blockedReason: event.params?.blockedReason || "" });
          networkState.requestUrls.delete(requestId);
        }
      };
      stopNetworkEvents = cdp.onEvent(networkListener);
    } else verifier = chrome;
    const localFailureStart = networkState.failures.length;
    const sourceNetworkFailures = networkState.failures.slice(0, localFailureStart);
    // Never execute captured page code with a local-file origin, including MHTML.
    // Fail closed before either navigation if Chrome cannot disable scripts.
    await cdp.send("Emulation.setScriptExecutionDisabled", { value: true }, sessionId, { signal });
    try {
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true }, sessionId, { signal });
      await cdp.send("Network.setBypassServiceWorker", { bypass: true }, sessionId, { signal });
      await cdp.send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
        connectionType: "none",
      }, sessionId, { signal });
      networkOffline = true;
      await navigate(cdp, sessionId, fileUrl(path.join(stageDir, "index.html")), signal, 30_000);
      await delay(700, signal);
      await paintOffscreen(cdp, sessionId, signal);
      await waitForNetworkQuiet(cdp, sessionId, networkState, signal);
      localPage = await pageSummary(cdp, sessionId, signal);
      localIssues.push(...offlinePreviewIssues(localPage, "index.html"));
      if (networkState.pending.size) localIssues.push(`index.html 有 ${networkState.pending.size} 个资源请求尚未完成`);
      const localShot = await screenshot(cdp, sessionId, signal, pageBox(localPage, options));
      await writeFile(path.join(stageDir, "local.png"), localShot);
      localScreenshotSaved = true;
    } catch (error) {
      checkAbort(signal);
      localIssues.push(`本地 index.html 自动预览失败：${error.message}`);
    }
    localNetworkFailures = networkState.failures.slice(localFailureStart);
    recordStyleFailures(localNetworkFailures, localIssues, "index.html");
    const localSplit = await withoutSavedFileRejections(localNetworkFailures);
    localNetworkFailures = localSplit.blocking;
    if (localNetworkFailures.length) localIssues.push(`index.html 离线预览有 ${localNetworkFailures.length} 项资源加载失败；详见 report.json`);
    if (localSplit.ignored.length) warnings.push("Chrome 离线模拟拒绝了已保存在本地的文件，直接打开副本不受影响");

    const archiveFailureStart = networkState.failures.length;
    try {
      if (!networkOffline) throw new Error("未能启用断网模式，不能验收离线 MHTML");
      await navigate(cdp, sessionId, fileUrl(path.join(stageDir, "index.mhtml")), signal, 30_000);
      await delay(500, signal);
      await paintOffscreen(cdp, sessionId, signal);
      await waitForNetworkQuiet(cdp, sessionId, networkState, signal);
      archivePage = await pageSummary(cdp, sessionId, signal);
      archiveIssues.push(...offlinePreviewIssues(archivePage, "index.mhtml"));
      if (networkState.pending.size) archiveIssues.push(`index.mhtml 有 ${networkState.pending.size} 个资源请求尚未完成`);
      const archiveShot = await screenshot(cdp, sessionId, signal, pageBox(archivePage, options));
      await writeFile(path.join(stageDir, "archive-preview.png"), archiveShot);
      archiveScreenshotSaved = true;
    } catch (error) {
      checkAbort(signal);
      archiveIssues.push(`MHTML 本地预览未通过：${error.message}`);
    }
    archiveNetworkFailures = networkState.failures.slice(archiveFailureStart);
    recordStyleFailures(archiveNetworkFailures, archiveIssues, "index.mhtml");
    const archiveSplit = await withoutSavedFileRejections(archiveNetworkFailures);
    archiveNetworkFailures = archiveSplit.blocking;
    if (archiveNetworkFailures.length) archiveIssues.push(`index.mhtml 离线预览有 ${archiveNetworkFailures.length} 项资源加载失败；详见 report.json`);
    if (archiveSplit.ignored.length) warnings.push("Chrome 离线模拟拒绝了已保存在本地的归档资源，直接打开副本不受影响");
    warnings.push(...localIssues, ...archiveIssues);
    const validationPassed = offlineComplete && (chrome.mode !== "embedded" || (!embeddedIncomplete && embeddedSourceFailures === 0)) && networkOffline && Boolean(localPage && archivePage)
      && localScreenshotSaved && archiveScreenshotSaved && !localIssues.length && !archiveIssues.length;
    checkAbort(signal);
    // Cleanup is part of capture success, before publishing any success report
    // or replacing a previous archive. A failure here leaves it untouched.
    throwIfNavigationBlocked();
    await releaseChrome();
    checkAbort(signal);

    const report = {
      status: validationPassed ? "completed" : "partial",
      source: metadata,
      capturedAt: new Date().toISOString(),
      pluginVersion: HUOQU_VERSION,
      browser: {
        ...captureBrowserRecord(chrome, options.browserIdentity),
        requestedBackend: options.backend,
        viewport: sourcePage.viewport,
      },
      networkPolicy: { allowPrivate: options.allowPrivate },
      verificationBrowser: captureBrowserRecord(verifier, "anonymous"),
      sourcePage: {
        finalUrl: redactSensitiveUrl(sourcePage.url),
        title,
        document: sourcePage.document,
        imageCount: sourcePage.images.length,
        loadedImageCount: sourcePage.images.filter((image) => image.loaded).length,
        stylesheetCount: sourcePage.stylesheets.length,
        scriptCountAtCapture: sourcePage.scripts,
      },
      scroll: scrollResult,
      archive: {
        path: "index.mhtml",
        bytes: mhtmlBytes,
        mimeParts: materialized.assets.length + 1,
        sourceBrowserSnapshotBytes: capturedMhtmlBytes,
      },
      assetCompletion: {
        additionalResourcesDownloaded: completedAssets.resources.length,
        additionalResourceBytes: completedAssets.totalBytes,
        externalResourceReferences: materialized.externalReferences.map(redactSensitiveUrl),
        fetchFailures: completedAssets.failures.map((failure) => ({ ...failure, url: redactSensitiveUrl(failure.url) })),
      },
      localCopy: {
        htmlPath: "index.html",
        htmlBytes: Buffer.byteLength(materialized.html, "utf8"),
        assetCount: materialized.resourceCount,
        assetBytes: materialized.assets.reduce((sum, asset) => sum + asset.bytes.length, 0),
        preview: localPage ? {
          title: localPage.title,
          url: redactSensitiveUrl(localPage.url),
          document: localPage.document,
          imageCount: localPage.images.length,
          loadedImageCount: localPage.images.filter((image) => image.loaded).length,
        } : null,
      },
      offlineValidation: {
        networkEmulation: networkOffline ? "offline" : "failed",
        networkFailures: localNetworkFailures.slice(0, 100).map((failure) => ({ ...failure, url: redactSensitiveUrl(failure.url) })),
        archiveNetworkFailures: archiveNetworkFailures.slice(0, 100).map((failure) => ({ ...failure, url: redactSensitiveUrl(failure.url) })),
        ignoredSaveFailures: [...localSplit.ignored, ...archiveSplit.ignored].slice(0, 100)
          .map((failure) => ({ ...failure, url: redactSensitiveUrl(failure.url) })),
        htmlIssues: localIssues,
        archiveIssues,
        result: validationPassed ? "passed" : "partial",
      },
      archivePreview: archivePage ? {
        title: archivePage.title,
        url: redactSensitiveUrl(archivePage.url),
        document: archivePage.document,
      } : null,
      screenshots: {
        source: "source.png",
        local: localScreenshotSaved ? "local.png" : null,
        archive: archiveScreenshotSaved ? "archive-preview.png" : null,
      },
      networkFailures: sourceNetworkFailures.slice(0, 100).map((failure) => ({ ...failure, url: redactSensitiveUrl(failure.url) })),
      warnings,
      limitations: [
        "这是指定 URL 滚动加载后的整页快照，不按窗口高度裁切；不会复制服务端、API 数据、登录态或所有交互状态。",
        "index.html 和 index.mhtml 是静态 DOM、CSS 与本地化素材快照；脚本和活动嵌入已移除，离线校验禁用 JavaScript，不保留原站交互。",
        "采集仅滚动加载，不点击按钮或调用站点翻页 API；未加载的轮播、隐藏组件和其他交互状态可能缺失。",
        "超过限制、无法访问或被站点策略拦截的内容不会自动补齐；若离线检查未通过，状态标为 partial。",
      ],
    };
    await writeFile(path.join(stageDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(path.join(stageDir, "manifest.json"), `${JSON.stringify({
      producer: "huoqu",
      formatVersion: 1,
      sourceUrl: metadata.url,
      title,
      networkPolicy: { allowPrivate: options.allowPrivate },
      viewport: { width: options.width, height: options.height },
      resources: materialized.assets.map((asset) => ({ path: `assets/${asset.name}`, mime: asset.mime, bytes: asset.bytes.length, source: redactSensitiveUrl(asset.url) })),
      externalResourceReferences: materialized.externalReferences.map(redactSensitiveUrl),
    }, null, 2)}\n`, "utf8");

    checkAbort(signal);
    await finalizeStage(stageDir, options.outputDir, access);
    finalized = true;

    return {
      ok: validationPassed,
      pluginVersion: HUOQU_VERSION,
      status: validationPassed ? "completed" : "partial",
      url: metadata.url,
      title,
      outputDir: options.outputDir,
      indexHtml: path.join(options.outputDir, "index.html"),
      archiveMhtml: path.join(options.outputDir, "index.mhtml"),
      sourceScreenshot: path.join(options.outputDir, "source.png"),
      localScreenshot: localScreenshotSaved ? path.join(options.outputDir, "local.png") : "",
      archivePreview: archiveScreenshotSaved ? path.join(options.outputDir, "archive-preview.png") : "",
      assetCount: materialized.resourceCount,
      assetBytes: materialized.assets.reduce((sum, asset) => sum + asset.bytes.length, 0),
      additionalResourcesDownloaded: completedAssets.resources.length,
      mhtmlBytes,
      sourceViewport: sourcePage.viewport,
      browserExecution: { ...captureBrowserRecord(chrome, options.browserIdentity), requestedBackend: options.backend },
      verificationBrowserExecution: captureBrowserRecord(verifier, "anonymous"),
      sourcePage: sourcePage.document,
      localPage: localPage?.document || {},
      externalResourceReferences: materialized.externalReferences.length,
      resourceFetchFailures: completedAssets.failures.length,
      networkFailures: sourceNetworkFailures.length,
      offlineNetworkFailures: localNetworkFailures.length + archiveNetworkFailures.length,
      warnings,
    };
  } catch (error) {
    const failures = [error];
    try { await releaseChrome(); } catch (cleanupError) { failures.push(cleanupError); }
    if (!finalized && stageDir) {
      try { await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
      catch (cleanupError) { failures.push(new Error(`临时输出清理失败，保留于 ${stageDir}：${cleanupError.message}`, { cause: cleanupError })); }
    }
    if (failures.length > 1) throw new AggregateError(failures, failures.map((failure) => failure.message).join("; "), { cause: error });
    throw error;
  } finally {
    // Never allow an error from browser or filesystem cleanup to retain a lock.
    OUTPUT_LOCKS.delete(outputLock);
  }
}
