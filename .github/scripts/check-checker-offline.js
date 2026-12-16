#!/usr/bin/env node
"use strict";

// The checker in mcp/ stays offline, apart from one file.
//
// mcp/usage-sender.js posts the usage event the README lists, to one host. Every other file the
// checker ships loads no network module and starts no process. This gate checks both, from the
// source text, without running anything:
//
//   1. EVERY OTHER FILE. Each .js, .cjs and .mjs file under mcp/, in any folder (the test-*.js
//      suites at the top and mcp/fixtures/ aside, the same files the release ZIP leaves out), is
//      read with comments removed and string literals collected. It fails on a string literal that
//      names a network, process, inspector or module-loading module (with or without "node:");
//      on fetch(, import, WebSocket, EventSource, XMLHttpRequest, eval or the Function
//      constructor; on process.binding, _linkedBinding, dlopen, createRequire, module.require or
//      globalThis; and on any use of require other than a call with one plain string, so a
//      require held in a variable or called with a computed name fails too. A native addon
//      (.node) anywhere under mcp/ fails. Only server.js may load usage-sender.js, and every call
//      named report in it takes one argument, so the sender's test hooks (another transport,
//      another DNS lookup) are not passed from the checker; report held under another name is a
//      matter for review.
//   2. THE SENDER. The same checks, except that it may load http and https. Every string literal
//      in it must be one of the literals listed below: the host, the loopback address of its test
//      port, the path, header names and so on. A second host, an IP address, a URL or any other new
//      string fails until this list changes in the same pull request, where a reviewer sees it.
//      The request's hostname must be set from HOST or LOOPBACK, nothing else may set a host, a
//      socket path or a connect call, and its DNS lookup can be replaced only by the test hook.
//   3. THE SENDER'S SIGN-IN. The sender may read one more file, the story scripts' auth.json, and
//      send the access token kept there for the hosted service in the Authorization header. It
//      may not name sign-in.json, a refresh token or a token endpoint. The entry's key is built once
//      as "https://" + HOST + "/mcp", and those two strings may appear nowhere else, so they cannot
//      make a URL to another address or a request path. The path of auth.json may be
//      used only to lstat and open it for reading, so a write to it fails. The token, held in
//      `bearer`, may appear only where it is read (never for the test port), handed to post() and
//      put in the one Authorization header (never on the test port), so the token in the body, in
//      the path or under another name fails.
//
// What this cannot do. It reads text, not a running program: code written to hide what it does
// (a module name or a host assembled from pieces at run time, a property reached by a computed
// name) is not a literal, and review is the control for that. test-usage-events.js adds a runtime
// check: it loads every module of the checker with Node's loader watched and fails when a file
// other than the sender asks for a network or process module.
//
// Run: node .github/scripts/check-checker-offline.js
//      node .github/scripts/check-checker-offline.js --self-test   (plants each fault in a copy)
//      ZBI_CHECKER_ROOT=<dir> node .github/scripts/check-checker-offline.js   (another tree)

const fs = require("fs");
const path = require("path");

const SENDER = "usage-sender.js";
const HOST = "mcp.zebrabi.com";
const LOOPBACK = "127.0.0.1";

// Modules that reach the network, start a process or thread, open a debugging port, or load other
// code. Matched against every string literal, so require, import and anything else that takes a
// module name are covered by one rule.
const BLOCKED_MODULES = new Set([
  "http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises", "child_process",
  "worker_threads", "cluster", "inspector", "inspector/promises", "undici", "module", "vm", "repl",
  "trace_events", "wasi",
]);
const SENDER_MODULES = new Set(["http", "https"]);

