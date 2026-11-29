import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { absolutizeRelativeImports } from "./module-fixture.mjs";
import { pluginPackage } from "./package-fixture.mjs";

// Exercise the existing transaction directly without starting a browser.
import { capturePage, createOutputStage, finalizeStage } from "../lib/capture.js";

async function temporaryDirectory(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "huoqu-capture-test-"));
  try { await run(dir); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function previousCapture(dir) {
  await fs.mkdir(path.join(dir, "assets"));
  await fs.writeFile(path.join(dir, "assets", "old.css"), "original asset");
  await fs.writeFile(path.join(dir, "index.html"), "original page");
  await fs.writeFile(path.join(dir, "index.mhtml"), "original archive");
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({ sourceUrl: "https://example.test/", resources: [{ path: "assets/old.css" }] }));
  await fs.writeFile(path.join(dir, "report.json"), JSON.stringify({
    source: { url: "https://example.test/" }, capturedAt: new Date().toISOString(),
    archive: { path: "index.mhtml" }, localCopy: { htmlPath: "index.html" }, offlineValidation: { result: "passed" },
  }));
}

test("capture rejects an ordinary website directory even when its filenames match", async () => {
  await temporaryDirectory(async (dir) => {
    await fs.mkdir(path.join(dir, "assets"));
    await fs.writeFile(path.join(dir, "index.html"), "user website");
    await assert.rejects(createOutputStage(dir), /归属|huoqu/);
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "user website");
  });
});

test("failed promotion restores previous page and nonempty assets", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    const stage = await createOutputStage(dir);
    await fs.mkdir(path.join(stage, "assets"));
    await fs.writeFile(path.join(stage, "assets", "new.css"), "replacement asset");
    await fs.writeFile(path.join(stage, "index.html"), "replacement page");
    const originalRename = fs.rename;
    fs.rename = async (from, to) => {
      if (from === path.join(stage, "index.html")) throw new Error("injected promotion failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(finalizeStage(stage, dir), /injected promotion failure/); }
    finally { fs.rename = originalRename; syncBuiltinESMExports(); }
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "original page");
    assert.deepEqual(await fs.readdir(path.join(dir, "assets")), ["old.css"]);
    assert.equal(await fs.readFile(path.join(dir, "assets", "old.css"), "utf8"), "original asset");
  });
});

test("rollback failure retains old assets in the named recovery directory", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    const stage = await createOutputStage(dir);
    await fs.mkdir(path.join(stage, "assets"));
    await fs.writeFile(path.join(stage, "assets", "new.css"), "new");
    await fs.writeFile(path.join(stage, "index.html"), "new");
    const originalRename = fs.rename;
    fs.rename = async (from, to) => {
      if (from === path.join(stage, "index.html")) throw new Error("injected promotion failure");
      if (from.includes(".huoqu-replaced-") && path.basename(from) === "assets") throw new Error("injected rollback failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(finalizeStage(stage, dir), /回滚失败，旧文件保留于/); }
    finally { fs.rename = originalRename; syncBuiltinESMExports(); }
    const backup = (await fs.readdir(dir)).find((name) => name.startsWith(".huoqu-replaced-"));
    assert.ok(backup);
    assert.equal(await fs.readFile(path.join(dir, backup, "assets", "old.css"), "utf8"), "original asset");
  });
});

test("capture rejects symlinks and unlisted files inside previous assets", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    await fs.symlink(path.join(dir, "index.html"), path.join(dir, "assets", "old.css.tmp"));
    await assert.rejects(createOutputStage(dir), /归属/);
    await fs.rm(path.join(dir, "assets", "old.css.tmp"));
    await fs.writeFile(path.join(dir, "assets", "notes.txt"), "unrelated user data");
    await assert.rejects(createOutputStage(dir), /归属/);
  });
});

test("capture allows empty directories and leaves Finder metadata unchanged", async () => {
  await temporaryDirectory(async (dir) => {
    await fs.writeFile(path.join(dir, ".DS_Store"), "Finder metadata");
    const stage = await createOutputStage(dir);
    await fs.writeFile(path.join(stage, "index.html"), "captured page");
    await finalizeStage(stage, dir);
    assert.equal(await fs.readFile(path.join(dir, ".DS_Store"), "utf8"), "Finder metadata");
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "captured page");
  });
});

