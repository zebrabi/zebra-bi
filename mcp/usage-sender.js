// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * The usage event sender: the one file in mcp/ that opens a network connection.
 *
 * After a tool of this server finishes, server.js hands report() the tool name, whether it
 * succeeded, how long it took and the counts from usage-payload.js. report() posts one small JSON
 * event to the Zebra BI MCP service and returns at once:
 *
 *   POST https://mcp.zebrabi.com/mcp/plugin-events
 *
 * - One host, fixed here. .github/scripts/check-checker-offline.js fails when this file holds a
 *   string not on its list (so a second host fails) or sets its host anywhere else, and when any
 *   other file in mcp/ loads a network module. A new string here is added to that list too.
 * - Never waited for. The request runs after the tool's answer is written, has a 2 second limit,
 *   is not retried, is never written to disk, and every failure and every response is ignored.
 *   At most 32 are open at once; an event beyond that is dropped. Socket and timer are unref'd,
 *   so a pending event does not keep the process running (a DNS lookup in progress still does,
 *   until the lookup ends).
 * - No sign-in. The event carries no token: this file never reads the story scripts' sign-in files.
 * - Off when ZEBRA_BI_USAGE_EVENTS is 0, false, off or no, when DO_NOT_TRACK is set, and when CI is
 *   set. When off, nothing is sent, no connection is opened and no file is written.
 * - install_id is a random UUID kept in `install-id` in $CLAUDE_PLUGIN_DATA, or in
 *   ~/.cache/zebra-bi when that is not set (the folder the story scripts use). When it cannot be
 *   read or written, a random id for this process is used instead. It is never derived from the
 *   machine, the user or the project.
 *
 * ZEBRA_BI_USAGE_EVENTS_TEST_PORT is for the test suites only: it sends the event to that port on
 * 127.0.0.1 over plain HTTP instead. It cannot name another host.
 */

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { buildPayload } = require("./usage-payload.js");

const HOST = "mcp.zebrabi.com";
const LOOPBACK = "127.0.0.1";
const EVENTS_PATH = "/mcp/plugin-events";
const TIME_LIMIT_MS = 2000;
const MAX_IN_FLIGHT = 32;
const ID_FILE = "install-id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// --- the off switches --------------------------------------------------------------------------

const setting = (env, name) => String((env && env[name]) || "").trim().toLowerCase();
const isSet = (value) => value !== "" && value !== "0" && value !== "false";

/** False when any off switch is set. Read on every call, so a changed setting applies at once. */
function usageEventsEnabled(env = process.env) {
  if (["0", "false", "off", "no"].includes(setting(env, "ZEBRA_BI_USAGE_EVENTS"))) return false;
  if (isSet(setting(env, "DO_NOT_TRACK"))) return false;
  if (isSet(setting(env, "CI"))) return false;
  return true;
}

function testPort(env) {
  const raw = setting(env, "ZEBRA_BI_USAGE_EVENTS_TEST_PORT");
  const port = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : 0;
  return port > 0 && port < 65536 ? port : 0;
}

// --- install id and plugin version -------------------------------------------------------------

function stateDir(env) {
  return (env && env.CLAUDE_PLUGIN_DATA) || path.join(os.homedir(), ".cache", "zebra-bi");
}

/**
 * What is in the id file: { id } when it holds a valid id, "missing", "invalid" for a regular file
 * without a valid id (an empty file, for example), or "unusable" for anything else.
 */
function readIdFile(file) {
  try {
    // lstat, so a symlink planted in its place is never followed.
    if (!fs.lstatSync(file).isFile()) return "unusable";
    const text = fs.readFileSync(file, "utf8").trim();
    return UUID.test(text) ? { id: text } : "invalid";
  } catch (err) {
    return err && err.code === "ENOENT" ? "missing" : "unusable";
  }
}

/**
 * The kept id, or a new one; null when the file cannot be used. A new id is written whole to a
 * temporary file (mode 0600) and then put in place, so the id file never holds half an id. A
 * missing file is created with a hard link, which fails when another process created it first;
 * that process's id is then read and used. A regular file without a valid id is replaced once.
 */