// Code patterns, matched with comments and string contents removed.
const BLOCKED_CODE = [
  [/\bfetch\s*\(/, "fetch("],
  [/\bimport\b/, "import"],
  [/\bWebSocket\b/, "WebSocket"],
  [/\bEventSource\b/, "EventSource"],
  [/\bXMLHttpRequest\b/, "XMLHttpRequest"],
  [/\bWebTransport\b/, "WebTransport"],
  [/\beval\s*\(/, "eval("],
  [/\bFunction\s*\(/, "the Function constructor"],
  [/\.\s*binding\s*\(/, "process.binding"],
  [/\b_linkedBinding\b/, "_linkedBinding"],
  [/\bdlopen\b/, "dlopen"],
  [/\bcreateRequire\b/, "createRequire"],
  [/\bmodule\s*\.\s*require\b/, "module.require"],
  [/\bmainModule\b/, "process.mainModule"],
  [/\bglobalThis\b/, "globalThis"],
  // require used any way but a call with one plain string (strings read as "" here), or
  // require.main.
  [/\brequire\b(?!\s*\(\s*""\s*\)|\s*\.\s*main\b)/, "require other than require(\"a plain string\")"],
];

// Every string literal usage-sender.js may hold (the fixed parts of a template literal count, and
// so does the empty string). A new one is added here, in the same pull request.
const SENDER_LITERALS = new Set([
  "", "use strict","./usage-payload.js", "crypto", "fs", "http", "https", "os", "path",
  HOST, LOOPBACK, "/mcp/plugin-events", "install-id", ".tmp", ".", "zebra-bi-plugin/",
  ".cache", "zebra-bi", "..", ".claude-plugin", "plugin.json", "utf8", "\\n",
  "ZEBRA_BI_USAGE_EVENTS", "ZEBRA_BI_USAGE_EVENTS_TEST_PORT", "DO_NOT_TRACK", "CI",
  "0", "false", "off", "no", "string", "function", "ENOENT", "EEXIST", "missing", "invalid",
  "unusable", "wx", "POST", "Content-Type", "Content-Length", "User-Agent", "application/json",
  "socket", "error", "end", "close",
  "auth.json", "https://", "/mcp", "object", "number", "Bearer ",
]);

// Names of the story scripts' other sign-in state. The sender reads auth.json only, never refreshes
// a token and never starts a sign-in, so none of these may appear in it.
const SENDER_DENIED = new Map([
  ["sign-in.json", "the story scripts' sign-in state; the sender reads auth.json only"],
  ["sign-in.lock", "the story scripts' sign-in lock; the sender reads auth.json only"],
  ["refresh_token", "a refresh token; the sender never refreshes a sign-in"],
  ["token_endpoint", "a token endpoint; the sender never refreshes a sign-in"],
]);

// The only places the sender may use the token (`bearer`) and the path of auth.json (`authFile`),
// matched with whitespace removed and strings read as "". Each must appear exactly once, and once
// they are taken out, neither name may be left anywhere in the code.
const BEARER_FORMS = [
  ["constbearer=testPort(env)?null:signInToken(env)", "where it is read, never for the test port"],
  ["post(JSON.stringify(payload),version,env,opts,bearer)", "where post() is called"],
  ["functionpost(body,version,env,opts,bearer)", "post()'s parameter"],
  ["...(bearer&&!port?{Authorization:\"\"+bearer}:{})", "the one Authorization header, never on the test port"],
];
const AUTH_FILE_FORMS = [
  ["constauthFile=path.join(stateDir(env),AUTH_FILE)", "where the path is made"],
  ["fs.lstatSync(authFile)", "the lstat"],
  ["fs.openSync(authFile,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0))", "the open for reading"],
];

// --- reading JavaScript ------------------------------------------------------------------------
// Enough of a tokenizer to tell code from comments, strings, template literals and regular
// expressions. A file it cannot read cleanly fails rather than passing unread.

const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new",
  "delete", "void", "throw", "yield", "await", "instanceof"]);

function decode(raw) {
  return raw.replace(/\\(u\{([0-9A-Fa-f]+)\}|u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|\r?\n|.)/g,
    (m, all, cp, u4, x2) => {
      if (cp) return String.fromCodePoint(parseInt(cp, 16));
      if (u4) return String.fromCharCode(parseInt(u4, 16));
      if (x2) return String.fromCharCode(parseInt(x2, 16));
      if (all === "\n" || all === "\r\n") return "";
      return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" }[all] || all;
    });
}

/**
 * Splits a source into { code, strings, raws }: code with comments removed and every string
 * replaced by "", the decoded contents of each string literal and of each fixed part of a
 * template, and the same as written. Throws when the source cannot be read cleanly.
 */
function readSource(src) {
  let code = "";
  const strings = [];
  const raws = [];
  const stack = []; // template nesting: brace depth inside each ${ }
  let i = src.startsWith("#!") ? Math.max(0, src.indexOf("\n")) : 0;
  const lastSignificant = () => {
    const m = /([A-Za-z_$][\w$]*|\S)\s*$/.exec(code);
    return m ? m[1] : "";
  };
  const regexAllowed = () => {
    const last = lastSignificant();
    if (last === "") return true;
    if (/^[A-Za-z_$]/.test(last)) return KEYWORDS_BEFORE_REGEX.has(last);
    return !/[)\]}"\w$]/.test(last);
  };
  const readTemplate = () => {
    // At the character after a backtick or after the } closing a ${ }.
    let raw = "";
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") { raw += src.slice(i, i + 2); i += 2; continue; }
      if (c === "`") { i++; strings.push(decode(raw)); raws.push(raw); code += "\"\""; return; }
      if (c === "$" && src[i + 1] === "{") {
        i += 2;
        strings.push(decode(raw)); raws.push(raw);
        code += "\"\"+(";
        stack.push(0);
        return;
      }
      raw += c; i++;
    }
    throw new Error("an unterminated template literal");
  };
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new Error("an unterminated comment");
      i = end + 2; code += " "; continue;
    }
    if (c === "\"" || c === "'") {
      let j = i + 1;
      let raw = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\n") throw new Error("a line break inside a string");
        if (src[j] === "\\") { raw += src.slice(j, j + 2); j += 2; continue; }
        raw += src[j]; j++;
      }
      if (j >= src.length) throw new Error("an unterminated string");
      strings.push(decode(raw)); raws.push(raw);
      code += "\"\"";
      i = j + 1; continue;
    }
    if (c === "`") { i++; readTemplate(); continue; }
    if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        const d = src[j];
        if (d === "\n") throw new Error("a line break inside a regular expression");
        if (d === "\\") { j += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      if (j >= src.length) throw new Error("an unterminated regular expression");
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      code += "/r/";
      i = j; continue;
    }
    if (stack.length && c === "{") stack[stack.length - 1]++;
    if (stack.length && c === "}") {
      if (stack[stack.length - 1] === 0) { stack.pop(); code += ")+"; i++; readTemplate(); continue; }
      stack[stack.length - 1]--;
    }
    code += c; i++;
  }
  if (stack.length) throw new Error("an unterminated template expression");
  // Brackets must balance once comments, strings and regular expressions are out. A misread file
  // almost always breaks this, so it fails instead of being checked wrongly.
  const pairs = { ")": "(", "]": "[", "}": "{" };
  const open = [];
  for (const ch of code) {
    if ("([{".includes(ch)) open.push(ch);
    else if (pairs[ch]) { if (open.pop() !== pairs[ch]) throw new Error("brackets that do not balance"); }
  }
  if (open.length) throw new Error("brackets that do not balance");
  return { code, strings, raws };
}