test("cancelled capture rejects without creating or modifying the requested output", async () => {
  await temporaryDirectory(async (dir) => {
    const output = path.join(dir, "not-created");
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(capturePage({ url: "https://example.test/", output_dir: output }, controller.signal), /cancelled/);
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

test("output guard denies directory creation before any mutation", async () => {
  await temporaryDirectory(async (dir) => {
    const output = path.join(dir, "denied");
    const access = { assertWrite: async (...paths) => {
      assert.deepEqual(paths, [output]);
      throw new Error("POLICY_DENIED");
    } };
    await assert.rejects(createOutputStage(output, access), /POLICY_DENIED/);
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

test("transaction guards both rename endpoints and policy rejection restores old files", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    const stage = await createOutputStage(dir);
    await fs.writeFile(path.join(stage, "index.html"), "new page");
    const checks = [];
    const access = { assertWrite: async (...paths) => {
      checks.push(paths);
      if (paths[0] === path.join(stage, "index.html")) throw new Error("PROMOTION_POLICY_DENIED");
    } };
    await assert.rejects(finalizeStage(stage, dir, access), /PROMOTION_POLICY_DENIED/);
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "original page");
    assert.ok(checks.some(([from, to]) => from === path.join(dir, "index.html") && to?.includes(".huoqu-replaced-")));
    assert.ok(checks.some(([from, to]) => from.includes(".huoqu-replaced-") && to === path.join(dir, "index.html")));
    assert.ok(checks.some(([from, to]) => from === path.join(stage, "index.html") && to === path.join(dir, "index.html")));
  });
});

test("startup recovery rolls an interrupted replacement back to the previous owned copy", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    const staleStage = path.join(dir, ".huoqu-staging-2147483646-abandoned");
    const trash = path.join(dir, ".huoqu-replaced-2147483646-1");
    await fs.mkdir(staleStage);
    await fs.writeFile(path.join(staleStage, ".huoqu-stage.json"), JSON.stringify({
      producer: "huoqu", formatVersion: 1, pid: 2147483646,
    }));
    await fs.mkdir(trash);
    await fs.writeFile(path.join(trash, ".huoqu-transaction.json"), JSON.stringify({
      producer: "huoqu", formatVersion: 1, pid: 2147483646,
      stageName: path.basename(staleStage), oldNames: ["assets", "index.html", "index.mhtml", "manifest.json", "report.json"],
      newNames: ["assets", "index.html", "index.mhtml", "manifest.json", "report.json"],
    }));
    for (const name of ["assets", "index.html", "index.mhtml", "manifest.json", "report.json"]) {
      await fs.rename(path.join(dir, name), path.join(trash, name));
    }
    await fs.writeFile(path.join(dir, "index.html"), "partially promoted page");

    const recoveredStage = await createOutputStage(dir);
    assert.ok(recoveredStage.startsWith(path.join(dir, ".huoqu-staging-")));
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "original page");
    assert.equal(await fs.readFile(path.join(dir, "assets", "old.css"), "utf8"), "original asset");
    assert.equal(await fs.stat(trash).then(() => true, () => false), false);
    assert.equal(await fs.stat(staleStage).then(() => true, () => false), false);
  });
});

// Import the actual capture implementation; substitute only browser I/O and
// rendering waits, keeping capturePage, cleanup, filesystem and locks intact.
async function captureHarness() {
  const moduleUrl = new URL("../lib/capture.js", import.meta.url);
  const source = absolutizeRelativeImports((await fs.readFile(moduleUrl, "utf8"))
    .replace('import { resolveHeadlessBrowser } from "./headless-browser.js";', 'let resolveHeadlessBrowser;'), moduleUrl);
  const hooks = `\nexport { openChrome, stopChrome, OUTPUT_LOCKS, readDocumentHtml, withoutSavedFileRejections, canonicalOutputDir };
    const fixtureEngine = { kind: 'chromium-headless-shell', resolver: 'fixture-I/O', executablePath: '/fixture/chrome', browserVersion: '145.0.7632.6', capabilities: ['dom', 'screenshot'] };
    export function useLaunch(reserve) {
      resolveHeadlessBrowser = () => fixtureEngine;
      reservePort = reserve;
      delay = async () => {};
    }
    export function useBrowser(browser, verificationBrowser) {
      openBrowser = async (_signal, _access, options, operation) => {
        browser.execution = captureExecution(options, operation, { identity: browser.mode === 'extension' ? 'current' : 'anonymous' });
        browser.engine = browser.mode === 'extension' ? { ...fixtureEngine, kind: 'external-browser', capabilities: ['dom', 'screenshot', 'authenticated-state'] } : fixtureEngine;
        browser.backend = browser.mode === 'extension' ? 'chrome-extension' : 'cdp-websocket';
        if (browser.mode !== 'extension') fixtureOwnedHandle(browser, { cdp: browser.cdp });
        return browser;
      };
      openChrome = async ({ execution }) => {
        fixtureOwnedHandle(verificationBrowser, { cdp: verificationBrowser.cdp });
        return Object.assign(verificationBrowser, { execution, engine: fixtureEngine, backend: 'cdp-websocket' });
      };
      delay = async () => {};
      settlePage = async () => ({ scrollHeight: 100, scrollSteps: 1 });
      waitForNetworkQuiet = async () => {};
    }
    // Synthetic browser I/O still uses the real owned-handle cleanup path. This
    // registration exists only in the in-memory fixture, never in product code.
    export function fixtureOwnedHandle(handle, record) { OWNED_CHROME.set(handle, record); return handle; }
    resolveHostname = async () => [{ address: '93.184.216.34', family: 4 }];
    export function useResolver(fn) { resolveHostname = fn; }`;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source + hooks).toString("base64")}#${Math.random()}`);
  const operation = { cwd: process.cwd(), scope: { sessionId: 'capture-unit', taskId: `batch-${Math.random()}` } };
  return { ...mod,
    capturePage: (input, signal, access, context = operation) => mod.capturePage({ backend: "current-chrome", ...input }, signal, access, context),
    openChrome: (options = {}) => mod.openChrome({ operation, execution: { scope: operation.scope, purpose: 'capture', mode: 'headless', ownership: 'owned-process', capabilities: ['dom', 'screenshot'] }, ...options }),
    useBrowser: browser => mod.useBrowser(browser, browser.makeVerifier()),
  };
}

