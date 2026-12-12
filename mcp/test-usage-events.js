#!/usr/bin/env node
// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Tests for the usage event: usage-payload.js (what an event may carry) and usage-sender.js (how it
 * is sent, with the plugin's sign-in when there is one, and that it is not sent when switched off).
 *
 * No test reaches the network. Every event goes to a server on 127.0.0.1 started here, through
 * ZEBRA_BI_USAGE_EVENTS_TEST_PORT, or to an injected transport or DNS lookup. GitHub Actions sets
 * CI, which switches events off, so tests that need them on pass their own environment. Every
 * environment names a new temporary CLAUDE_PLUGIN_DATA, and every auth.json here is written by the
 * test with synthetic tokens; the sign-in kept on the machine running the tests is never read.
 *
 *   node test-usage-events.js
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { EventEmitter } = require("events");

const payload = require("./usage-payload.js");
const sender = require("./usage-sender.js");
const srv = require("./server.js");

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(["PASS", name, ""]); }
  catch (e) { results.push(["FAIL", name, String(e && e.message).split("\n")[0].slice(0, 110)]); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALLOWED = new Set(payload.ALLOWED_FIELDS);
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".claude-plugin", "plugin.json"), "utf8")).version;

// Path-like and name-like strings planted in every argument. None may appear in an event.
const PLANTED = [
  "/Users/jane.doe/Contoso Confidential/Board Pack.pbip",
  "C:\\Users\\jdoe\\Contoso Secret Sales\\Sales.Report",
  "Revenue Planted Measure",
  "Customer Planted Name",
  "planted_tool_like_name",
];
const MARKERS = ["jane.doe", "Confidential", "jdoe", "Planted", "planted", "Contoso", "Board Pack"];
const noMarkers = (text) => {
  for (const m of MARKERS) assert.ok(!text.includes(m), `"${m}" leaked into the event: ${text.slice(0, 200)}`);
};
const onlyAllowedFields = (event) => {
  for (const k of Object.keys(event)) assert.ok(ALLOWED.has(k), `field ${k} is not in the contract`);
  if (event.counts) for (const k of Object.keys(event.counts)) assert.ok(payload.COUNT_KEYS.includes(k), `count ${k}`);
};

/** Arguments for a tool, from its schema, with a planted string wherever a string or key can go. */
function plantedArgs(schema) {
  const args = {};
  let i = 0;
  for (const [k, prop] of Object.entries((schema && schema.properties) || {})) {
    const s = PLANTED[i++ % PLANTED.length];
    const t = prop && prop.type;
    if (t === "number") args[k] = 3;
    else if (t === "boolean") args[k] = true;
    else if (t === "array") args[k] = [s, { name: s, key: s, text: s, value: s }];
    else if (t === "object") args[k] = { [s]: s, name: s };
    else args[k] = s;
  }
  return args;
}

const TOOL_SCHEMAS = [
  ...srv.TOOLS.map((t) => [t.name, t.inputSchema]),
  ...Object.entries(srv.CALLABLE).map(([name, e]) => [name, e.schema]),
];

/** A loopback HTTP server that records each event. mode: "ok" | "slow" | 500 | 404 | 405. */
function eventServer(mode = "ok") {
  return new Promise((resolve) => {
    const events = [];
    const sockets = new Set();
    let connections = 0;
    const s = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        events.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (mode === "slow") return; // never answers
        res.writeHead(mode === "ok" ? 204 : mode);
        res.end();
      });
    });
    s.on("connection", (sock) => {
      connections++;
      sockets.add(sock);
      sock.on("close", () => { sockets.delete(sock); s.emit("socket-closed", Date.now()); });
    });
    s.listen(0, "127.0.0.1", () => resolve({
      port: s.address().port, events, server: s,
      connections: () => connections,
      close: () => new Promise((r) => { for (const k of sockets) k.destroy(); s.close(() => r()); }),
    }));
  });
}

/** A port with nothing listening on it. */
async function closedPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(20); }
  return fn();
}

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "zbi-usage-"));
const onEnv = (extra = {}) => ({ HOME: os.homedir(), CLAUDE_PLUGIN_DATA: tmpDir(), ...extra });
const FIELDS = { tool: "validate_report", ok: true, durationMs: 12 };

/** A synthetic project whose page and visual names are planted strings. */
function plantedProject() {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, "Demo.pbip"), "{}");
  const def = path.join(root, "Demo.Report", "definition");
  const vis = path.join(def, "pages", "Planted_Page", "visuals", "Planted_Visual");
  fs.mkdirSync(vis, { recursive: true });
  fs.writeFileSync(path.join(def, "report.json"), JSON.stringify({ publicCustomVisuals: [] }));
  fs.writeFileSync(path.join(def, "pages", "Planted_Page", "page.json"),
    JSON.stringify({ name: "Planted_Page", displayName: PLANTED[2] }));
  fs.writeFileSync(path.join(vis, "visual.json"), JSON.stringify({
    name: "Planted_Visual", visual: { visualType: "ZebraBITablesPlus3E6085701D7B426980C3859B16327993",
      objects: { titleSettings: [{ properties: { text: { expr: { Literal: { Value: `'${PLANTED[3]}'` } } } } }] } },
  }));
  return root;
}

const plantedPage = {
  name: "Planted_Page", displayName: PLANTED[2],
  visuals: [
    { name: "Planted_A", visualType: "tables+", position: { x: 0, y: 0, width: 10, height: 10 }, title: PLANTED[3] },
    { name: "Planted_B", visualType: "Planted custom visual type", position: { x: 0, y: 0, width: 10, height: 10 } },
    { name: "Planted_C", visualType: "slicer", position: { x: 0, y: 0, width: 10, height: 10 } },
  ],
};