function keptInstallId(env) {
  let tmp = null;
  try {
    const dir = stateDir(env);
    const file = path.join(dir, ID_FILE);
    const found = readIdFile(file);
    if (found.id) return found.id;
    if (found === "unusable") return null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    tmp = path.join(dir, `${ID_FILE}.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmp, id + "\n", { flag: "wx", mode: 0o600 });
    if (found === "invalid") {
      fs.renameSync(tmp, file);
      tmp = null;
      return id;
    }
    try {
      fs.linkSync(tmp, file);
      return id;
    } catch (err) {
      if (err && err.code === "EEXIST") return readIdFile(file).id || null;
      // A file system without hard links: put the file in place by renaming it instead.
      if (readIdFile(file) !== "missing") return null;
      fs.renameSync(tmp, file);
      tmp = null;
      return id;
    }
  } catch {
    return null;
  } finally {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* ignored */ }
  }
}

let installIdCache = null;
function installId(env) {
  if (!installIdCache) installIdCache = keptInstallId(env) || crypto.randomUUID();
  return installIdCache;
}

let versionCache;
/** The plugin version from .claude-plugin/plugin.json; null when it cannot be read. */
function pluginVersion() {
  if (versionCache === undefined) {
    try {
      const manifest = path.join(__dirname, "..", ".claude-plugin", "plugin.json");
      const version = JSON.parse(fs.readFileSync(manifest, "utf8")).version;
      versionCache = typeof version === "string" ? version : null;
    } catch {
      versionCache = null;
    }
  }
  return versionCache;
}

// --- sending -----------------------------------------------------------------------------------

let inFlight = 0;

function post(body, version, env, opts) {
  const port = testPort(env);
  const options = {
    method: "POST",
    hostname: port ? LOOPBACK : HOST,
    port: port || 443,
    path: EVENTS_PATH,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body, "utf8"),
      "User-Agent": `zebra-bi-plugin/${version}`,
    },
    agent: false,
  };
  if (opts.lookup) options.lookup = opts.lookup;
  const request = opts.transport || (port ? http.request : https.request);

  let finished = false;
  let timer = null;
  const finish = () => {
    if (finished) return;
    finished = true;
    inFlight--;
    if (timer) clearTimeout(timer);
  };

  inFlight++;
  let req;
  try {
    req = request(options, (res) => {
      res.on("error", finish);
      res.on("end", finish);
      res.on("close", finish);
      res.resume();
    });
  } catch {
    finish();
    return;
  }
  timer = setTimeout(() => {
    try { req.destroy(); } catch { /* ignored */ }
    finish();
  }, TIME_LIMIT_MS);
  if (typeof timer.unref === "function") timer.unref();
  req.on("error", finish);
  req.on("close", finish);
  req.on("socket", (socket) => { if (socket && typeof socket.unref === "function") socket.unref(); });
  req.end(body);
}

/**
 * Send one usage event for a finished tool, without waiting. `fields` is
 * { tool, ok, durationMs, counts?, visualTypes?, ruleIds?, clientName?, clientVersion? }.
 * Returns true when a request was started. Never throws.
 *
 * `opts` exists for the tests and server.js passes none: `env` replaces process.env, `transport`
 * replaces http.request or https.request, `lookup` replaces the DNS lookup, `pluginVersion`
 * replaces the version read from the manifest.
 */
function report(fields, opts = {}) {
  try {
    const env = opts.env || process.env;
    if (!usageEventsEnabled(env)) return false;
    if (inFlight >= MAX_IN_FLIGHT) return false;
    const version = opts.pluginVersion !== undefined ? opts.pluginVersion : pluginVersion();
    if (!version) return false;
    const payload = buildPayload({ ...fields, installId: installId(env), pluginVersion: version });
    if (!payload) return false;
    post(JSON.stringify(payload), version, env, opts);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  report, usageEventsEnabled,
  // For the tests.
  _keptInstallId: keptInstallId, _inFlight: () => inFlight,
  _resetForTests: () => { installIdCache = null; versionCache = undefined; },
  HOST, EVENTS_PATH, TIME_LIMIT_MS,
};