for (const size of ["short", "chunked"]) {
  for (const [label, doctype, declaration, prefix] of [
    ["HTML5", { name: "html", publicId: "", systemId: "" }, "<!DOCTYPE html>", "<!DOCTYPE html>\n"],
    ["traditional PUBLIC/SYSTEM", { name: "html", publicId: "-//W3C//DTD HTML 4.01 Transitional//EN", systemId: "http://www.w3.org/TR/html4/loose.dtd" },
      '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">',
      '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">\n'],
    ["absent DOCTYPE", null, "", ""],
  ]) {
    test(`readDocumentHtml preserves ${label} on the ${size} path`, async () => {
      const mod = await captureHarness();
      const html = `<html><body>${size === "chunked" ? "Large page boundary content. ".repeat(14000) : "A meaningful small document."}</body></html>`;
      const expected = prefix + html;
      const expressions = [];
      let serializations = 0;
      const context = vm.createContext({
        document: { doctype, documentElement: { outerHTML: html } },
        XMLSerializer: class {
          serializeToString(node) {
            assert.equal(node, doctype);
            assert.notEqual(node, null);
            serializations++;
            return declaration;
          }
        },
      });
      const cdp = {
        async send(method, params, sessionId) {
          assert.equal(method, "Runtime.evaluate");
          assert.equal(sessionId, "doctype-fixture");
          expressions.push(params.expression);
          return { result: { value: vm.runInContext(params.expression, context) } };
        },
      };
      const actual = await mod.readDocumentHtml(cdp, "doctype-fixture");
      assert.equal(actual.length, expected.length, "serialized output must include exactly the original declaration");
      assert.equal(actual, expected);
      assert.equal((actual.match(/<!DOCTYPE/g) || []).length, doctype ? 1 : 0);
      assert.equal(serializations > 0, doctype !== null);
      assert.equal(expressions.length, size === "chunked" ? 1 + Math.ceil(expected.length / 180000) : 2);
    });
  }
}

test("borrowed source preserves viewport/UA while offline controls belong only to an owned verifier", async () => {
  await temporaryDirectory(async dir => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser();
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir, width: 900, height: 700 });
    assert.equal(result.pluginVersion, pluginPackage.version);
    const report = JSON.parse(await fs.readFile(path.join(dir, "report.json"), "utf8"));
    assert.equal(report.pluginVersion, pluginPackage.version);
    assert.equal(state.navigations, 1);
    assert.equal(state.verifier.navigations, 2);
    assert.equal(state.closes, 1); assert.equal(state.verifier.closes, 1);
    const viewport = state.methods.find(call => call.method === "Emulation.setDeviceMetricsOverride");
    assert.equal(viewport.params.width, 900); assert.equal(viewport.params.height, 700);
    for (const method of ["Emulation.setScriptExecutionDisabled", "Network.setCacheDisabled", "Network.setBypassServiceWorker", "Network.emulateNetworkConditions"]) {
      assert.equal(state.methods.some(call => call.method === method), false, `${method} cannot mutate borrowed Chrome`);
      assert.equal(state.verifier.methods.some(call => call.method === method), true, `${method} must protect offline owned preview`);
    }
    assert.equal(state.methods.some(call => call.method === "Network.setUserAgentOverride"), false);
    assert.equal(result.browserExecution.actualIdentity, "current");
    assert.equal(result.browserExecution.backend, "chrome-extension");
    assert.equal(result.verificationBrowserExecution.actualIdentity, "anonymous");
    assert.deepEqual(result.browserExecution.scope, result.verificationBrowserExecution.scope);
  });
});

test("captured metadata redacts credential query parameters without changing the live source request", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const liveUrl = "https://example.test/private?token=top-secret&view=1";
    const { browser, state } = fixtureBrowser({ summary: { url: liveUrl } });
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: liveUrl, output_dir: dir });
    assert.match(result.url, /token=REDACTED/);
    assert.equal(state.methods.find((call) => call.method === "Page.navigate")?.params.url, liveUrl);
    for (const name of ["report.json", "manifest.json", "index.mhtml", "README.md"]) {
      assert.doesNotMatch(await fs.readFile(path.join(dir, name), "utf8"), /top-secret/);
    }
  });
});