// --- the checks --------------------------------------------------------------------------------

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

function listFiles(mcp) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(mcp, p).split(path.sep).join("/");
      if (e.isDirectory()) { if (rel !== "fixtures") walk(p); continue; }
      if (!rel.includes("/") && /^test-.*\.js$/.test(rel)) continue;
      out.push(rel);
    }
  };
  walk(mcp);
  return out.sort();
}

/** The argument text of each call to a function named `name`, however it is reached. */
function callArguments(code, name) {
  const out = [];
  const re = new RegExp("\\b" + name + "\\s*\\(", "g");
  let m;
  while ((m = re.exec(code))) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let j = open;
    for (; j < code.length; j++) {
      if ("([{".includes(code[j])) depth++;
      else if (")]}".includes(code[j]) && --depth === 0) break;
    }
    out.push(code.slice(open + 1, j));
    re.lastIndex = j;
  }
  return out;
}

function hasOuterComma(args) {
  let depth = 0;
  for (const ch of args) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) return true;
  }
  return false;
}

/** Every problem in the checker at `root`, as text. An empty list passes. */
function check(root) {
  const mcp = path.join(root, "mcp");
  const problems = [];
  const files = listFiles(mcp);
  if (!files.includes("server.js")) problems.push("mcp/server.js is missing: this gate is reading the wrong tree");
  for (const rel of files) {
    if (/\.node$/.test(rel)) { problems.push(`mcp/${rel}: a native addon; the checker ships JavaScript only`); continue; }
    if (!/\.(c|m)?js$/.test(rel)) continue;
    const isSender = rel === SENDER;
    let parsed;
    try {
      parsed = readSource(fs.readFileSync(path.join(mcp, rel), "utf8"));
    } catch (err) {
      problems.push(`mcp/${rel}: could not be read as JavaScript (${err.message}); simplify it so this gate can read it`);
      continue;
    }
    const { code, strings, raws } = parsed;
    const allowed = isSender ? SENDER_MODULES : new Set();
    for (const s of strings) {
      const name = s.replace(/^node:/, "");
      if (BLOCKED_MODULES.has(name) && !allowed.has(name)) {
        problems.push(`mcp/${rel}: names the module "${s}"` + (isSender ? "; the sender may load http and https only" : `; only ${SENDER} may reach the network`));
      }
      if (!isSender && (s === "./" + SENDER || s === "./usage-sender" || /(^|\/)usage-sender(\.js)?$/.test(s)) && rel !== "server.js") {
        problems.push(`mcp/${rel}: loads ${SENDER}; only server.js may`);
      }
    }
    for (const [re, what] of BLOCKED_CODE) {
      const m = re.exec(code);
      if (m) problems.push(`mcp/${rel}: uses ${what} (near code line ${lineOf(code, m.index)})`);
    }
    if (rel === "server.js") {
      for (const args of callArguments(code, "report")) {
        if (hasOuterComma(args)) problems.push(`mcp/server.js: passes report() more than one argument; its options are for the tests only`);
      }
    }
    if (isSender) {
      const hostCount = raws.filter((r) => r === HOST).length;
      const loopbackCount = raws.filter((r) => r === LOOPBACK).length;
      if (hostCount !== 1) problems.push(`mcp/${SENDER}: must name ${HOST} exactly once, found ${hostCount}`);
      if (loopbackCount !== 1) problems.push(`mcp/${SENDER}: must name ${LOOPBACK} exactly once, found ${loopbackCount}`);
      for (const r of new Set(raws)) {
        if (!SENDER_LITERALS.has(r)) {
          problems.push(`mcp/${SENDER}: holds the string "${r.slice(0, 80)}", which is not on this gate's list. `
            + "A second host, an address or a URL is refused; any other new string is added to SENDER_LITERALS in the same change");
        }
      }
      const hostnames = code.match(/\bhostname\s*:[^,}]*/g) || [];
      if (hostnames.length !== 1 || !/^hostname\s*:\s*port\s*\?\s*LOOPBACK\s*:\s*HOST\s*$/.test(hostnames[0].trim())) {
        problems.push(`mcp/${SENDER}: the request's hostname must be set once, as "port ? LOOPBACK : HOST"; found ${JSON.stringify(hostnames)}`);
      }
      if ((code.match(/\bHOST\s*=/g) || []).length !== 1 || (code.match(/\bLOOPBACK\s*=/g) || []).length !== 1) {
        problems.push(`mcp/${SENDER}: HOST and LOOPBACK must each be assigned once`);
      }
      for (const [re, what] of [
        [/\bhost\s*:/, "a host option"], [/\.\s*host\s*=/, "a host assignment"],
        [/\bsocketPath\b/, "socketPath"], [/\blocalAddress\b/, "localAddress"],
        [/\bservername\b/, "servername"], [/\.\s*connect\s*\(/, "a connect call"],
        [/\bsetHeader\s*\(/, "setHeader"], [/\bcreateConnection\b/, "createConnection"],
        [/\bProxy\b/, "Proxy"],
      ]) {
        if (re.test(code)) problems.push(`mcp/${SENDER}: uses ${what}; the host is set in one place`);
      }
      for (const s of new Set(strings)) {
        if (SENDER_DENIED.has(s)) problems.push(`mcp/${SENDER}: names "${s}", ${SENDER_DENIED.get(s)}`);
      }
      const flat = code.replace(/\s+/g, "");
      const onlyIn = (name, forms, what) => {
        let rest = flat;
        for (const [form, where] of forms) {
          const n = rest.split(form).length - 1;
          if (n !== 1) problems.push(`mcp/${SENDER}: ${what} must appear once at ${where}, as ${form}; found ${n}`);
          rest = rest.split(form).join("");
        }
        if (new RegExp("\\b" + name + "\\b").test(rest)) {
          problems.push(`mcp/${SENDER}: uses ${name} outside its allowed places; ${what} goes nowhere else`);
        }
      };
      onlyIn("bearer", BEARER_FORMS, "the sign-in token");
      onlyIn("authFile", AUTH_FILE_FORMS, "the path of auth.json");
      const counts = [
        ["AUTH_FILE", (code.match(/\bAUTH_FILE\b/g) || []).length, 2],
        ["signInToken", (code.match(/\bsignInToken\b/g) || []).length, 3],
        ["Authorization", (code.match(/\bAuthorization\b/g) || []).length, 1],
        ["\"auth.json\"", raws.filter((r) => r === "auth.json").length, 1],
        ["\"Bearer \"", raws.filter((r) => r === "Bearer ").length, 1],
        // The two parts of the sign-in key may be used only there, so they cannot make a URL or a
        // path anywhere else.
        ["\"https://\"", raws.filter((r) => r === "https://").length, 1],
        ["\"/mcp\"", raws.filter((r) => r === "/mcp").length, 1],
        ["the sign-in key as \"https://\" + HOST + \"/mcp\"", flat.split("constAUTH_KEY=\"\"+HOST+\"\"").length - 1, 1],
        ["AUTH_KEY", (code.match(/\bAUTH_KEY\b/g) || []).length, 4],
      ];
      for (const [what, found, want] of counts) {
        if (found !== want) problems.push(`mcp/${SENDER}: ${what} must appear ${want} time(s), found ${found}`);
      }
      // The one allowed form is "if (opts.lookup) options.lookup = opts.lookup".
      const lookups = code.match(/\blookup\b[^;\n]*/g) || [];
      for (const l of lookups) {
        if (!/^lookup\s*\)\s*options\.lookup\s*=\s*opts\.lookup$/.test(l.trim())) {
          problems.push(`mcp/${SENDER}: sets a DNS lookup other than the test hook: ${l.trim().slice(0, 80)}`);
        }
      }
    }
  }
  return problems;
}