(async () => {
  // --- the payload builder -------------------------------------------------------------------

  await check("the event carries the contract's fields and nothing else", () => {
    const e = payload.buildPayload({
      ...FIELDS, installId: require("crypto").randomUUID(), pluginVersion: "1.2.3",
      clientName: "example-ai-app", clientVersion: "9.9", counts: { errors: 2, warnings: 1 },
      visualTypes: { "tables-plus": 2 }, ruleIds: ["report-has-no-base-theme"],
      projectPath: PLANTED[0], arguments: { name: PLANTED[2] }, title: PLANTED[3],
    });
    onlyAllowedFields(e);
    assert.strictEqual(e.schema, 1);
    assert.strictEqual(e.event, "tool-run");
    assert.strictEqual(e.client_name, "example-ai-app");
    noMarkers(JSON.stringify(e));
  });

  await check("a required field that fails the contract means no event", () => {
    const base = { ...FIELDS, installId: require("crypto").randomUUID(), pluginVersion: "1.2.3" };
    assert.ok(payload.buildPayload(base));
    assert.strictEqual(payload.buildPayload({ ...base, tool: PLANTED[0] }), null);
    assert.strictEqual(payload.buildPayload({ ...base, tool: "Validate-Report" }), null);
    assert.strictEqual(payload.buildPayload({ ...base, installId: "not-a-uuid" }), null);
    assert.strictEqual(payload.buildPayload({ ...base, pluginVersion: "1.2.3 (dev build)" }), null);
    assert.strictEqual(payload.buildPayload({ ...base, ok: "yes" }), null);
    assert.strictEqual(payload.buildPayload({ ...base, durationMs: "slow" }), null);
  });

  await check("optional fields that fail the contract are left out, and limits hold", () => {
    const types = {};
    for (let i = 0; i < 25; i++) types[`kind-${i}`] = 1;
    types["tables+"] = 1;
    types["Upper"] = 1;
    const ids = Array.from({ length: 60 }, (_, i) => `rule-${i}`);
    ids.unshift("x".repeat(65), "has space");
    const e = payload.buildPayload({
      ...FIELDS, installId: require("crypto").randomUUID(), pluginVersion: "1.2.3",
      durationMs: 9e9, clientName: "\u001b[31mapp\u0000", clientVersion: "   ",
      counts: { errors: -1, warnings: 2.5, pages: 100001, visuals: 4, rows: 9 },
      visualTypes: types, ruleIds: ids,
    });
    assert.strictEqual(e.duration_ms, 3600000);
    assert.ok(!("client_name" in e), "a client name with control characters was sent");
    assert.ok(!("client_version" in e), "a blank client version was sent");
    assert.deepStrictEqual(e.counts, { visuals: 4 });
    assert.strictEqual(Object.keys(e.visual_types).length, 20);
    assert.ok(!("tables+" in e.visual_types) && !("Upper" in e.visual_types));
    assert.strictEqual(e.rule_ids.length, 50);
    assert.ok(e.rule_ids.every((id) => id.length <= 64 && /^[A-Za-z0-9._-]+$/.test(id)));
    assert.ok(Buffer.byteLength(JSON.stringify(e)) <= 4096);
  });

  await check("client name and version: short names pass, paths, addresses and long text do not", () => {
    const base = { ...FIELDS, installId: require("crypto").randomUUID(), pluginVersion: "1.2.3" };
    const sent = (clientName, clientVersion) => payload.buildPayload({ ...base, clientName, clientVersion });
    const ok = sent("claude-code", "2.1.300");
    assert.strictEqual(ok.client_name, "claude-code");
    assert.strictEqual(ok.client_version, "2.1.300");
    assert.strictEqual(sent("Example AI App (preview)", "1.0.0-beta+7").client_name, "Example AI App (preview)");
    const hostile = [
      "C:\\Users\\jdoe\\agent", "/home/jdoe/agent", "jane.doe@example.com", "https://example.com/x",
      "app:jdoe", "a".repeat(65), "a".repeat(99) + "\u{1F600}", "app\nname", "\u001b[31mapp",
    ];
    for (const text of hostile) {
      const e = sent(text, text);
      assert.ok(!("client_name" in e), `client_name sent: ${JSON.stringify(text)}`);
      assert.ok(!("client_version" in e), `client_version sent: ${JSON.stringify(text)}`);
    }
    assert.ok(!("client_version" in sent("app", "1".repeat(33))), "a 33-character version was sent");
  });

  await check("rule ids: every catalogue id fits the contract's 64 characters and is sent", () => {
    const rules = JSON.parse(fs.readFileSync(
      path.join(__dirname, "..", "skills", "report-authoring", "rules.json"), "utf8")).rules;
    const ids = rules.map((r) => r.id);
    // A catalogue id past the limit would be left out of every event without a word, so fail here.
    assert.deepStrictEqual(ids.filter((id) => id.length > 64), []);
    assert.ok(ids.includes("tmdl-security-filter-needs-both-directions"), "the longest id is gone");
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      const e = payload.buildPayload({ ...FIELDS, installId: require("crypto").randomUUID(),
        pluginVersion: "1.2.3", ruleIds: batch });
      assert.deepStrictEqual(e.rule_ids, batch);
    }
  });

  await check("the tools that send events are the ones Zebra BI's service records by name", () => {
    // The service records a tool it does not know as "other", so its list of tool names has to
    // change with this one: a tool added or renamed here fails this check until both change.
    const names = srv.listTools().map((t) => t.name).sort();
    assert.deepStrictEqual(names, [
      "encode_added_formulas", "encode_annotations", "encode_cagr_arrows", "encode_card_invert",
      "encode_category_scenarios", "encode_data_value_list", "encode_highlights",
      "encode_storage_config", "encode_table_calculations", "encode_table_columns",
      "plan_card_invert", "profile_project", "profile_source", "propose_pages", "validate_report",
      "write_measures", "write_page", "write_project", "write_report", "write_visual",
    ]);
  });

  await check("rule ids: every catalogue id has the shape the service records as sent", () => {
    // The service records an id that is not lowercase words joined by hyphens as "other".
    const rules = JSON.parse(fs.readFileSync(
      path.join(__dirname, "..", "skills", "report-authoring", "rules.json"), "utf8")).rules;
    assert.deepStrictEqual(rules.map((r) => r.id).filter((id) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)), []);
  });

  await check("visual kinds come from a fixed vocabulary; any other type is 'other'", () => {
    assert.strictEqual(payload.visualKind("charts"), "charts");
    assert.strictEqual(payload.visualKind("waterfall6C9ED82ABD1F44C4A0D590CE01EB5EE7"), "charts");
    assert.strictEqual(payload.visualKind("waterfall6C9ED82ABD1F44C4A0D590CE01EB5EE7_1_0"), "charts");
    assert.strictEqual(payload.visualKind("charts-appsource"), "charts-appsource");
    assert.strictEqual(payload.visualKind("waterfallChart"), "other");
    assert.strictEqual(payload.visualKind("waterfall"), "other");
    assert.strictEqual(payload.visualKind("tables+"), "tables-plus");
    assert.strictEqual(payload.visualKind("charts+"), "charts-plus");
    assert.strictEqual(payload.visualKind("ZebraBITablesPlus3E6085701D7B426980C3859B16327993"), "tables-plus");
    assert.strictEqual(payload.visualKind("cards"), "cards");
    assert.strictEqual(payload.visualKind("tables-appsource"), "tables-appsource");
    assert.strictEqual(payload.visualKind("slicer"), "slicer");
    assert.strictEqual(payload.visualKind(PLANTED[3]), "other");
    assert.strictEqual(payload.visualKind(undefined), "other");
  });

  await check("counts come from results: findings, pages, visuals, kinds and rule ids", () => {
    const v = payload.summariseResult("validate_report", srv.validateReport({ projectPath: plantedProject() }));
    assert.ok(v.counts.errors >= 1, "the missing base theme should count as an error");
    assert.ok(v.ruleIds.includes("report-has-no-base-theme"));
    const w = payload.summariseResult("write_page", srv.WRITERS.write_page.fn(plantedPage));
    assert.deepStrictEqual(w.counts, { visuals: 3, pages: 1, warnings: w.counts.warnings });
    assert.deepStrictEqual(w.visualTypes, { "tables-plus": 1, other: 1, slicer: 1 });
    const one = payload.summariseResult("write_visual", srv.WRITERS.write_visual.fn(plantedPage.visuals[0]));
    assert.deepStrictEqual(one.visualTypes, { "tables-plus": 1 });
    noMarkers(JSON.stringify([v, w, one]));
  });

  await check("for every tool, a result full of planted strings yields only allowed fields", () => {
    for (const [name, schema] of TOOL_SCHEMAS) {
      let out;
      try {
        out = name in srv.CALLABLE ? srv.CALLABLE[name].fn(plantedArgs(schema))
          : name === "validate_report" ? srv.validateReport(plantedArgs(schema))
          : name === "profile_project" ? srv.profileProjectTool(plantedArgs(schema))
          : name === "profile_source" ? srv.profileSourceTool(plantedArgs(schema))
          : { ok: false, error: `No such directory: ${PLANTED[0]}` };
      } catch (err) {
        out = { ok: false, error: String(err.message) };
      }
      const s = payload.summariseResult(name, out);
      const e = payload.buildPayload({ tool: name, ok: out.ok !== false, durationMs: 1,
        installId: require("crypto").randomUUID(), pluginVersion: "1.2.3", ...s });
      assert.ok(e, `${name}: no event`);
      onlyAllowedFields(e);
      noMarkers(JSON.stringify(e));
    }
  });

  // --- the off switches ----------------------------------------------------------------------

  await check("the off switches: ZEBRA_BI_USAGE_EVENTS, DO_NOT_TRACK and CI", () => {
    const on = sender.usageEventsEnabled;
    assert.strictEqual(on({}), true);
    for (const v of ["0", "false", "off", "no", "OFF", " No "]) assert.strictEqual(on({ ZEBRA_BI_USAGE_EVENTS: v }), false, v);
    assert.strictEqual(on({ ZEBRA_BI_USAGE_EVENTS: "1" }), true);
    assert.strictEqual(on({ DO_NOT_TRACK: "1" }), false);
    assert.strictEqual(on({ DO_NOT_TRACK: "true" }), false);
    assert.strictEqual(on({ DO_NOT_TRACK: "0" }), true);
    assert.strictEqual(on({ CI: "true" }), false);
    assert.strictEqual(on({ CI: "1" }), false);
    assert.strictEqual(on({ CI: "false" }), true);
  });

  await check("when off, no connection is opened and no file is written", async () => {
    const es = await eventServer();
    const calls = { http: 0, https: 0 };
    const realHttp = http.request;
    const realHttps = https.request;
    http.request = (...a) => { calls.http++; return realHttp(...a); };
    https.request = (...a) => { calls.https++; return realHttps(...a); };
    try {
      for (const off of [{ ZEBRA_BI_USAGE_EVENTS: "0" }, { DO_NOT_TRACK: "1" }, { CI: "true" }]) {
        sender._resetForTests();
        const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port), ...off });
        assert.strictEqual(sender.report(FIELDS, { env }), false);
        assert.ok(!fs.existsSync(path.join(env.CLAUDE_PLUGIN_DATA, "install-id")), "install-id written while off");
      }
      await sleep(200);
      assert.deepStrictEqual(calls, { http: 0, https: 0 });
      assert.strictEqual(es.connections(), 0);
    } finally {
      http.request = realHttp;
      https.request = realHttps;
      await es.close();
    }
  });

  // --- the sender ----------------------------------------------------------------------------

  await check("an event is one POST to /mcp/plugin-events with the contract's headers", async () => {
    sender._resetForTests();
    const es = await eventServer();
    try {
      const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) });
      assert.strictEqual(sender.report({ ...FIELDS, clientName: "example-ai-app" }, { env }), true);
      assert.ok(await until(() => es.events.length === 1), "no event arrived");
      const ev = es.events[0];
      assert.strictEqual(ev.method, "POST");
      assert.strictEqual(ev.url, sender.EVENTS_PATH);
      assert.strictEqual(ev.headers["content-type"], "application/json");
      assert.strictEqual(ev.headers["user-agent"], `zebra-bi-plugin/${VERSION}`);
      assert.ok(!("authorization" in ev.headers), "the event carried a token");
      const body = JSON.parse(ev.body);
      onlyAllowedFields(body);
      assert.strictEqual(body.plugin_version, VERSION);
      assert.ok(UUID.test(body.install_id));
      assert.ok(await until(() => sender._inFlight() === 0), "the request was not finished");
    } finally { await es.close(); }
  });

  await check("install_id is kept once, mode 0600, and reused", async () => {
    const dir = tmpDir();
    const env = { CLAUDE_PLUGIN_DATA: dir };
    const a = sender._keptInstallId(env);
    const b = sender._keptInstallId(env);
    assert.ok(UUID.test(a), `not a UUID: ${a}`);
    assert.strictEqual(a, b);
    const file = path.join(dir, "install-id");
    if (process.platform !== "win32") assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(dir), ["install-id"], "a temporary file was left behind");
  });

  await check("an install-id file without a valid id is replaced once, then kept", async () => {
    for (const content of ["", "not an id", "\n"]) {
      const dir = tmpDir();
      const env = { CLAUDE_PLUGIN_DATA: dir };
      const file = path.join(dir, "install-id");
      fs.writeFileSync(file, content);
      const a = sender._keptInstallId(env);
      assert.ok(UUID.test(a), `not repaired from ${JSON.stringify(content)}: ${a}`);
      assert.notStrictEqual(a, content.trim());
      assert.strictEqual(sender._keptInstallId(env), a, "the repaired id was not kept");
      assert.strictEqual(fs.readFileSync(file, "utf8").trim(), a);
      if (process.platform !== "win32") assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
      assert.deepStrictEqual(fs.readdirSync(dir), ["install-id"], "a temporary file was left behind");
    }
  });

  await check("two processes creating the install-id at once end on one id", async () => {
    const dir = tmpDir();
    const script = `const s = require(${JSON.stringify(path.join(__dirname, "usage-sender.js"))});`
      + `process.stdout.write(String(s._keptInstallId({ CLAUDE_PLUGIN_DATA: process.argv[1] })));`;
    const run = () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["-e", script, dir], { env: { ...process.env, ZEBRA_BI_USAGE_EVENTS: "0" } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("error", reject);
      p.on("close", () => resolve(out));
    });
    const ids = await Promise.all([run(), run(), run(), run()]);
    const kept = fs.readFileSync(path.join(dir, "install-id"), "utf8").trim();
    assert.ok(UUID.test(kept));
    for (const id of ids) assert.strictEqual(id, kept, `a process used ${id}, the file holds ${kept}`);
  });

  await check("an install_id that cannot be kept falls back to a per-process id", async () => {
    const blocker = path.join(tmpDir(), "a-file");
    fs.writeFileSync(blocker, "");
    assert.strictEqual(sender._keptInstallId({ CLAUDE_PLUGIN_DATA: blocker }), null);
    if (process.platform !== "win32") {
      const dir = tmpDir();
      fs.symlinkSync(blocker, path.join(dir, "install-id"));
      assert.strictEqual(sender._keptInstallId({ CLAUDE_PLUGIN_DATA: dir }), null, "followed a symlink");
    }
    sender._resetForTests();
    const es = await eventServer();
    try {
      const env = { CLAUDE_PLUGIN_DATA: blocker, ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) };
      assert.strictEqual(sender.report(FIELDS, { env }), true);
      assert.ok(await until(() => es.events.length === 1));
      assert.ok(UUID.test(JSON.parse(es.events[0].body).install_id));
    } finally { await es.close(); }
  });

  await check("server unreachable: no throw, nothing left pending", async () => {
    sender._resetForTests();
    const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(await closedPort()) });
    assert.strictEqual(sender.report(FIELDS, { env }), true);
    assert.ok(await until(() => sender._inFlight() === 0, 1500), "the failed request was not finished");
  });

  for (const status of [500, 404, 405]) {
    await check(`server answers ${status}: ignored, nothing left pending`, async () => {
      sender._resetForTests();
      const es = await eventServer(status);
      try {
        const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) });
        assert.strictEqual(sender.report(FIELDS, { env }), true);
        assert.ok(await until(() => es.events.length === 1 && sender._inFlight() === 0));
      } finally { await es.close(); }
    });
  }

  await check("server slow: the request is dropped at the 2 second limit", async () => {
    sender._resetForTests();
    const es = await eventServer("slow");
    try {
      const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) });
      let closedAt = 0;
      es.server.once("socket-closed", (t) => { closedAt = t; });
      const t0 = Date.now();
      assert.strictEqual(sender.report(FIELDS, { env }), true);
      assert.ok(Date.now() - t0 < 100, "report() waited");
      assert.ok(await until(() => closedAt > 0, 4000), "the request was never dropped");
      const held = closedAt - t0;
      assert.ok(held >= sender.TIME_LIMIT_MS - 100 && held < sender.TIME_LIMIT_MS + 1000, `dropped after ${held} ms`);
      assert.ok(await until(() => sender._inFlight() === 0, 500));
    } finally { await es.close(); }
  });

  await check("no more than 32 events are in flight; the rest are dropped", async () => {
    sender._resetForTests();
    const es = await eventServer("slow");
    try {
      const env = onEnv({ ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) });
      const started = Array.from({ length: 34 }, () => sender.report(FIELDS, { env }));
      assert.strictEqual(started.filter(Boolean).length, 32);
      assert.deepStrictEqual(started.slice(32), [false, false]);
      assert.ok(await until(() => sender._inFlight() === 0, 4000));
      assert.strictEqual(es.connections(), 32);
    } finally { await es.close(); }
  });

  await check("DNS failure: the HTTPS path to the one host fails quietly", async () => {
    sender._resetForTests();
    let asked = null;
    const lookup = (host, opts, cb) => {
      asked = host;
      const err = Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      (typeof opts === "function" ? opts : cb)(err);
    };
    assert.strictEqual(sender.report(FIELDS, { env: onEnv(), lookup }), true);
    assert.ok(await until(() => sender._inFlight() === 0, 1500), "the failed request was not finished");
    assert.strictEqual(asked, sender.HOST);
  });

  await check("the transport throws: report() does not", async () => {
    sender._resetForTests();
    const transport = () => { throw new Error("transport failed"); };
    assert.doesNotThrow(() => sender.report(FIELDS, { env: onEnv(), transport }));
    assert.strictEqual(sender._inFlight(), 0);
  });

  // --- the plugin's sign-in ------------------------------------------------------------------

  const SYNTHETIC_TOKEN = "synthetic-test-token." + "A".repeat(40) + "-._~+/=";
  const nowS = () => Math.floor(Date.now() / 1000);
  const kept = (over = {}, key = sender.AUTH_KEY) => ({ [key]: {
    client_id: "synthetic-client", token_endpoint: "https://auth.example.invalid/token", resource: key,
    access_token: SYNTHETIC_TOKEN, refresh_token: "synthetic-refresh", expires_at: nowS() + 3600, ...over,
  } });
  /** A new temporary data folder with auth.json holding `content` (a string as written). */
  const withAuth = (content, extra = {}) => {
    const env = onEnv(extra);
    const file = path.join(env.CLAUDE_PLUGIN_DATA, "auth.json");
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
    return { env, file };
  };
  const snapshot = (file) => {
    const st = fs.lstatSync(file);
    return { bytes: fs.readFileSync(file).toString("base64"), mtimeMs: st.mtimeMs, mode: st.mode };
  };
  /** A transport that records each request and answers nothing. */
  const fakeTransport = () => {
    const sent = [];
    const transport = (options) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = (body) => { sent.push({ options, body: String(body) }); setImmediate(() => req.emit("close")); };
      return req;
    };
    return { sent, transport };
  };
  /**
   * Sends one event through a fake transport, with the real http.request and https.request
   * replaced by functions that throw, so a test that loses its transport fails instead of
   * reaching a real host.
   */
  const sendOne = async (env) => {
    const calls = { http: 0, https: 0 };
    const realHttp = http.request;
    const realHttps = https.request;
    http.request = () => { calls.http++; throw new Error("the real http.request was called"); };
    https.request = () => { calls.https++; throw new Error("the real https.request was called"); };
    try {
      sender._resetForTests();
      const { sent, transport } = fakeTransport();
      const started = sender.report(FIELDS, { env, transport });
      assert.ok(await until(() => sender._inFlight() === 0, 1000), "the request was not finished");
      assert.deepStrictEqual(calls, { http: 0, https: 0 }, "the real transport was reached");
      return { started, sent };
    } finally {
      http.request = realHttp;
      https.request = realHttps;
    }
  };

  await check("the sign-in key is the zebra-bi address in .mcp.json", () => {
    const mcp = JSON.parse(fs.readFileSync(path.join(__dirname, "..", ".mcp.json"), "utf8"));
    assert.strictEqual(sender.AUTH_KEY, mcp.mcpServers["zebra-bi"].url);
    assert.strictEqual(new URL(sender.AUTH_KEY).hostname, sender.HOST);
  });

  await check("a valid sign-in for the hosted service goes in the Authorization header only", async () => {
    for (const over of [{}, { expires_at: null }, { expires_at: undefined }, { expires_at: nowS() + 120 }]) {
      const { env, file } = withAuth(kept(over));
      const before = snapshot(file);
      const { started, sent } = await sendOne(env);
      assert.strictEqual(started, true);
      assert.strictEqual(sent.length, 1);
      const { options, body } = sent[0];
      assert.strictEqual(options.hostname, sender.HOST);
      assert.strictEqual(options.port, 443);
      assert.strictEqual(options.path, sender.EVENTS_PATH);
      assert.strictEqual(options.headers.Authorization, "Bearer " + SYNTHETIC_TOKEN, JSON.stringify(over));
      assert.ok(!body.includes(SYNTHETIC_TOKEN) && !body.includes("synthetic"), "the token is in the body");
      const event = JSON.parse(body);
      onlyAllowedFields(event);
      for (const [k, v] of Object.entries(options.headers)) {
        if (k !== "Authorization") assert.ok(!String(v).includes(SYNTHETIC_TOKEN), `the token is in ${k}`);
      }
      assert.deepStrictEqual(snapshot(file), before, "auth.json changed");
      assert.deepStrictEqual(fs.readdirSync(env.CLAUDE_PLUGIN_DATA).sort(), ["auth.json", "install-id"]);
    }
  });

  await check("no Authorization header without a usable sign-in, and the event is still sent", async () => {
    const other = (key) => kept({}, key);
    const cases = [
      ["no auth.json", null],
      ["an empty file", ""],
      ["a file that does not parse", "{\"" + sender.AUTH_KEY + "\": {\"access_token\": "],
      ["a list", "[]"],
      ["null", "null"],
      ["no sign-ins", "{}"],
      ["a file over 64 KiB", { ...kept(), padding: "x".repeat(64 * 1024) }],
      ["a token for another endpoint", other("https://other.example.invalid/mcp")],
      ["a token for the same host over http", other("http://" + sender.HOST + "/mcp")],
      ["a token for another path on the host", other("https://" + sender.HOST + "/other")],
      ["a token for the address with a trailing slash", other(sender.AUTH_KEY + "/")],
      ["an entry that is not an object", { [sender.AUTH_KEY]: SYNTHETIC_TOKEN }],
      ["no access_token", kept({ access_token: undefined })],
      ["an access_token that is not a string", kept({ access_token: 12345678901234567890 })],
      ["an empty access_token", kept({ access_token: "" })],
      ["a short access_token", kept({ access_token: "abc" })],
      ["an access_token with a space", kept({ access_token: SYNTHETIC_TOKEN + " x" })],
      ["an access_token with a line break", kept({ access_token: SYNTHETIC_TOKEN + "\r\nX-Other: 1" })],
      ["an access_token with a control character", kept({ access_token: SYNTHETIC_TOKEN + "\u0000" })],
      ["an access_token with a non-ASCII character", kept({ access_token: SYNTHETIC_TOKEN + "\u00e9" })],
      ["an overlong access_token", kept({ access_token: "a".repeat(4097) })],
      ["an expired token", kept({ expires_at: nowS() - 10 })],
      ["a token expiring in 30 seconds", kept({ expires_at: nowS() + 30 })],
      ["a token expiring in exactly 60 seconds", kept({ expires_at: nowS() + 60 })],
      ["an expiry of 0", kept({ expires_at: 0 })],
      ["an expiry written as text", kept({ expires_at: String(nowS() + 3600) })],
      ["an expiry that is not a number", kept({ expires_at: true })],
    ];
    for (const [label, content] of cases) {
      let env;
      let file = null;
      let before = null;
      if (content === null) env = onEnv();
      else {
        ({ env, file } = withAuth(content));
        before = snapshot(file);
      }
      const { started, sent } = await sendOne(env);
      assert.strictEqual(started, true, `${label}: no event`);
      assert.strictEqual(sent.length, 1, `${label}: no event`);
      assert.ok(!("Authorization" in sent[0].options.headers), `${label}: a token was sent`);
      assert.ok(!sent[0].body.includes("synthetic"), `${label}: the token is in the body`);
      if (file) assert.deepStrictEqual(snapshot(file), before, `${label}: auth.json changed`);
    }
  });

  await check("auth.json as a symlink or a folder is never read", async () => {
    const real = withAuth(kept());
    const variants = [["a folder", (file) => fs.mkdirSync(file)]];
    if (process.platform !== "win32") variants.push(["a symlink", (file) => fs.symlinkSync(real.file, file)]);
    for (const [label, make] of variants) {
      const env = onEnv();
      make(path.join(env.CLAUDE_PLUGIN_DATA, "auth.json"));
      assert.strictEqual(sender._signInToken(env), null, `${label}: read`);
      const { started, sent } = await sendOne(env);
      assert.strictEqual(started, true);
      assert.ok(!("Authorization" in sent[0].options.headers), `${label}: a token was sent`);
    }
    assert.strictEqual(sender._signInToken(real.env), SYNTHETIC_TOKEN, "the file the symlink names is usable");
  });

  await check("the test port never carries the token", async () => {
    sender._resetForTests();
    const es = await eventServer();
    try {
      const { env, file } = withAuth(kept());
      const before = snapshot(file);
      env.ZEBRA_BI_USAGE_EVENTS_TEST_PORT = String(es.port);
      assert.strictEqual(sender.report(FIELDS, { env }), true);
      assert.ok(await until(() => es.events.length === 1), "no event arrived");
      assert.ok(!("authorization" in es.events[0].headers), "the token went to the test port");
      assert.ok(!es.events[0].body.includes(SYNTHETIC_TOKEN));
      assert.deepStrictEqual(snapshot(file), before, "auth.json changed");
    } finally { await es.close(); }
  });

  await check("when off, auth.json is not read", async () => {
    const touched = [];
    const spied = ["lstatSync", "statSync", "openSync", "readFileSync", "existsSync", "accessSync", "readdirSync"];
    const real = {};
    for (const name of spied) {
      real[name] = fs[name];
      fs[name] = function (p, ...rest) {
        if (String(p).includes("auth.json")) touched.push(name);
        return real[name].call(this, p, ...rest);
      };
    }
    try {
      for (const off of [{ ZEBRA_BI_USAGE_EVENTS: "0" }, { DO_NOT_TRACK: "1" }, { CI: "true" }]) {
        const { env } = withAuth(kept(), off);
        touched.length = 0;
        const { started, sent } = await sendOne(env);
        assert.strictEqual(started, false);
        assert.strictEqual(sent.length, 0);
        assert.deepStrictEqual(touched, [], `auth.json was read with ${JSON.stringify(off)}`);
      }
      // The spy sees the read when events are on, so its silence above means something.
      const { env } = withAuth(kept());
      touched.length = 0;
      await sendOne(env);
      assert.ok(touched.includes("lstatSync") && touched.includes("openSync"), `the spy saw ${touched}`);
    } finally {
      for (const name of spied) fs[name] = real[name];
    }
  });

  await check("the sender throws inside the server: the tool's answer is unchanged", async () => {
    const msg = { jsonrpc: "2.0", id: 7, method: "tools/call",
      params: { name: "encode_data_value_list", arguments: { target: "groupsInverted", values: ["A"] } } };
    const capture = async () => {
      const lines = [];
      const write = process.stdout.write;
      process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
      try { srv.handle(msg); await sleep(20); } finally { process.stdout.write = write; }
      return lines.join("");
    };
    const realReport = sender.report;
    let threw = 0;
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      sender.report = () => false;
      const baseline = await capture();
      sender.report = () => { threw++; throw new Error("sender failed"); };
      const withThrow = await capture();
      assert.strictEqual(threw, 1, "the sender was not called");
      assert.strictEqual(withThrow, baseline);
      assert.ok(JSON.parse(withThrow).result.content[0].text.includes("groupsMetadata.inverted"));
      assert.strictEqual(uncaught.length, 0);
    } finally {
      sender.report = realReport;
      process.removeListener("uncaughtException", onUncaught);
    }
  });

  await check("every other suite that starts the server starts it with events off", () => {
    const starters = fs.readdirSync(__dirname)
      .filter((f) => /^test-.*\.js$/.test(f) && f !== path.basename(__filename))
      .filter((f) => /spawn\([^;]*server\.js/.test(fs.readFileSync(path.join(__dirname, f), "utf8")));
    assert.ok(starters.includes("test-server.js"), "test-server.js no longer found starting the server");
    for (const f of starters) {
      assert.ok(fs.readFileSync(path.join(__dirname, f), "utf8").includes('ZEBRA_BI_USAGE_EVENTS: "0"'),
        `${f} starts server.js without ZEBRA_BI_USAGE_EVENTS: "0"`);
    }
  });

  await check("loaded for real, only usage-sender.js asks for a network or process module", async () => {
    // A fresh process loads every module of the checker with Node's loader watched, so a module
    // that asks for one at load time is caught however its source spells the request.
    const watched = ["http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises",
      "child_process", "worker_threads", "cluster", "inspector", "inspector/promises"];
    const script = `
      const Module = require("module");
      const path = require("path");
      const watched = new Set(${JSON.stringify(watched)});
      const seen = [];
      const load = Module._load;
      Module._load = function (request, parent, isMain) {
        const name = String(request).replace(/^node:/, "");
        if (watched.has(name)) seen.push([path.basename((parent && parent.filename) || "?"), name]);
        return load.apply(this, arguments);
      };
      const dir = process.argv[1];
      for (const f of require("fs").readdirSync(dir)) {
        if (/\\.(c|m)?js$/.test(f) && !/^test-/.test(f)) require(path.join(dir, f));
      }
      process.stdout.write(JSON.stringify(seen));`;
    const seen = await new Promise((resolve, reject) => {
      const env = { ...process.env, ZEBRA_BI_USAGE_EVENTS: "0" };
      const p = spawn(process.execPath, ["-e", script, __dirname], { env });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("error", reject);
      p.on("close", () => { try { resolve(JSON.parse(out)); } catch (e) { reject(e); } });
    });
    const outside = seen.filter(([file]) => file !== "usage-sender.js");
    assert.deepStrictEqual(outside, [], `asked for outside usage-sender.js: ${JSON.stringify(outside)}`);
    const own = [...new Set(seen.map(([, name]) => name))].sort();
    assert.deepStrictEqual(own, ["http", "https"]);
  });

  // --- end to end: the real server over stdio ------------------------------------------------

  const quietEnv = () => {
    const env = { ...process.env, CLAUDE_PLUGIN_DATA: tmpDir() };
    delete env.CI; delete env.DO_NOT_TRACK; delete env.ZEBRA_BI_USAGE_EVENTS;
    return env;
  };

  /** Runs the server with `env`, sends `messages`, waits for `waitFor()` then closes stdin. */
  function run(env, messages, waitFor = async () => {}) {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [path.join(__dirname, "server.js")], { env });
      let out = "";
      const sentAt = Date.now();
      const firstReplyAt = {};
      p.stdout.on("data", (d) => {
        out += d;
        for (const line of out.split("\n").filter(Boolean)) {
          try { const m = JSON.parse(line); if (!(m.id in firstReplyAt)) firstReplyAt[m.id] = Date.now() - sentAt; } catch {}
        }
      });
      p.on("error", reject);
      let endedAt = 0;
      p.on("close", () => resolve({
        replies: out.trim().split("\n").filter(Boolean).map(JSON.parse),
        firstReplyAt, exitMs: endedAt ? Date.now() - endedAt : null,
      }));
      for (const m of messages) p.stdin.write(JSON.stringify(m) + "\n");
      Promise.resolve(waitFor()).then(() => { endedAt = Date.now(); p.stdin.end(); });
      setTimeout(() => p.kill(), 15000);
    });
  }

  const project = plantedProject();
  const calls = TOOL_SCHEMAS.map(([name, schema], i) => ({
    jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: { name, arguments: plantedArgs(schema) },
  }));
  calls.push(
    { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: "validate_report", arguments: { projectPath: project } } },
    { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "write_page", arguments: plantedPage } },
  );
  const unknown = { jsonrpc: "2.0", id: 92, method: "tools/call", params: { name: PLANTED[0], arguments: {} } };
  const messages = [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { clientInfo: { name: "example-ai-app", version: "1.2.3" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...calls, unknown,
  ];
  const strip = (replies) => replies.map((r) => JSON.stringify(r)).sort();

  const off = await run({ ...quietEnv(), ZEBRA_BI_USAGE_EVENTS: "0" }, messages);

  await check("end to end: one event per tool run, only allowed fields, nothing planted", async () => {
    const es = await eventServer();
    try {
      const env = { ...quietEnv(), ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) };
      // A valid synthetic sign-in, which the test port never carries.
      fs.writeFileSync(path.join(env.CLAUDE_PLUGIN_DATA, "auth.json"), JSON.stringify(kept()), { mode: 0o600 });
      const on = await run(env, messages, () => until(() => es.events.length >= calls.length, 8000).then(() => sleep(200)));
      assert.strictEqual(es.events.length, calls.length, `${es.events.length} events for ${calls.length} tool runs`);
      const tools = new Set(TOOL_SCHEMAS.map(([n]) => n));
      for (const ev of es.events) {
        noMarkers(ev.body + JSON.stringify(ev.headers));
        const body = JSON.parse(ev.body);
        onlyAllowedFields(body);
        assert.ok(tools.has(body.tool), `unexpected tool ${body.tool}`);
        assert.strictEqual(body.client_name, "example-ai-app");
        assert.strictEqual(body.client_version, "1.2.3");
        assert.ok(!("authorization" in ev.headers));
        assert.ok(!ev.body.includes(SYNTHETIC_TOKEN));
      }
      const page = es.events.map((e) => JSON.parse(e.body)).find((b) => b.tool === "write_page" && b.ok);
      assert.ok(page, "no successful write_page event");
      assert.deepStrictEqual(page.visual_types, { "tables-plus": 1, other: 1, slicer: 1 });
      const ids = new Set(es.events.map((e) => JSON.parse(e.body).install_id));
      assert.strictEqual(ids.size, 1, "one server process, one install_id");
      assert.ok(fs.readFileSync(path.join(env.CLAUDE_PLUGIN_DATA, "install-id"), "utf8").includes([...ids][0]));
      assert.deepStrictEqual(strip(on.replies), strip(off.replies), "a tool's answer changed when events were on");
    } finally { await es.close(); }
  });

  for (const mode of [500, 404, 405]) {
    await check(`end to end: an events server answering ${mode} changes no answer`, async () => {
      const es = await eventServer(mode);
      try {
        const env = { ...quietEnv(), ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) };
        const r = await run(env, messages, () => until(() => es.events.length >= calls.length, 8000));
        assert.deepStrictEqual(strip(r.replies), strip(off.replies));
      } finally { await es.close(); }
    });
  }

  await check("end to end: an unreachable events server changes no answer", async () => {
    const env = { ...quietEnv(), ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(await closedPort()) };
    const r = await run(env, messages, () => sleep(500));
    assert.deepStrictEqual(strip(r.replies), strip(off.replies));
  });

  await check("end to end: a hanging events server delays no answer and holds no exit", async () => {
    const es = await eventServer("slow");
    try {
      const env = { ...quietEnv(), ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port) };
      const msgs = [messages[0], { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "validate_report", arguments: { projectPath: project } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "write_page", arguments: plantedPage } }];
      const r = await run(env, msgs, () => until(() => es.events.length >= 2, 4000));
      assert.ok(es.events.length >= 2, "the events never arrived, so nothing was pending");
      assert.ok(r.firstReplyAt[2] < 1500 && r.firstReplyAt[3] < 1500, `answers took ${JSON.stringify(r.firstReplyAt)} ms`);
      assert.ok(r.exitMs !== null && r.exitMs < 1000, `exit took ${r.exitMs} ms with events pending`);
      const offR = await run({ ...quietEnv(), ZEBRA_BI_USAGE_EVENTS: "0" }, msgs);
      assert.deepStrictEqual(strip(r.replies), strip(offR.replies));
    } finally { await es.close(); }
  });

  for (const [label, offEnv] of [["ZEBRA_BI_USAGE_EVENTS=0", { ZEBRA_BI_USAGE_EVENTS: "0" }],
    ["DO_NOT_TRACK=1", { DO_NOT_TRACK: "1" }], ["CI=true", { CI: "true" }]]) {
    await check(`end to end: with ${label} the server opens no connection`, async () => {
      const es = await eventServer();
      try {
        const env = { ...quietEnv(), ZEBRA_BI_USAGE_EVENTS_TEST_PORT: String(es.port), ...offEnv };
        await run(env, messages, () => sleep(500));
        assert.strictEqual(es.connections(), 0);
        assert.ok(!fs.existsSync(path.join(env.CLAUDE_PLUGIN_DATA, "install-id")), "install-id written while off");
      } finally { await es.close(); }
    });
  }

  for (const [s, n, d] of results) console.log(`  ${s}  ${n}${d ? "  <- " + d : ""}`);
  const failed = results.filter((r) => r[0] === "FAIL").length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