function fixtureBrowser({ closeError, navigationError, html = `<html><body>${"Fixture content. ".repeat(100)}</body></html>`, mode = "extension", snapshot = "", snapshotError, summary: summaryOverrides = {}, responses = [], fileResponses = [] } = {}) {
  const state = { closes: 0, navigations: 0, stopped: 0, methods: [] };
  const listeners = new Set();
  const browser = {
    mode,
    close: async () => { state.closes++; if (closeError) throw new Error(closeError); },
    cdp: {
      close: async () => { state.closes++; if (closeError) throw new Error(closeError); },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      waitForEvent: async () => ({}),
      send: async (method, params, sessionId) => {
        state.methods.push({ method, params, sessionId });
        if (method === "Target.createTarget") return { targetId: "fixture" };
        if (method === "Target.attachToTarget") return { sessionId: "fixture" };
        if (method === "Target.closeTarget") throw new Error("unsupported by extension");
        if (method === "Page.stopLoading") { state.stopped++; return {}; }
        if (method === "Page.navigate") {
          state.navigations++;
          if (navigationError) throw new Error(navigationError);
          const events = String(params?.url || "").startsWith("file:") ? [...responses, ...fileResponses] : responses;
          for (const event of events) for (const listener of listeners) await listener({ sessionId: "fixture", ...event });
        }
        if (method === "Page.captureSnapshot") {
          if (snapshotError) throw new Error(snapshotError);
          return { data: snapshot };
        }
        if (method === "Page.captureScreenshot") return { data: Buffer.from("fixture image").toString("base64") };
        if (method === "Runtime.evaluate") {
          const summary = { url: "https://example.test/", title: "Fixture", viewport: { width: 1440, height: 1000 },
            document: { width: 1440, height: 1000, htmlBytes: html.length, textLength: html.replace(/<[^>]*>/g, "").length },
            images: [], stylesheets: [], scripts: 0, ...summaryOverrides };
          return { result: { value: params.expression.includes("textSample:") ? summary : html } };
        }
        return {};
      },
    },
  };
  browser.makeVerifier = () => {
    const verifier = fixtureBrowser({ mode: 'headless', html, snapshot, summary: summaryOverrides, responses, fileResponses });
    state.verifier = verifier.state;
    return verifier.browser;
  };
  return { browser, state };
}

function smallSnapshot(body, type = "text/html") {
  return `Content-Type: multipart/related; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: ${type}\r\nContent-Location: https://example.test/\r\n\r\n${body}\r\n--fixture--\r\n`;
}

test("embedded capture uses owned chunks and separate anonymous verifier; closes before success", async () => {
  await temporaryDirectory(async dir => {
    const mod = await captureHarness();
    const image = path.join(dir, "photo.png");
    await fs.writeFile(image, "png");
    const { browser, state } = fixtureBrowser({ fileResponses: failedFileEvents(pathToFileURL(image).href, "net::ERR_INTERNET_DISCONNECTED") });
    mod.useBrowser(browser);
    const html = "<html><body>Embedded fixture contains enough readable content for a capture.</body></html>";
    const files = { mhtml: Buffer.from(smallSnapshot(html)), screenshot: Buffer.from("fixture image") };
    const calls = [];
    const desktopBrowser = { async execute(request) {
      calls.push(request);
      if (request.action === "capture_start") return { captureId: "capture-1", sourcePage: { url: "https://93.184.216.34/", title: "Fixture",
        viewport: { width: 1440, height: 1000 }, document: { width: 1440, height: 1000, htmlBytes: html.length, textLength: 60 }, images: [], stylesheets: [], scripts: 0 },
        networkEvidence: [], networkFailures: [], warnings: [], scrollResult: { scrollHeight: 1000, scrollSteps: 1 },
        engine: { browserVersion: "145.0.7632.6" }, mhtmlBytes: files.mhtml.length, screenshotBytes: files.screenshot.length };
      if (request.action === "capture_read") return { data: files[request.artifact].subarray(request.offset, request.offset + request.length).toString("base64") };
      if (request.action === "capture_close") return { closed: true };
      throw new Error("unexpected embedded request");
    } };
    const operation = { cwd: dir, scope: { sessionId: "embedded-session", taskId: "embedded-task" }, desktopBrowser };
    const outputDir = path.join(dir, "out");
    const result = await mod.capturePage({ url: "https://93.184.216.34/", output_dir: outputDir, backend: "dsh-embedded" }, undefined, undefined, operation);
    assert.equal(result.status, "completed");
    assert.equal(result.browserExecution.actualIdentity, "dsh-embedded");
    assert.equal(result.browserExecution.mode, "hidden-window");
    assert.equal(result.browserExecution.ownership, "operation-owned-window");
    assert.equal(result.verificationBrowserExecution.actualIdentity, "anonymous");
    assert.equal(result.offlineNetworkFailures, 0, "saved images rejected solely by offline emulation do not fail validation");
    assert.equal(state.navigations, 0);
    assert.equal(state.verifier.navigations, 2);
    assert.equal(calls.at(-1).action, "capture_close");
    assert.ok(calls.every(call => call.sessionId === "embedded-session"));
    // A public target keeps the plain allowPrivate contract and carries no local origin.
    assert.equal(calls[0].allowPrivate, false);
    assert.equal("localOrigin" in calls[0], false);
    assert.match(await fs.readFile(path.join(outputDir, "index.html"), "utf8"), /Embedded fixture/);
  });
});