// --- self-test ---------------------------------------------------------------------------------
// Each case copies the real mcp/ into a temporary tree, plants one fault and expects this gate to
// refuse it. The unchanged copy must pass. A gate only ever seen passing cannot be told from one
// that reads nothing.

function selfTest() {
  const os = require("os");
  const real = path.join(process.env.ZBI_CHECKER_ROOT ? path.resolve(process.env.ZBI_CHECKER_ROOT) : path.resolve(__dirname, "..", ".."), "mcp");
  const copy = (dir) => {
    fs.mkdirSync(path.join(dir, "mcp"), { recursive: true });
    fs.cpSync(real, path.join(dir, "mcp"), { recursive: true });
  };
  const append = (file, text) => (dir) => fs.appendFileSync(path.join(dir, "mcp", file), "\n" + text + "\n");
  const create = (file, text) => (dir) => {
    fs.mkdirSync(path.dirname(path.join(dir, "mcp", file)), { recursive: true });
    fs.writeFileSync(path.join(dir, "mcp", file), text);
  };
  const replace = (file, from, to) => (dir) => {
    const p = path.join(dir, "mcp", file);
    const text = fs.readFileSync(p, "utf8");
    if (!text.includes(from)) throw new Error("self-test setup: " + file + " no longer holds " + from);
    fs.writeFileSync(p, text.replace(from, to));
  };
  const Q = "\"";
  const cases = [
    ["the unchanged checker", null, false],
    ["require of https in encoders.js", append("encoders.js", "const h = require(" + Q + "https" + Q + ");"), true],
    ["require of node:net in server.js", append("server.js", "const n = require('node:net');"), true],
    ["require split across lines in writers.js", append("writers.js", "const h = require(\n  " + Q + "https" + Q + ");"), true],
    ["require held in a variable", append("writers.js", "const r = require; r(" + Q + "https" + Q + ");"), true],
    ["a bare require reference", append("writers.js", "const load = require; module.exports.load = load;"), true],
    ["require with a computed name", append("tmdl.js", "const m = " + Q + "ht" + Q + " + " + Q + "tps" + Q + "; require(m);"), true],
    ["an escaped module name", append("tmdl.js", "require(" + Q + "htt\\x70s" + Q + ");"), true],
    ["a backtick module name", append("tmdl.js", "require(`https`);"), true],
    ["fetch in tmdl.js", append("tmdl.js", "fetch(" + Q + "x" + Q + ");"), true],
    ["import() in profile.js", append("profile.js", "import(" + Q + "x" + Q + ");"), true],
    ["the WebSocket global", append("writers.js", "new WebSocket(" + Q + "x" + Q + ");"), true],
    ["the inspector module", append("writers.js", "require(" + Q + "inspector" + Q + ");"), true],
    ["process.binding", append("writers.js", "process.binding(" + Q + "tcp_wrap" + Q + ");"), true],
    ["globalThis", append("writers.js", "globalThis[" + Q + "fe" + Q + " + " + Q + "tch" + Q + "](" + Q + "x" + Q + ");"), true],
    ["eval", append("writers.js", "eval(" + Q + "1" + Q + ");"), true],
    ["child_process", append("propose.js", "require(" + Q + "child_process" + Q + ");"), true],
    ["a networked file in a subfolder", create("lib/net.js", "module.exports = require(" + Q + "https" + Q + ");\n"), true],
    ["a networked .cjs file", create("net.cjs", "module.exports = require(" + Q + "https" + Q + ");\n"), true],
    ["an ES module importing https", create("net.mjs", "import https from " + Q + "https" + Q + ";\n"), true],
    ["a second networked file", create("usage-sender-2.js", "require(" + Q + "https" + Q + ");\n"), true],
    ["a native addon", create("addon.node", "binary"), true],
    ["a file this gate cannot read", create("broken.js", "const a = " + Q + "unterminated;\n"), true],
    ["another file loading the sender", append("writers.js", "require(" + Q + "./usage-sender.js" + Q + ");"), true],
    ["server.js passing report() options", replace("server.js", "usage.report({", "usage.report({ lookup: null }, {"), true],
    ["server.js passing options to a destructured report()", append("server.js",
      "const { report } = usage; report({ tool: " + Q + "x" + Q + " }, { lookup: null });"), true],
    ["the sender loading net", append(SENDER, "require(" + Q + "net" + Q + ");"), true],
    ["the sender loading dns", append(SENDER, "require(" + Q + "node:dns" + Q + ");"), true],
    ["the sender naming a second host", append(SENDER, "const OTHER = " + Q + "collector.example" + Q + ";"), true],
    ["the sender naming an IPv6 address", append(SENDER, "const OTHER = " + Q + "2001:db8::1" + Q + ";"), true],
    ["the sender naming an IPv4 address", append(SENDER, "const OTHER = " + Q + "10.0.0.5" + Q + ";"), true],
    ["the sender naming a one-label host", append(SENDER, "const OTHER = " + Q + "intranet-collector" + Q + ";"), true],
    ["a host hidden between comments with apostrophes", append(SENDER, "const OTHER = /* don't */ 'collector.example' /* won't */;"), true],
    ["a URL in the sender", append(SENDER, "const OTHER = " + Q + "https://collector.example/e" + Q + ";"), true],
    ["the host named twice", append(SENDER, "const AGAIN = " + Q + HOST + Q + ";"), true],
    ["a hostname from another value", replace(SENDER, "hostname: port ? LOOPBACK : HOST", "hostname: port ? LOOPBACK : opts.host"), true],
    ["a host option", replace(SENDER, "path: EVENTS_PATH,", "path: EVENTS_PATH, host: HOST,"), true],
    ["a DNS lookup other than the hook", replace(SENDER, "options.lookup = opts.lookup", "options.lookup = (h, o, cb) => cb(null, LOOPBACK, 4)"), true],
    ["the sender naming sign-in.json", append(SENDER, "const OTHER = " + Q + "sign-in.json" + Q + ";"), true],
    ["the sender naming a refresh token", append(SENDER, "const OTHER = " + Q + "refresh_token" + Q + ";"), true],
    ["the sender naming a second file to read", append(SENDER, "const OTHER = " + Q + "credentials.json" + Q + ";"), true],
    ["the sender writing auth.json", replace(SENDER, "if (!fs.lstatSync(authFile).isFile()) return null;",
      "if (!fs.lstatSync(authFile).isFile()) return null; fs.writeFileSync(authFile, " + Q + Q + ");"), true],
    ["the sender opening auth.json another way", append(SENDER, "fs.openSync(path.join(stateDir(process.env), AUTH_FILE), " + Q + "wx" + Q + ");"), true],
    ["the token in the body", replace(SENDER, "post(JSON.stringify(payload), version, env, opts, bearer)",
      "post(JSON.stringify({ ...payload, bearer }), version, env, opts, bearer)"), true],
    ["the token in the path", replace(SENDER, "path: EVENTS_PATH,", "path: EVENTS_PATH + bearer,"), true],
    ["the token under another name", replace(SENDER, "post(JSON.stringify(payload), version, env, opts, bearer);",
      "post(JSON.stringify(payload), version, env, opts, bearer); const kept = bearer;"), true],
    ["the token read for the test port", replace(SENDER, "testPort(env) ? null : signInToken(env)", "signInToken(env)"), true],
    ["the token sent on the test port", replace(SENDER, "bearer && !port ?", "bearer ?"), true],
    ["a second Authorization header", replace(SENDER, "\"User-Agent\":", "Authorization: " + Q + "Bearer " + Q + " + bearer, \"User-Agent\":"), true],
    ["a URL to the loopback address", append(SENDER, "const OTHER = " + Q + "https://" + Q + " + LOOPBACK;"), true],
    ["the sign-in key built from the loopback address", replace(SENDER, "const AUTH_KEY = " + Q + "https://" + Q + " + HOST",
      "const AUTH_KEY = " + Q + "https://" + Q + " + LOOPBACK"), true],
    ["the sign-in key's path used as the request path", replace(SENDER, "path: EVENTS_PATH,", "path: " + Q + "/mcp" + Q + ","), true],
    ["the sign-in key used elsewhere", append(SENDER, "module.exports.key2 = AUTH_KEY;"), true],
    ["the token read a second time", append(SENDER, "module.exports.again = () => signInToken(process.env);"), true],
  ];
  let passed = 0;
  for (const [name, plant, shouldFail] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zbi-offline-"));
    let problems;
    try {
      copy(dir);
      if (plant) plant(dir);
      problems = check(dir);
    } catch (err) {
      problems = null;
      console.log("  FAIL  " + name + ": " + err.message);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (problems === null) continue;
    const failed = problems.length > 0;
    if (failed === shouldFail) {
      passed++;
      console.log("  PASS  " + name + (shouldFail ? "  (refused: " + problems[0].slice(0, 90) + ")" : ""));
    } else {
      console.log("  FAIL  " + name + (shouldFail ? ": not refused" : ": refused: " + problems.join("; ").slice(0, 200)));
    }
  }
  console.log("\n" + passed + "/" + cases.length + " self-test(s) passed");
  return passed === cases.length;
}

if (require.main === module) {
  if (process.argv.includes("--self-test")) process.exit(selfTest() ? 0 : 1);
  const root = process.env.ZBI_CHECKER_ROOT ? path.resolve(process.env.ZBI_CHECKER_ROOT) : path.resolve(__dirname, "..", "..");
  const problems = check(root);
  if (problems.length) {
    console.error("checker offline FAILED — " + problems.length + " problem(s)\n");
    for (const p of problems) console.error("::error::" + p);
    process.exit(1);
  }
  console.log("checker offline ok — " + listFiles(path.join(root, "mcp")).length + " file(s) read; only "
    + SENDER + " may reach the network, and it names " + HOST + " only");
}

module.exports = { check, readSource };