test("embedded capture fails without its Desktop service and cleans its stage", async () => {
  await temporaryDirectory(async dir => {
    const operation = { cwd: dir, scope: { sessionId: "embedded-session", taskId: "no-service" } };
    await assert.rejects(capturePage({ url: "https://93.184.216.34/", output_dir: dir, backend: "dsh-embedded" }, undefined, undefined, operation), /内置浏览器采集服务不可用/);
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

test("embedded capture passes the private-network policy into the Desktop BrowserHost contract", async () => {
  await temporaryDirectory(async dir => {
    const requests = [];
    const operation = { cwd: dir, scope: { sessionId: "embedded-session", taskId: "private-supported" }, desktopBrowser: {
      async execute(request) {
        requests.push(request);
        if (request.action === "capture_start") return { captureId: "private-capture", sourcePage: {
          url: "http://127.0.0.1/", title: "Private fixture", viewport: { width: 800, height: 600 },
          document: { width: 800, height: 600, htmlBytes: 80, textLength: 34 }, images: [], stylesheets: [], scripts: 0,
        }, networkEvidence: [], networkFailures: [], warnings: [], scrollResult: { scrollHeight: 600, scrollSteps: 1 },
        engine: { browserVersion: "145.0.7632.6" }, mhtmlBytes: 0, screenshotBytes: 0 };
        if (request.action === "capture_close") return { closed: true };
        throw new Error("unexpected embedded request");
      },
    } };
    await assert.rejects(capturePage({
      url: "http://127.0.0.1/", output_dir: dir, backend: "dsh-embedded", allow_private: true,
    }, undefined, undefined, operation), /Invalid embedded (?:screenshot|mhtml) size/);
    const start = requests.find((request) => request.action === "capture_start");
    assert.equal(start.allowPrivate, true);
    // The embedded BrowserHost authorizes loopback by exact origin, so the plugin names the origin it opened.
    assert.equal(start.localOrigin, "http://127.0.0.1");
    assert.equal(requests.at(-1).action, "capture_close");
  });
});

test("embedded incomplete chunk fails and closes the capture", async () => {
  await temporaryDirectory(async dir => {
    const calls = [];
    const desktopBrowser = { async execute(request) {
      calls.push(request.action);
      if (request.action === "capture_start") return { captureId: "capture-1", sourcePage: { url: "https://93.184.216.34/", title: "Fixture",
        viewport: { width: 800, height: 600 }, document: { width: 800, height: 600, htmlBytes: 50, textLength: 30 }, images: [], stylesheets: [], scripts: 0 },
        networkEvidence: [], networkFailures: [], warnings: [], scrollResult: { scrollHeight: 600, scrollSteps: 1 },
        engine: { browserVersion: "145.0.7632.6" }, mhtmlBytes: 128, screenshotBytes: 8 };
      if (request.action === "capture_read") return { data: Buffer.from("short").toString("base64") };
      if (request.action === "capture_close") return { closed: true };
      throw new Error("unexpected request");
    } };
    const operation = { cwd: dir, scope: { sessionId: "embedded-session", taskId: "bad-chunk" }, desktopBrowser };
    await assert.rejects(capturePage({ url: "https://93.184.216.34/", output_dir: dir, backend: "dsh-embedded" }, undefined, undefined, operation), /Incomplete embedded capture chunk/);
    assert.deepEqual(calls, ["capture_start", "capture_read", "capture_close"]);
    assert.deepEqual(await fs.readdir(dir), []);
  });
});

for (const mode of ["extension", "headless"]) {
  test(`meaningful short HTML and small MHTML complete through ${mode} capture`, async () => {
    await temporaryDirectory(async (dir) => {
      const html = "<html><body>A small page with enough meaningful text to archive.</body></html>";
      const snapshot = smallSnapshot(html);
      assert.ok(Buffer.byteLength(snapshot) < 1000);
      const mod = await captureHarness();
      const { browser, state } = fixtureBrowser({ mode, html, snapshot });
      mod.useBrowser(browser);
      const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
      assert.equal(result.status, "completed");
      assert.match(await fs.readFile(path.join(dir, "index.html"), "utf8"), /enough meaningful text/);
      const report = JSON.parse(await fs.readFile(path.join(dir, "report.json"), "utf8"));
      assert.equal(report.offlineValidation.result, "passed");
      assert.ok(report.archive.bytes < 1000);
      assert.equal(state.navigations + (state.verifier?.navigations || 0), 3);
      assert.equal(mod.OUTPUT_LOCKS.size, 0);
    });
  });
}

test("extension capture archives Page.captureSnapshot instead of empty live HTML", async () => {
  await temporaryDirectory(async (dir) => {
    const html = "<html><body>HTML_ONLY_MARKER " + "live document text. ".repeat(40) + "</body></html>";
    const snapshot = smallSnapshot("<html><body>SNAPSHOT_MARKER " + "archived snapshot text. ".repeat(40) + "</body></html>");
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ mode: "extension", html, snapshot });
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
    assert.equal(result.status, "completed");
    const saved = await fs.readFile(path.join(dir, "index.html"), "utf8");
    assert.match(saved, /SNAPSHOT_MARKER/);
    assert.doesNotMatch(saved, /HTML_ONLY_MARKER/);
    assert.equal(state.methods.some((call) => call.method === "Page.captureSnapshot"), true);
  });
});

test("extension snapshot failure falls back to HTML with a warning instead of a fake empty success", async () => {
  await temporaryDirectory(async (dir) => {
    const html = "<html><body>FALLBACK_HTML_MARKER " + "meaningful fallback text. ".repeat(40) + "</body></html>";
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({
      mode: "extension",
      html,
      snapshotError: "Synthetic extension snapshot failure",
    });
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
    assert.notEqual(result.status, "failed");
    assert.match(result.warnings.join("\n"), /Synthetic extension snapshot failure/);
    assert.match(await fs.readFile(path.join(dir, "index.html"), "utf8"), /FALLBACK_HTML_MARKER/);
    assert.ok(result.indexHtml);
    assert.equal(state.methods.some((call) => call.method === "Page.captureSnapshot"), true);
  });
});

for (const [label, options, error] of [
  ["blank source", { html: "<html><body></body></html>" }, /未加载出可用内容/],
  ["challenge source", { summary: { title: "Just a moment..." } }, /人机验证/],
  ["denied source", { html: "<html><body>Access Denied for this resource.</body></html>", summary: { title: "Access Denied" } }, /拒绝/],
  ["non-HTTP source", { summary: { url: "file:///fixture.html" } }, /非网页地址/],
  ["malformed snapshot", { mode: "headless", snapshot: "not MHTML" }, /invalid MHTML/],
  ["snapshot without boundary", { mode: "headless", snapshot: "Content-Type: multipart/related\r\n\r\nbody" }, /boundary is missing/],
  ["snapshot without parts", { mode: "headless", snapshot: "Content-Type: multipart/related; boundary=fixture\r\n\r\n--fixture--\r\n" }, /no MIME parts/],
  ["snapshot without HTML", { mode: "headless", snapshot: smallSnapshot("plain text", "text/plain") }, /HTML page part/],
  ["empty HTML snapshot", { mode: "headless", snapshot: smallSnapshot("") }, /有效页面 HTML/],
  ["whitespace HTML snapshot", { mode: "headless", snapshot: smallSnapshot(" \r\n\t ") }, /有效页面 HTML/],
  ["empty snapshot and empty fallback", { mode: "headless", snapshot: "", html: "", summary: { document: { htmlBytes: 1500, textLength: 100 } } }, /有效页面 HTML/],
]) {
  test(`capture refuses ${label} without promoting output`, async () => {
    await temporaryDirectory(async (dir) => {
      const mod = await captureHarness();
      mod.useBrowser(fixtureBrowser(options).browser);
      await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), error);
      assert.deepEqual(await fs.readdir(dir), []);
      assert.equal(mod.OUTPUT_LOCKS.size, 0);
    });
  });
}

test("cleanup failure rejects a fully rendered capture before report or promotion and releases its lock", async () => {
  await temporaryDirectory(async (dir) => {
    await previousCapture(dir);
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ closeError: "CLOSE_REJECTED" });
    mod.useBrowser(browser);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), /CLOSE_REJECTED/);
    assert.equal(state.navigations + (state.verifier?.navigations || 0), 3, "source and both previews ran before cleanup");
    assert.equal(state.closes, 1);
    assert.equal(await fs.readFile(path.join(dir, "index.html"), "utf8"), "original page");
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, "report.json"), "utf8")).status, undefined);
    assert.ok(!(await fs.readdir(dir)).some((name) => name.startsWith(".huoqu-")));
    assert.equal(mod.OUTPUT_LOCKS.size, 0);
    const retry = fixtureBrowser();
    mod.useBrowser(retry.browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
    assert.equal(result.status, "completed");
    assert.equal(retry.state.closes, 1);
  });
});

test("capture error and browser cleanup error both survive, with stage and lock released", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ navigationError: "SOURCE_FAILED", closeError: "CLOSE_FAILED" });
    mod.useBrowser(browser);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /SOURCE_FAILED/);
      assert.match(error.message, /CLOSE_FAILED/);
      assert.equal(error.cause.message, "SOURCE_FAILED");
      return true;
    });
    assert.equal(state.closes, 1);
    assert.deepEqual(await fs.readdir(dir), []);
    assert.equal(mod.OUTPUT_LOCKS.size, 0);
  });
});

test("Chrome termination timeout rejects and preserves a profile still used by its process", async () => {
  await temporaryDirectory(async (profile) => {
    const mod = await captureHarness();
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.pid = 12345;
    const signals = [];
    child.kill = (signal) => { signals.push(signal); return false; };
    await fs.writeFile(path.join(profile, "sentinel"), "preserved");
    // No process group is registered: only this EventEmitter's kill stub can
    // receive signals, never process.kill or a real PID/process group.
    const handle = mod.fixtureOwnedHandle({}, { child, profile });
    await assert.rejects(mod.stopChrome(handle), (error) => {
      assert.match(error.message, /退出超时/);
      assert.ok(error.message.includes(profile));
      return true;
    });
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(await fs.readFile(path.join(profile, "sentinel"), "utf8"), "preserved");
    assert.equal(child.listenerCount("exit"), 0);
    assert.equal(child.listenerCount("error"), 0);
  });
});

test("Chrome cleanup rejects fabricated and copied owned handles before signaling or deleting", async () => {
  await temporaryDirectory(async profile => {
    const mod = await captureHarness();
    const sentinel = path.join(profile, "sentinel");
    await fs.writeFile(sentinel, "preserved");
    const child = new EventEmitter();
    child.pid = 12345; child.exitCode = null; child.signalCode = null;
    child.kill = () => assert.fail("fabricated or copied handles must never signal a process");
    const handle = mod.fixtureOwnedHandle({ child, profile, mode: "headless" }, { child, profile });
    for (const fabricated of [{ child, profile }, { ...handle }]) {
      await assert.rejects(mod.stopChrome(fabricated), /original owned handle or borrowed connection/);
      assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
    }
  });
});

for (const failure of ["reserve", "spawn-sync", "spawn-event"]) {
  test(`Chrome startup ${failure} failure is reported and its unused profile removed`, async () => {
    await temporaryDirectory(async (dir) => {
      const mod = await captureHarness();
      const originalTmpdir = os.tmpdir;
      const originalSpawn = childProcess.spawn;
      const originalFetch = globalThis.fetch;
      const eventErrors = [];
      let createdProfile = false;
      os.tmpdir = () => dir;
      childProcess.spawn = () => {
        if (failure === "spawn-sync") throw new Error("SPAWN_SYNC_FAILED");
        const child = new EventEmitter();
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => { throw new Error("must not signal a child without a PID"); };
        queueMicrotask(() => {
          try { child.emit("error", new Error("SPAWN_EVENT_FAILED")); }
          catch (error) { eventErrors.push(error); }
        });
        return child;
      };
      globalThis.fetch = async () => ({ ok: false });
      syncBuiltinESMExports();
      mod.useLaunch(async () => {
        createdProfile = (await fs.readdir(dir)).some((name) => name.startsWith("dsh-huoqu-chrome-"));
        if (failure === "reserve") throw new Error("RESERVE_FAILED");
        return 12345;
      });
      try {
        const expected = { reserve: /RESERVE_FAILED/, "spawn-sync": /SPAWN_SYNC_FAILED/, "spawn-event": /SPAWN_EVENT_FAILED/ }[failure];
        await assert.rejects(mod.openChrome({}), expected);
        assert.equal(createdProfile, true, "failure happens after profile creation");
        assert.deepEqual(eventErrors, [], "spawn error must have an immediate listener");
        assert.deepEqual(await fs.readdir(dir), [], "failed startup must remove the unused profile");
      } finally {
        os.tmpdir = originalTmpdir;
        childProcess.spawn = originalSpawn;
        globalThis.fetch = originalFetch;
        syncBuiltinESMExports();
      }
    });
  });
}

test("capture refuses a public URL redirected to a private host and deletes the stage", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ summary: { url: "http://169.254.169.254/latest/meta-data/" } });
    mod.useBrowser(browser);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), /private\/local/);
    assert.equal(state.navigations, 1);
    assert.deepEqual(await fs.readdir(dir), []);
    assert.equal(mod.OUTPUT_LOCKS.size, 0);
  });
});

test("capture refuses a public name that resolves to a private address before navigation", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser();
    mod.useBrowser(browser);
    mod.useResolver(async () => [{ address: "10.0.0.8", family: 4 }]);
    await assert.rejects(mod.capturePage({ url: "https://rebind.example/", output_dir: dir }), /private\/local/);
    assert.equal(state.navigations, 0);
    assert.deepEqual(await fs.readdir(dir), []);
    assert.equal(mod.OUTPUT_LOCKS.size, 0);
  });
});

test("capture requires an explicit opt-in for private hosts", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const allowed = fixtureBrowser({ summary: { url: "http://127.0.0.1/" } });
    mod.useBrowser(allowed.browser);
    await assert.rejects(mod.capturePage({ url: "http://127.0.0.1/", output_dir: dir }), /private\/local/);
    const result = await mod.capturePage({ url: "http://127.0.0.1/", output_dir: dir, allow_private: true });
    assert.equal(result.status, "completed");
    assert.equal(allowed.state.navigations + (allowed.state.verifier?.navigations || 0), 3);
  });
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const redirected = fixtureBrowser({ summary: { url: "http://localhost/" } });
    mod.useBrowser(redirected.browser);
    const result = await mod.capturePage({ url: "http://127.0.0.1/", output_dir: dir, allow_private: true });
    assert.equal(result.status, "completed");
    assert.ok(redirected.state.navigations > 0);
  });
});

test("private subresource requests are blocked at the CDP request stage", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ responses: [{
      method: "Fetch.requestPaused",
      params: { requestId: "private-request", request: { url: "http://169.254.169.254/latest/meta-data/" } },
    }] });
    mod.useBrowser(browser);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), /private\/local/);
    assert.ok(state.methods.some((call) => call.method === "Fetch.failRequest" && call.params.requestId === "private-request" && call.sessionId === "fixture"));
    assert.equal(state.methods.some((call) => call.method === "Fetch.continueRequest" && call.params.requestId === "private-request"), false);
  });
});

test("public requests continue on the child CDP session", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser, state } = fixtureBrowser({ responses: [{
      method: "Fetch.requestPaused",
      params: { requestId: "public-request", request: { url: "https://example.test/" } },
    }] });
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
    assert.equal(result.status, "completed");
    assert.ok(state.methods.some((call) => call.method === "Fetch.continueRequest"
      && call.params.requestId === "public-request" && call.sessionId === "fixture"));
  });
});

test("a local proxy remote address does not classify a public page as private", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    const { browser } = fixtureBrowser({ responses: [{
      method: "Network.responseReceived",
      params: { requestId: "proxied", response: { url: "https://example.test/", remoteIPAddress: "127.0.0.1" } },
    }] });
    mod.useBrowser(browser);
    const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
    assert.equal(result.status, "completed");
  });
});

test("DNS rebinding to a private address is caught when the response hostname is rechecked", async () => {
  await temporaryDirectory(async (dir) => {
    const mod = await captureHarness();
    let lookups = 0;
    mod.useResolver(async () => [{ address: lookups++ === 0 ? "93.184.216.34" : "127.0.0.1", family: 4 }]);
    const { browser } = fixtureBrowser({ responses: [{
      method: "Network.responseReceived",
      params: { requestId: "rebind", response: { url: "https://example.test/", remoteIPAddress: "127.0.0.1" } },
    }] });
    mod.useBrowser(browser);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: dir }), /private\/local/);
  });
});

function failedFileEvents(url, errorText) {
  return [
    { method: "Network.requestWillBeSent", params: { requestId: "offline-1", request: { url } } },
    { method: "Network.loadingFailed", params: { requestId: "offline-1", errorText } },
  ];
}

test("offline validation ignores only a non-empty image disconnected by offline simulation", async () => {
  const mod = await captureHarness();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "huoqu-offline-"));
  try {
    const image = path.join(dir, "photo.png");
    const empty = path.join(dir, "empty.png");
    const css = path.join(dir, "app.css");
    const font = path.join(dir, "face.woff2");
    await fs.writeFile(image, "png");
    await fs.writeFile(empty, "");
    await fs.writeFile(css, "body{}");
    await fs.writeFile(font, "font");
    const file = (target) => pathToFileURL(target).href;
    const disconnected = "net::ERR_INTERNET_DISCONNECTED";
    const split = await mod.withoutSavedFileRejections([
      { url: file(image), error: disconnected },
      { url: file(empty), error: disconnected },
      { url: file(image), error: "net::ERR_FILE_NOT_FOUND" },
      { url: file(css), error: disconnected },
      { url: file(font), error: disconnected },
      { url: "https://cdn.example/app.css", error: disconnected },
    ]);
    assert.equal(split.ignored.length, 1);
    assert.equal(split.blocking.length, 5);
    assert.ok(split.blocking.some((failure) => failure.url.endsWith("app.css")));
    assert.ok(split.blocking.some((failure) => failure.url.endsWith("face.woff2")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

for (const [label, name, errorText, ok] of [
  ["saved image offline simulation", "photo.png", "net::ERR_INTERNET_DISCONNECTED", true],
  ["saved image with another error", "photo.png", "net::ERR_FILE_NOT_FOUND", false],
  ["saved stylesheet offline simulation", "app.css", "net::ERR_INTERNET_DISCONNECTED", false],
  ["saved font offline simulation", "face.woff2", "net::ERR_INTERNET_DISCONNECTED", false],
]) {
  test(`capture reports ${label} as ${ok ? "completed" : "partial"}`, async () => {
    const assetDir = await fs.mkdtemp(path.join(os.tmpdir(), "huoqu-asset-"));
    try {
      const asset = path.join(assetDir, name);
      await fs.writeFile(asset, name.endsWith(".png") ? "png" : "body{}");
      await temporaryDirectory(async (dir) => {
        const mod = await captureHarness();
        mod.useBrowser(fixtureBrowser({ fileResponses: failedFileEvents(pathToFileURL(asset).href, errorText) }).browser);
        const result = await mod.capturePage({ url: "https://example.test/", output_dir: dir });
        assert.equal(result.ok, ok);
        assert.equal(result.status, ok ? "completed" : "partial");
        assert.equal(result.networkFailures, 0, "offline simulation failures must not be counted as source failures");
        const report = JSON.parse(await fs.readFile(path.join(dir, "report.json"), "utf8"));
        assert.equal(report.offlineValidation.result, ok ? "passed" : "partial");
        assert.deepEqual(report.networkFailures, []);
        if (!ok && /\.(?:css|woff2)$/.test(name)) {
          assert.match(report.offlineValidation.htmlIssues.join("\n"), /样式或字体加载失败/);
        }
      });
    } finally {
      await fs.rm(assetDir, { recursive: true, force: true });
    }
  });
}

test("output lock treats /tmp and /private/tmp as the same directory", async () => {
  const name = `huoqu-lock-${process.pid}-${Date.now()}`;
  const viaTmp = path.join("/tmp", name);
  const viaPrivate = path.join("/private/tmp", name);
  await fs.mkdir(viaTmp);
  const real = await fs.realpath(viaTmp);
  const mod = await captureHarness();
  let release = () => {};
  let pendingError = Promise.resolve(null);
  try {
    assert.equal(real, path.join("/private/tmp", name));
    assert.equal(await mod.canonicalOutputDir(viaTmp), real);
    assert.equal(await mod.canonicalOutputDir(viaPrivate), real);
    const missing = path.join("/tmp", `${name}-missing`, "out");
    assert.equal(await mod.canonicalOutputDir(missing), path.join("/private/tmp", `${name}-missing`, "out"));

    let entered;
    const enteredPromise = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const { browser } = fixtureBrowser();
    const send = browser.cdp.send.bind(browser.cdp);
    browser.cdp.send = async (method, params) => {
      if (method === "Target.createTarget") entered();
      if (method === "Page.navigate") await held;
      return send(method, params);
    };
    mod.useBrowser(browser);
    const pending = mod.capturePage({ url: "https://example.test/", output_dir: viaTmp });
    pendingError = pending.then(() => null, (error) => error);
    await enteredPromise;
    assert.deepEqual([...mod.OUTPUT_LOCKS], [real]);
    await assert.rejects(mod.capturePage({ url: "https://example.test/", output_dir: viaPrivate }), /already writing/);
    release();
    release = () => {};
    assert.equal(await pendingError, null);
    assert.equal(mod.OUTPUT_LOCKS.size, 0);
  } finally {
    release();
    await pendingError;
    await fs.rm(real, { recursive: true, force: true });
  }
});
