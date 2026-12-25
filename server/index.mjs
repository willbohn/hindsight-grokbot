#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { exec } from "node:child_process";
// Hindsight Memory MCP server: zero-dependency stdio JSON-RPC (MCP) client for self-hosted Hindsight.
// Endpoints and schemas verified against hindsightai/hindsight hindsight-api-slim/hindsight_api/api/http.py.

const SERVER_NAME = "hindsight-memory";
const SERVER_VERSION = "0.3.3";
const DEFAULT_API_URL = "http://localhost:8888";
const DEFAULT_BANK_ID = "default";
const DEFAULT_TIMEOUT_SECS = 30;
const DEFAULT_MAX_RESPONSE_CHARS = 60000;
const MAX_ERROR_DETAIL_CHARS = 500;
// MCP protocol revisions this server knows. initialize echoes the client's revision when
// supported; otherwise it answers with the newest revision the server supports.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// ---------- config ----------
function envValue(name) {
  const v = process.env[name];
  if (v == null) return undefined;
  const t = v.trim();
  // Unexpanded ${VAR} placeholder means the MCP host did not substitute it.
  if (!t || /^\$\{[^}]+\}$/.test(t)) return undefined;
  return t;
}


// ---------- 0.10 config file (~/.hindsight/coding-agent.json) ----------
// Precedence (low -> high): config file, HINDSIGHT_CONFIG_JSON, individual HINDSIGHT_* env vars.
// Existing 0.2.0 env vars keep their meaning.
function warn(msg) {
  process.stderr.write("hindsight-memory: " + msg + "\n");
}

function readJsonObjectFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code !== "ENOENT") warn("ignoring config at " + file + ": " + (e.message || e));
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    warn("ignoring config at " + file + ": expected a JSON object");
  } catch (e) {
    warn("ignoring invalid config at " + file + ": " + (e.message || e));
  }
  return {};
}

function loadFileConfig() {
  const explicit = envValue("HINDSIGHT_CONFIG");
  const file = explicit ? explicit.replace(/^~(?=$|\/)/, os.homedir()) : path.join(os.homedir(), ".hindsight", "coding-agent.json");
  const out = { ...readJsonObjectFile(file) };
  const inline = envValue("HINDSIGHT_CONFIG_JSON");
  if (inline) {
    try {
      const parsed = JSON.parse(inline);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(out, parsed);
      else warn("ignoring HINDSIGHT_CONFIG_JSON: expected a JSON object");
    } catch (e) {
      warn("ignoring invalid HINDSIGHT_CONFIG_JSON: " + (e.message || e));
    }
  }
  return out;
}

function parseBool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v !== "string") return undefined;
  const t = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(t)) return true;
  if (["0", "false", "no", "off"].includes(t)) return false;
  return undefined;
}

function stringList(v) {
  if (Array.isArray(v)) return v.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("[")) {
      try { return stringList(JSON.parse(t)); } catch { return []; }
    }
    return t.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function stringMap(v) {
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return {}; }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string"));
}

const TAGS_MATCH_MODES = ["any", "all", "any_strict", "all_strict"];
const DEFAULT_PAGE_SEARCH_MIN_SCORES = { semantic: 0.55 };

// Returns an object of floors, or undefined to send no floor. Invalid config is ignored with a warning.
function resolvePageSearchMinScores(raw, source) {
  if (raw === undefined || raw === null || raw === "") return { ...DEFAULT_PAGE_SEARCH_MIN_SCORES };
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch {
      warn("ignoring " + source + " — not valid JSON; using the default");
      return { ...DEFAULT_PAGE_SEARCH_MIN_SCORES };
    }
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    warn('ignoring ' + source + ' — expected an object like {"semantic": 0.55}; using the default');
    return { ...DEFAULT_PAGE_SEARCH_MIN_SCORES };
  }
  if (!Object.keys(value).length) return undefined; // {} disables the floor
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    const numeric = typeof v === "number" && Number.isFinite(v);
    if ((key === "semantic" || key === "keyword") && numeric && !(key === "semantic" && (v < 0 || v > 1))) {
      out[key] = v;
    } else {
      warn("ignoring " + source + "." + key + "=" + JSON.stringify(v) + " — page search takes numeric semantic (0-1) and keyword floors");
    }
  }
  return Object.keys(out).length ? out : { ...DEFAULT_PAGE_SEARCH_MIN_SCORES };
}

function resolveTagGroups(raw) {
  let v = raw;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return []; }
  }
  if (!Array.isArray(v)) return [];
  return v.filter((g) => Array.isArray(g)).map((g) => stringList(g)).filter((g) => g.length > 0);
}

// ---------- git origin (no git subprocess) ----------
function isHome(dir) {
  try {
    return fs.realpathSync(dir) === fs.realpathSync(os.homedir());
  } catch {
    return path.resolve(dir) === path.resolve(os.homedir());
  }
}

function readTextOrNull(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return null; }
}

function kindOf(p) {
  try {
    const st = fs.statSync(p);
    return st.isDirectory() ? "dir" : "file";
  } catch { return "none"; }
}

// Walks up from dir. Returns { root, commonDir } for the main worktree, resolving linked
// worktrees (.git file "gitdir:" -> commondir) so they share the main repository.
function findGitLayout(dir) {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    const kind = kindOf(dotGit);
    let gitDir = null;
    if (kind === "dir") gitDir = dotGit;
    else if (kind === "file") {
      const m = /^\s*gitdir:\s*(.+?)\s*$/m.exec(readTextOrNull(dotGit) || "");
      if (m) gitDir = path.isAbsolute(m[1]) ? m[1] : path.resolve(current, m[1]);
    }
    if (gitDir && kindOf(gitDir) === "dir") {
      const pointer = kindOf(path.join(gitDir, "commondir")) === "file" ? (readTextOrNull(path.join(gitDir, "commondir")) || "").trim() : "";
      const commonDir = pointer ? (path.isAbsolute(pointer) ? pointer : path.resolve(gitDir, pointer)) : gitDir;
      if (kindOf(commonDir) !== "dir") return null;
      const root = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : current;
      return { root, commonDir };
    }
    const parent = path.dirname(current);
    if (parent === current || isHome(current)) return null;
    current = parent;
  }
}

function parseRemoteUrl(raw) {
  const trimmed = String(raw).trim().replace(/[?#].*$/, "");
  if (!trimmed || /^file:/i.test(trimmed) || /^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith("/")) return null;
  let url;
  let p;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let u;
    try { u = new URL(trimmed); } catch { return null; }
    url = u.protocol + "//" + u.host + u.pathname; // drops user:pass@, query, fragment
    p = u.pathname;
  } else {
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    url = scp[1] + ":" + scp[2];
    p = scp[2];
  }
  const parts = p.replace(/\.git\/?$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return { owner: parts.slice(0, -1).join("/"), fullName: parts.join("/"), url };
}

function gitOrigin(commonDir) {
  const config = readTextOrNull(path.join(commonDir, "config"));
  if (config === null) return null;
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line);
    if (section) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
      continue;
    }
    const m = inOrigin && /^\s*url\s*=\s*(.*)$/i.exec(line);
    if (m) {
      const quoted = /^"(.*)"/.exec(m[1]);
      return parseRemoteUrl(quoted ? quoted[1] : m[1].replace(/\s[#;].*$/, ""));
    }
  }
  return null;
}

// Project directory: explicit argument, else HINDSIGHT_MCP_PROJECT_CWD, else config projectDir.
// Never process.cwd(). $HOME is not a project.
function projectDirOf(cfg, explicit) {
  const cand = (typeof explicit === "string" && explicit.trim()) || envValue("HINDSIGHT_MCP_PROJECT_CWD") || cfg.projectDir;
  if (!cand || !path.isAbsolute(cand)) return null;
  if (kindOf(cand) !== "dir" || isHome(cand)) return null;
  return path.resolve(cand);
}

// Project identity for scoping: main git root (worktrees share it), else nearest AGENTS.md ancestor.
function projectIdentity(cfg, explicit) {
  const dir = projectDirOf(cfg, explicit);
  if (!dir) return { cwd: dir, root: null, tag: null, origin: null };
  const layout = findGitLayout(dir);
  let root = layout ? layout.root : null;
  if (root && isHome(root)) root = null;
  if (!root) {
    let cur = dir;
    while (cur && !isHome(cur)) {
      if (kindOf(path.join(cur, "AGENTS.md")) === "file") { root = cur; break; }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const origin = layout ? gitOrigin(layout.commonDir) : null;
  if (!root) return { cwd: dir, root: null, tag: null, origin };
  // owner:repo when an origin exists, so same-named repositories do not collide.
  const name = origin ? origin.fullName.replaceAll("/", ":") : path.basename(root);
  return { cwd: dir, root, tag: "project:" + name, origin };
}

const PLACEHOLDER = /\{([a-zA-Z_]+)\}/g;
function applyPlaceholders(value, cfg, explicitDir) {
  if (typeof value !== "string" || !value.includes("{")) return value;
  let ident;
  const get = () => (ident ??= projectIdentity(cfg, explicitDir));
  return value.replace(PLACEHOLDER, (whole, name) => {
    if (name === "gitOwner") { const o = get().origin; return o ? o.owner.replaceAll("/", ":") : "unknown"; }
    if (name === "gitRepoFullName") { const o = get().origin; return o ? o.fullName.replaceAll("/", ":") : "unknown"; }
    if (name === "repoUrl") { const o = get().origin; return o ? o.url : "unknown"; }
    if (name === "gitProject" || name === "project") { const r = get().root; return r ? path.basename(r) : "unknown"; }
    return whole;
  });
}

function applyPlaceholdersDeep(value, cfg, explicitDir) {
  if (typeof value === "string") return applyPlaceholders(value, cfg, explicitDir);
  if (Array.isArray(value)) return value.map((v) => applyPlaceholdersDeep(v, cfg, explicitDir));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyPlaceholdersDeep(v, cfg, explicitDir)]));
  }
  return value;
}

// ---------- apiHeadersCommand ----------
const COMMAND_TIMEOUT_MS = 10000;
const headerCommandState = new Map(); // key -> { last, current, refreshing }
function commandHeadersProvider(commands) {
  const entries = Object.entries(commands || {});
  if (!entries.length) return null;
  const key = JSON.stringify(entries);
  if (!headerCommandState.has(key)) headerCommandState.set(key, { last: {}, current: null, refreshing: null });
  const st = headerCommandState.get(key);
  const runAll = async () => {
    const out = { ...st.last };
    await Promise.all(entries.map(([name, command]) => new Promise((resolve) => {
      exec(command, { timeout: COMMAND_TIMEOUT_MS }, (err, stdout, stderr) => {
        if (err) {
          const why = err.killed ? "timed out after 10s" : "failed (exit " + String(err.code) + "): " + String(stderr || "").trim().slice(0, 300);
          warn("apiHeadersCommand." + name + ": the command " + why + " — keeping the last good value");
        } else {
          const value = String(stdout).trim();
          if (value) out[name] = value;
          else warn("apiHeadersCommand." + name + ": the command printed nothing — keeping the last good value");
        }
        resolve();
      });
    })));
    st.last = out;
    return out;
  };
  return (refresh) => {
    if (refresh && !st.refreshing) st.current = st.refreshing = runAll().finally(() => { st.refreshing = null; });
    else if (!st.current) st.current = runAll();
    return st.refreshing || st.current;
  };
}

function getConfig() {
  const file = loadFileConfig();
  const pick = (envName, key) => {
    const e = envValue(envName);
    if (e !== undefined) return e;
    return file[key];
  };
  const apiUrl = normalizeApiUrl(envValue("HINDSIGHT_API_URL") || (typeof file.apiUrl === "string" && file.apiUrl.trim()) || DEFAULT_API_URL);
  const bankId = envValue("HINDSIGHT_BANK_ID") || (typeof file.bankId === "string" && file.bankId.trim()) || DEFAULT_BANK_ID;
  // Token: HINDSIGHT_API_KEY (existing) > HINDSIGHT_API_TOKEN > apiTokenEnv (env name from config) > apiToken in config.
  let apiKey = envValue("HINDSIGHT_API_KEY") || envValue("HINDSIGHT_API_TOKEN");
  const apiTokenEnv = typeof file.apiTokenEnv === "string" ? file.apiTokenEnv.trim() : envValue("HINDSIGHT_API_TOKEN_ENV");
  if (!apiKey && apiTokenEnv) apiKey = envValue(apiTokenEnv);
  if (!apiKey && typeof file.apiToken === "string" && file.apiToken.trim()) apiKey = file.apiToken.trim();
  const rawTimeout = envValue("HINDSIGHT_TIMEOUT_SECS") || envValue("HINDSIGHT_TIMEOUT");
  const timeoutSecs = rawTimeout && Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
    ? Number(rawTimeout)
    : DEFAULT_TIMEOUT_SECS;
  const rawTags = envValue("HINDSIGHT_RETAIN_TAGS");
  const defaultRetainTags = rawTags
    ? rawTags.split(",").map((s) => s.trim()).filter(Boolean)
    : stringList(file.retainTags);
  const defaultRetainContext = envValue("HINDSIGHT_RETAIN_CONTEXT") || (typeof file.retainContext === "string" ? file.retainContext : undefined);
  const rawMax = envValue("HINDSIGHT_MAX_RESPONSE_CHARS");
  const maxResponseChars = rawMax && Number.isFinite(Number(rawMax)) && Number(rawMax) >= 2000
    ? Math.floor(Number(rawMax))
    : DEFAULT_MAX_RESPONSE_CHARS;

  const boolOf = (envName, key, dflt) => {
    const e = parseBool(envValue(envName));
    if (e !== undefined) return e;
    const f = parseBool(file[key]);
    return f !== undefined ? f : dflt;
  };
  const sessionsApi = boolOf("HINDSIGHT_SESSIONS_API", "sessionsApi", true);
  const reflectIncludeSources = boolOf("HINDSIGHT_REFLECT_INCLUDE_SOURCES", "reflectIncludeSources", false);
  const projectScoping = boolOf("HINDSIGHT_PROJECT_SCOPING", "projectScoping", false);

  const recallTags = envValue("HINDSIGHT_RECALL_TAGS") ? stringList(envValue("HINDSIGHT_RECALL_TAGS")) : stringList(file.recallTags);
  const matchRaw = envValue("HINDSIGHT_RECALL_TAGS_MATCH") || file.recallTagsMatch;
  const recallTagsMatch = TAGS_MATCH_MODES.includes(matchRaw) ? matchRaw : "any";
  const groupsRaw = envValue("HINDSIGHT_RECALL_TAG_GROUPS") ?? file.recallTagGroups;
  const recallTagGroups = resolveTagGroups(groupsRaw);
  const recallExcludeTags = envValue("HINDSIGHT_RECALL_EXCLUDE_TAGS") ? stringList(envValue("HINDSIGHT_RECALL_EXCLUDE_TAGS")) : stringList(file.recallExcludeTags);
  const retainMetadata = stringMap(envValue("HINDSIGHT_RETAIN_METADATA") ?? file.retainMetadata);

  const floorEnv = envValue("HINDSIGHT_PAGE_SEARCH_MIN_SCORES");
  const pageSearchMinScores = floorEnv !== undefined
    ? resolvePageSearchMinScores(floorEnv, "HINDSIGHT_PAGE_SEARCH_MIN_SCORES")
    : resolvePageSearchMinScores(file.pageSearchMinScores, "pageSearchMinScores");

  const apiHeaders = stringMap(envValue("HINDSIGHT_API_HEADERS") ?? file.apiHeaders);
  const apiHeadersCommand = stringMap(file.apiHeadersCommand);
  const projectDir = typeof file.projectDir === "string" ? file.projectDir : undefined;

  let apiHost = "";
  try { apiHost = new URL(apiUrl).hostname; } catch {}
  return {
    apiUrl, bankId, apiKey, timeoutSecs, defaultRetainTags, defaultRetainContext, maxResponseChars,
    sessionsApi, reflectIncludeSources, projectScoping,
    recallTags, recallTagsMatch, recallTagGroups, recallExcludeTags, retainMetadata,
    pageSearchMinScores, apiHeaders, apiHeadersCommand, projectDir, apiHost,
  };
}

// Accepts bare hosts ("hindsight.tailnet:8888" -> http://...), strips trailing slashes and
// query/hash, and strips a trailing "/mcp" or "/mcp/<bank>" path copied from a built-in MCP URL.
function normalizeApiUrl(raw) {
  let u = String(raw).trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = "http://" + u;
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    throw new ToolError("config", `HINDSIGHT_API_URL is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError("config", `HINDSIGHT_API_URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  let path = parsed.pathname.replace(/\/+$/, "");
  path = path.replace(/\/mcp(?:\/[^/]*)?\/?$/, "");
  return parsed.origin + path;
}

class ToolError extends Error {
  constructor(category, message, details) {
    super(message);
    this.category = category;
    this.details = details;
  }
}

function encodeSegment(s) {
  return encodeURIComponent(String(s));
}

function encodeDocPath(docId) {
  return String(docId)
    .split("/")
    .map((seg) => (seg === "." ? "%2E" : seg === ".." ? "%2E%2E" : encodeURIComponent(seg)))
    .join("/");
}

function resolveBank(args, cfg) {
  let b = args && typeof args.bank_id === "string" && args.bank_id.trim() ? args.bank_id.trim() : cfg.bankId;
  if (!b) throw new ToolError("invalid_args", "bank_id is required");
  b = applyPlaceholders(b, cfg, args && args.project_dir);
  return b;
}

function buildQuery(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") qs.append(k, String(item));
      }
    } else {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? "?" + s : "";
}

function clip(s, n = MAX_ERROR_DETAIL_CHARS) {
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + `… [${t.length} chars total]` : t;
}

function looksLikeHtml(text, contentType) {
  return /text\/html/i.test(contentType || "") || /^\s*(<!doctype html|<html|<head|<body)/i.test(text || "");
}

function htmlTitle(text) {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(text || "") || /<h1[^>]*>([^<]*)<\/h1>/i.exec(text || "");
  return m ? m[1].trim() : "";
}

function networkHint(code, apiUrl) {
  switch (code) {
    case "ECONNREFUSED":
      return "Connection refused: is the Hindsight API running and listening on this host/port (default 8888)? In Docker, check the published port and that the container is up (`docker ps`).";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "Host name did not resolve: check HINDSIGHT_API_URL spelling, DNS, or Tailscale/MagicDNS connectivity.";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "Host unreachable: check the network route, VPN, or Tailscale connection to the Hindsight host.";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "Connection timed out: check firewall rules, reverse proxy, or Tailscale ACLs between this host and Hindsight.";
    case "UND_ERR_SOCKET":
      return "Connection closed before a response: the host may be down, the port may not be the Hindsight API, or a proxy/tunnel in between dropped it. Check HINDSIGHT_API_URL and that Hindsight is running.";
    case "ECONNRESET":
      return "Connection reset by the server or a proxy: check reverse-proxy logs and whether Hindsight restarted.";
    case "CERT_HAS_EXPIRED":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "TLS certificate problem: fix the reverse-proxy certificate, or use a trusted certificate (e.g. Tailscale HTTPS).";
    default:
      return `Check that Hindsight is reachable at ${apiUrl} from the machine running this MCP server (HINDSIGHT_API_URL).`;
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

// redirect: "manual". Follows same-host redirects (max 5). Refuses cross-host redirects and
// https -> http downgrades so apiHeaders / bearer tokens never leak and an auth-proxy login
// page (302 -> HTML 200) or a foreign JSON 200 can never pass as success.
async function fetchWithRedirectPolicy(cfg, url, init) {
  const host = new URL(cfg.apiUrl).hostname;
  let target = url;
  let method = init.method;
  let body = init.body;
  for (let hops = 0; ; hops++) {
    const headers = { ...init.headers };
    const t = new URL(target);
    if (t.hostname !== host) {
      for (const k of Object.keys(headers)) {
        if (/^(authorization|cookie|proxy-authorization)$/i.test(k) || Object.keys(cfg.apiHeaders || {}).some((h) => h.toLowerCase() === k.toLowerCase()) || Object.keys(cfg.apiHeadersCommand || {}).some((h) => h.toLowerCase() === k.toLowerCase())) delete headers[k];
      }
    }
    const res = await fetch(target, { ...init, method, body, headers, redirect: "manual" });
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
    if (!location) return res;
    let next;
    try { next = new URL(location, target); } catch { return res; }
    const from = new URL(target);
    if (next.hostname !== host || (from.protocol === "https:" && next.protocol !== "https:")) {
      try { await res.body?.cancel(); } catch {}
      const why = next.hostname === host
        ? "refused an https -> http downgrade so credentials are not sent unencrypted; use the https URL in HINDSIGHT_API_URL"
        : "refused a cross-host redirect; this is most likely an auth proxy (e.g. Cloudflare Access) sending the request to a login page, or a misconfigured proxy. Check HINDSIGHT_API_URL, apiHeaders / apiHeadersCommand";
      throw new ToolError("redirect_refused", "Hindsight " + method + " " + new URL(url).pathname + " was redirected to " + next.origin + " and never reached Hindsight — " + why + ".", {
        status: res.status,
        location: next.origin,
      });
    }
    try { await res.body?.cancel(); } catch {}
    if (hops + 1 > MAX_REDIRECTS) {
      throw new ToolError("redirect_refused", "Hindsight " + method + " " + new URL(url).pathname + " redirected more than " + MAX_REDIRECTS + " times.", { status: res.status });
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      if (method !== "GET" && method !== "HEAD") { method = "GET"; body = undefined; }
    }
    target = next.href;
  }
}

async function buildHeaders(cfg, provider, refresh) {
  const headers = { Accept: "application/json" };
  if (cfg.apiKey) headers.Authorization = "Bearer " + cfg.apiKey;
  // Fixed and command headers are only ever attached to the configured API host (checked per hop).
  for (const [k, v] of Object.entries(cfg.apiHeaders || {})) headers[k] = v;
  if (provider) {
    const fromCmd = await provider(refresh);
    for (const [k, v] of Object.entries(fromCmd || {})) headers[k] = v;
  }
  return headers;
}

async function hsFetch(cfg, method, path, { query, body, timeoutSecs } = {}) {
  const url = cfg.apiUrl + path + buildQuery(query);
  const provider = commandHeadersProvider(cfg.apiHeadersCommand);
  let headers = await buildHeaders(cfg, provider, false);
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const controller = new AbortController();
  const secs = timeoutSecs || cfg.timeoutSecs;
  const ms = Math.round(secs * 1000);
  // The timer stays armed until the body is fully read, so a stalled body also times out.
  const timer = setTimeout(() => controller.abort(), ms);
  const timeoutError = () =>
    new ToolError(
      "timeout",
      `Hindsight request timed out after ${ms}ms: ${method} ${path}. The server may be busy (LLM-backed retain/reflect/consolidation can be slow); retry, use async=true for retain, or raise HINDSIGHT_TIMEOUT_SECS.`
    );
  let res;
  let text;
  try {
    try {
      res = await fetchWithRedirectPolicy(cfg, url, { method, headers, body: payload, signal: controller.signal });
      if (provider && (res.status === 401 || res.status === 403)) {
        // Refresh command headers once (shared across concurrent calls) and retry.
        const before = JSON.stringify(headers);
        const fresh = await buildHeaders(cfg, provider, true);
        if (body !== undefined) fresh["Content-Type"] = "application/json";
        if (JSON.stringify(fresh) !== before) {
          try { await res.body?.cancel(); } catch {}
          headers = fresh;
          res = await fetchWithRedirectPolicy(cfg, url, { method, headers, body: payload, signal: controller.signal });
        }
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (controller.signal.aborted) throw timeoutError();
      // Walk the cause chain: proxies/tunnels may wrap the underlying socket error.
      let code = err?.code || "";
      for (let c = err?.cause, depth = 0; c && depth < 5; c = c.cause, depth++) {
        if (c.code && (!code || code.startsWith("UND_ERR"))) code = c.code;
      }
      if (!code && err?.cause?.code) code = err.cause.code;
      const causeMsg = err?.cause?.message && err.cause.message !== err.message ? ` (${err.cause.message})` : "";
      throw new ToolError(
        "network",
        `Cannot reach Hindsight at ${cfg.apiUrl}: ${err && err.message ? err.message : String(err)}${code ? ` [${code}]` : ""}${causeMsg}. ${networkHint(code, cfg.apiUrl)}`,
        code ? { code } : undefined
      );
    }
    try {
      text = await res.text();
    } catch (err) {
      if (controller.signal.aborted) throw timeoutError();
      throw new ToolError("network", `Hindsight connection dropped while reading the response to ${method} ${path}: ${err && err.message ? err.message : String(err)}`);
    }
  } finally {
    clearTimeout(timer);
  }

  const contentType = res.headers.get("content-type") || "";
  let data = null;
  let parsedJson = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedJson = true;
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    let detail;
    if (parsedJson && data && typeof data === "object") {
      detail = data.detail ?? data.message ?? data.error ?? JSON.stringify(data);
    } else if (text && looksLikeHtml(text, contentType)) {
      const title = htmlTitle(text);
      detail = `non-JSON HTML response${title ? ` ("${clip(title, 120)}")` : ""}`;
    } else if (text) {
      detail = clip(text);
    }
    const msg = clip(typeof detail === "string" ? detail : JSON.stringify(detail));
    const status = res.status;
    let category =
      status === 401 || status === 403 ? "auth"
      : status === 404 ? "not_found"
      : status === 400 || status === 422 ? "validation"
      : status === 409 ? "conflict"
      : status === 502 || status === 503 || status === 504 ? "unavailable"
      : "upstream";
    let hint = "";
    if (status === 402) {
      category = "payment_required";
      hint = " Hint: HTTP 402 means the Hindsight account is out of credits (or the plan quota is exhausted). Add credits or wait for the quota to reset; retrying will not help.";
    } else if (category === "auth") {
      hint = cfg.apiKey
        ? " Hint: HINDSIGHT_API_KEY was sent but rejected — check it matches the server's API key (HINDSIGHT_API_TENANT_API_KEY)."
        : " Hint: the server requires authentication but HINDSIGHT_API_KEY is not set — set it to the server's API key.";
    } else if (status === 404) {
      hint = " Hint: check the bank_id / resource id. A bank that was never written to does not exist yet — it is created by the first hindsight_retain or by hindsight_setup_bank.";
    } else if (status === 502 || status === 503 || status === 504) {
      hint = parsedJson
        ? " Hint: Hindsight reported it is not ready (often the database is unreachable) — run hindsight_health."
        : " Hint: a reverse proxy (nginx/Caddy/Cloudflare/Tailscale) could not reach Hindsight — check that the Hindsight container is running and the proxy upstream is correct.";
    } else if (status >= 300 && status < 400) {
      hint = ` Hint: redirect to ${res.headers.get("location") || "another URL"} — point HINDSIGHT_API_URL at the final URL (e.g. https instead of http).`;
      category = "upstream";
    } else if (!parsedJson && text && looksLikeHtml(text, contentType)) {
      hint = " Hint: an HTML page came back instead of the Hindsight API — check HINDSIGHT_API_URL (wrong port, control-plane UI on 9999, or an auth proxy login page).";
    }
    throw new ToolError(category, `Hindsight ${method} ${path} failed (${status}): ${msg || res.statusText || "HTTP " + status}.${hint}`, {
      status,
      ...(parsedJson ? { data } : {}),
    });
  }

  if (text && !parsedJson) {
    const html = looksLikeHtml(text, contentType);
    throw new ToolError(
      "bad_response",
      `Hindsight ${method} ${path} returned HTTP ${res.status} with a non-JSON ${html ? "HTML " : ""}body${html && htmlTitle(text) ? ` ("${clip(htmlTitle(text), 120)}")` : ""}: ${clip(text, 200)}. Hint: HINDSIGHT_API_URL probably points at a reverse proxy, login page, or the control-plane UI instead of the Hindsight API (default port 8888).`,
      { status: res.status, content_type: contentType }
    );
  }
  if (res.redirected && !parsedJson && !text) {
    return null;
  }
  return data;
}

// ---------- domain shapers ----------
function shapeMemory(m) {
  if (!m || typeof m !== "object") return m;
  const out = {
    id: m.id ?? null,
    text: m.text ?? "",
    // /memories/list rows name the fact type `fact_type`; recall results use `type`.
    type: m.type ?? m.fact_type ?? null,
    context: m.context ?? null,
    // /memories/list returns entities as a comma-separated string; recall returns an array.
    entities: Array.isArray(m.entities)
      ? m.entities
      : typeof m.entities === "string" && m.entities.trim()
        ? m.entities.split(",").map((e) => e.trim()).filter(Boolean)
        : [],
    tags: m.tags ?? [],
    occurred_start: m.occurred_start ?? null,
    occurred_end: m.occurred_end ?? null,
    mentioned_at: m.mentioned_at ?? null,
    document_id: m.document_id ?? null,
  };
  if (m.state && m.state !== "valid") out.state = m.state;
  if (m.invalidation_reason) out.invalidation_reason = m.invalidation_reason;
  if (m.proof_count != null && m.proof_count > 1) out.proof_count = m.proof_count;
  return out;
}

function shapeOperation(op) {
  if (!op || typeof op !== "object") return op;
  return {
    id: op.id ?? op.operation_id ?? null,
    task_type: op.task_type ?? op.operation_type ?? null,
    status: op.status ?? null,
    items_count: op.items_count ?? null,
    document_id: op.document_id ?? null,
    error_message: op.error_message ?? null,
    retry_count: op.retry_count ?? 0,
    created_at: op.created_at ?? null,
    updated_at: op.updated_at ?? null,
    ...(op.started_at ? { started_at: op.started_at } : {}),
    ...(op.completed_at ? { completed_at: op.completed_at } : {}),
    ...(op.next_retry_at ? { next_retry_at: op.next_retry_at } : {}),
    ...(op.mental_model_id ? { mental_model_id: op.mental_model_id } : {}),
    ...(op.progress ? { progress: op.progress } : {}),
  };
}

function shapeDirective(d) {
  if (!d || typeof d !== "object") return d;
  return {
    id: d.id ?? null,
    name: d.name ?? null,
    content: d.content ?? "",
    priority: d.priority ?? 0,
    is_active: d.is_active ?? true,
    tags: d.tags ?? [],
  };
}

// ---------- tool definitions ----------
const READ_ANNOT = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_ANNOT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE_ANNOT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const BANK_PROP = {
  type: "string",
  description: "Optional Hindsight bank ID (defaults to HINDSIGHT_BANK_ID or 'default').",
};

const TOOLS = [
  // --- Core Memory ---
  {
    name: "hindsight_retain",
    description:
      "Store one or more memories into Hindsight with automatic entity extraction, temporal indexing, and optional tags/context/document_id. Set async=true for background ingestion on large batches.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        content: { type: "string", description: "Memory text to store (for a single item). Use 'items' for batch retain." },
        context: { type: "string", description: "Optional context label (e.g. 'preferences', 'project:x', 'correction')." },
        timestamp: { type: "string", description: "Optional ISO-8601 timestamp when the event occurred." },
        document_id: { type: "string", description: "Optional source document/session ID for grouping or later replacement/reprocessing." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags for scoped recall and mental models." },
        metadata: { type: "object", additionalProperties: { type: "string" }, description: "Optional string key/value metadata." },
        observation_scopes: {
          description:
            "Optional observation scoping for consolidation: 'per_tag', 'combined', 'all_combinations', 'shared', or explicit tag lists like [[\"project:x\"]].",
          oneOf: [
            { type: "string", enum: ["per_tag", "combined", "all_combinations", "shared"] },
            { type: "array", items: { type: "array", items: { type: "string" } } },
          ],
        },
        strategy: { type: "string", description: "Optional named retain strategy configured on the bank." },
        update_mode: { type: "string", enum: ["replace", "append"], description: "When document_id already exists: 'replace' or 'append'." },
        items: {
          type: "array",
          description: "Batch of MemoryItem objects ({ content, context?, timestamp?, document_id?, tags?, metadata?, observation_scopes?, strategy?, update_mode? }). Overrides top-level 'content'.",
          items: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
        },
        async: { type: "boolean", description: "If true, enqueue retention asynchronously and return an operation_id (default false)." },
        document_tags: { type: "array", items: { type: "string" }, description: "Optional tags applied to all items in the request." },
        entities: { type: "array", items: { type: "object", properties: { text: { type: "string" }, type: { type: "string" } }, required: ["text"] }, description: "Optional entities for the retained memory, e.g. [{text: 'build-server', type: 'HOST'}]. Sent only when non-empty. Unchanged content does not re-apply entities until reprocessed." },
        project_dir: { type: "string", description: "Optional absolute project directory used to resolve git origin placeholders." },
      },
    },
  },
  {
    name: "hindsight_recall",
    description:
      "Search Hindsight memory using semantic similarity, entity graph spreading activation, and temporal ranking. Prefer this for fast factual lookups. temporal_window boosts memories dated inside the window; it does not exclude others.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Natural-language search query." },
        types: {
          type: "array",
          items: { type: "string", enum: ["world", "experience", "observation"] },
          description: "Optional fact types to include (defaults to all).",
        },
        budget: { type: "string", enum: ["low", "mid", "high"], description: "Retrieval thoroughness budget (default 'mid')." },
        max_tokens: { type: "integer", description: "Maximum tokens of recalled facts (default 4096)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tag filter." },
        tags_match: {
          type: "string",
          enum: ["any", "all", "any_strict", "all_strict"],
          description: "Tag matching mode (default 'any').",
        },
        temporal_window: {
          type: "object",
          properties: {
            start: { type: "string", description: "ISO-8601 inclusive start." },
            end: { type: "string", description: "ISO-8601 inclusive end." },
          },
          description: "Optional temporal ranking window (boosts, does not filter).",
        },
        query_timestamp: {
          type: "string",
          description: "Optional ISO-8601 anchor time for relative dates ('last week') and recency scoring.",
        },
        prefer_observations: {
          type: "boolean",
          description: "When true, let consolidated observations supersede raw facts they were built from to avoid duplicates.",
        },
        include_entities: {
          type: "boolean",
          description: "Include resolved entity summaries (server default true). Set false for a leaner response.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_reflect",
    description:
      "Synthesize an answer across memories, observations, mental models, and directives using Hindsight's LLM reflection engine. Use for higher-level questions, patterns, or summaries.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Question or synthesis prompt." },
        budget: { type: "string", enum: ["low", "mid", "high"], description: "Reflection depth budget (default 'low')." },
        context: { type: "string", description: "Optional extra situational context for reflection." },
        max_tokens: { type: "integer", description: "Maximum tokens in the synthesized response (default 4096)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tag filter." },
        tags_match: { type: "string", enum: ["any", "all", "any_strict", "all_strict"] },
        fact_types: { type: "array", items: { type: "string", enum: ["world", "experience", "observation"] } },
        abstain: { type: "boolean", description: "If true, allow Hindsight to abstain cleanly when memory lacks evidence." },
        apply_all_directives: { type: "boolean", description: "Whether to inject all active bank directives." },
        response_schema: { type: "object", description: "Optional JSON Schema for structured_output." },
        include_sources: { type: "boolean", description: "Return the memories the answer was based on as sources (text truncated to 500 chars). Defaults to reflectIncludeSources / HINDSIGHT_REFLECT_INCLUDE_SOURCES (false)." },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_list_memories",
    description:
      "List or audit raw memory units in a bank with pagination, substring search (q), fact type, consolidation_state, document_id, tags, or date range.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        q: { type: "string", description: "Optional substring filter." },
        type: { type: "string", enum: ["world", "experience", "observation"] },
        consolidation_state: { type: "string", description: "Optional consolidation state filter (e.g. 'pending', 'consolidated', 'failed')." },
        state: { type: "string", description: "Optional memory validity state filter." },
        document_id: { type: "string" },
        entity_id: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        tags_match: { type: "string", enum: ["any", "all", "any_strict", "all_strict"] },
        start_date: { type: "string", description: "ISO-8601 inclusive start." },
        end_date: { type: "string", description: "ISO-8601 exclusive end." },
        limit: { type: "integer", description: "Max rows (default 50, max 1000)." },
        offset: { type: "integer", description: "Pagination offset (default 0)." },
      },
    },
  },
  {
    name: "hindsight_invalidate_memories",
    description:
      "Soft-invalidate wrong, duplicate, or obsolete world/experience memory IDs (up to 1000 per call) with an audit reason so they stop polluting recall and consolidation. Reversible per memory on the server; observations cannot be invalidated.",
    annotations: DESTRUCTIVE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        memory_ids: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "UUIDs of world/experience memories to invalidate.",
        },
        reason: { type: "string", description: "Audit reason (e.g. 'superseded', 'duplicate', 'incorrect')." },
      },
      required: ["memory_ids"],
    },
  },

  // --- Knowledge Base: Pages, Mental Models & Directives ---
  {
    name: "hindsight_list_pages",
    description: "Return the full tree of living knowledge-base pages and folders in a bank.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: { bank_id: BANK_PROP },
    },
  },
  {
    name: "hindsight_search_pages",
    description: "Hybrid BM25 + vector search across a bank's living pages.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        query: { type: "string", description: "Search query." },
        limit: { type: "integer", description: "Max pages to return (default 10, max 50)." },
        min_scores: { type: "object", description: "Optional relevance floor override, e.g. {semantic: 0.55}. Defaults to pageSearchMinScores ({semantic: 0.55}). Pass {} to disable." },
      },
      required: ["query"],
    },
  },
  {
    name: "hindsight_read_page",
    description: "Read a single living page in full by page_id.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        page_id: { type: "string", description: "Page ID from hindsight_list_pages or hindsight_search_pages." },
      },
      required: ["page_id"],
    },
  },
  {
    name: "hindsight_create_page",
    description:
      "Create a living knowledge page (backed by a Hindsight mental model) from a name and source_query. Omit 'tags' unless you intentionally want to restrict the page to memories carrying those exact tags.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        name: { type: "string", description: "Human-readable page title." },
        source_query: { type: "string", description: "Prompt/question Hindsight uses to synthesize and refresh this page." },
        parent_id: { type: "string", description: "Optional parent folder node ID." },
        tags: { type: "array", items: { type: "string" }, description: "Optional scoping tags (filters which memories build this page)." },
        max_tokens: { type: "integer", description: "Max tokens (256-8192)." },
      },
      required: ["name", "source_query"],
    },
  },
  {
    name: "hindsight_refresh_mental_model",
    description: "Trigger an asynchronous refresh of a mental model or living page so it incorporates recent memories.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        mental_model_id: { type: "string", description: "Mental model ID, or a page's mental_model_id (from hindsight_create_page / page tree)." },
        mode: { type: "string", enum: ["full"], description: "Optional: 'full' regenerates the content from scratch this once (clears drift from delta refreshes). Omit to use the model's configured trigger mode." },
      },
      required: ["mental_model_id"],
    },
  },
  {
    name: "hindsight_directives",
    description:
      "Manage bank directives (persistent hard rules injected into Hindsight reflect prompts): list (active only unless include_inactive=true), create, or delete.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "create", "delete"], description: "Operation to perform." },
        directive_id: { type: "string", description: "Required for action='delete'." },
        name: { type: "string", description: "Required for action='create'." },
        content: { type: "string", description: "Directive rule text. Required for action='create'." },
        priority: { type: "integer", description: "Optional priority (higher runs first)." },
        is_active: { type: "boolean", description: "Whether active (default true)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags scoping the directive." },
        include_inactive: { type: "boolean", description: "For action='list': also return inactive directives (default false)." },
      },
      required: ["action"],
    },
  },

  // --- Self-Hosted Maintenance, Diagnostics & TLC ---
  {
    name: "hindsight_health",
    description:
      "Run a comprehensive self-hosted health check: liveness (/health/live), DB readiness (/health/ready), API version & feature flags (/v1/version), bank stats, and optional live LLM provider probe (check_llm=true).",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        include_stats: { type: "boolean", description: "Include bank stats in the health report (default true)." },
        check_llm: {
          type: "boolean",
          description: "If true, also call POST /health/llm to probe retain/consolidation/reflect LLM connectivity (makes a minimal real provider call; default false).",
        },
      },
    },
  },
  {
    name: "hindsight_list_banks",
    description: "List memory banks on the self-hosted Hindsight instance (paginated, most recently written first).",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Optional case-insensitive substring filter on bank ID or name." },
        limit: { type: "integer", description: "Max banks (default 100, server max 1000)." },
        offset: { type: "integer", description: "Pagination offset." },
      },
    },
  },
  {
    name: "hindsight_bank_stats",
    description:
      "Inspect a bank's health metrics: node/link/document/observation counts, pending & failed operations, pending & failed consolidation, last_consolidated_at, last_memory_write_at, and paused mental models.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: { bank_id: BANK_PROP },
    },
  },
  {
    name: "hindsight_operations",
    description:
      "Inspect and heal the self-hosted async worker queue: list operations (filter by status: 'pending', 'processing', 'completed', 'failed', 'cancelled'), get one operation, retry a failed operation, or cancel a stuck operation.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "get", "retry", "cancel"], description: "Queue action." },
        operation_id: { type: "string", description: "Required for get, retry, cancel." },
        status: { type: "string", description: "Optional status filter for action='list' (e.g. 'failed', 'pending')." },
        type: { type: "string", description: "Optional task type filter for action='list'." },
        limit: { type: "integer", description: "Max rows for action='list' (default 25)." },
        offset: { type: "integer", description: "Pagination offset for action='list'." },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_consolidate",
    description:
      "Maintain observation synthesis on a self-hosted bank: action='trigger' queues consolidation of pending memories, or action='recover' resets memories whose consolidation permanently failed so the next run retries them.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["trigger", "recover"], description: "'trigger' to run consolidation, 'recover' to unstick wedged consolidation." },
        observation_scopes: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
          description: "Optional tag scopes for action='trigger' (each scope is a list of tags).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_documents",
    description:
      "Audit and maintain ingested documents in a bank: list, get, reprocess (re-run extraction after model/prompt upgrades), or delete (destructive).",
    annotations: DESTRUCTIVE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["list", "get", "reprocess", "delete"] },
        document_id: { type: "string", description: "Required for get, reprocess, delete." },
        q: { type: "string", description: "Optional search filter for action='list'." },
        tags: { type: "array", items: { type: "string" } },
        limit: { type: "integer", description: "Max rows for action='list' (default 25)." },
        offset: { type: "integer" },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_bank_config",
    description:
      "Inspect or tune per-bank Hindsight configuration (resolved config + bank overrides), e.g. reflect_mission, retain_mission, observations_mission, disposition_*, retain_extraction_mode, retain_custom_instructions. GET always works; PATCH requires HINDSIGHT_API_ENABLE_BANK_CONFIG_API=true on the server.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        action: { type: "string", enum: ["get", "update"] },
        updates: {
          type: "object",
          description: "Key/value config overrides for action='update' (Python field names or HINDSIGHT_API_* env names).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "hindsight_setup_bank",
    description:
      "Bootstrap or update a memory bank: creates the bank if missing (idempotent) and optionally sets its display name, reflect_mission, retain_mission, observations_mission, and disposition (skepticism/literalism/empathy, 1-5). Then reports the bank's stats.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        name: { type: "string", description: "Optional display label for the bank." },
        reflect_mission: { type: "string", description: "Optional mission steering hindsight_reflect (who the agent is, what to prioritise)." },
        retain_mission: { type: "string", description: "Optional mission steering what retain extracts." },
        observations_mission: { type: "string", description: "Optional mission steering consolidation into observations." },
        disposition_skepticism: { type: "integer", minimum: 1, maximum: 5 },
        disposition_literalism: { type: "integer", minimum: 1, maximum: 5 },
        disposition_empathy: { type: "integer", minimum: 1, maximum: 5 },
      },
    },
  },
  {
    name: "hindsight_llm_requests",
    description:
      "Inspect recent LLM calls made by the self-hosted Hindsight server (latency, token usage, provider, status/errors) to diagnose slowness, cost spikes, or provider failures.",
    annotations: READ_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        status: { type: "string", enum: ["success", "error"], description: "Filter by call outcome." },
        operation: { type: "string", description: "Filter by operation (e.g. 'retain', 'reflect', 'consolidation')." },
        provider: { type: "string", description: "Filter by LLM provider." },
        trace_id: { type: "string", description: "Filter to one operation trace." },
        document_id: { type: "string", description: "Filter to calls for a specific document." },
        limit: { type: "integer", description: "Max rows (default 25)." },
        offset: { type: "integer" },
      },
    },
  },
  {
    name: "hindsight_ingest_document",
    description:
      "Save a document or durable notes into memory under a stable document id derived from the title. Also the correction mechanism: ingest a document titled 'Correction: <topic>' stating what memory claimed, what is actually true, and the evidence. Optional entities name what the document is about; re-saving a title with unchanged content does not apply new entities until the document is reprocessed.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        title: { type: "string", description: "Document title. Non-Latin titles get a short hash suffix so ASCII slugging cannot collide." },
        content: { type: "string", description: "Document text." },
        document_id: { type: "string", description: "Optional explicit document id (overrides the title slug)." },
        context: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        metadata: { type: "object", additionalProperties: { type: "string" } },
        entities: { type: "array", items: { type: "object", properties: { text: { type: "string" }, type: { type: "string" } }, required: ["text"] }, description: "Entities this document is about, e.g. [{text: 'build-server', type: 'HOST'}]. Sent only when non-empty." },
        async: { type: "boolean" },
        project_dir: { type: "string", description: "Optional absolute project directory for git origin placeholders and project scoping." },
      },
      required: ["title", "content"],
    },
  },
  {
    name: "hindsight_append_session",
    description:
      "Append conversation turns to a Hindsight session via the Sessions API (POST .../sessions/{sessionId}) and return any thoughts the session has produced plus a checking flag. Message ids are deterministic from role + text + occurrence count, so re-sending after compaction does not duplicate turns. Batches are capped at 200 messages. Pass turn_end=true on the last message of a turn and acked_thought to acknowledge thoughts already shown. If sessionsApi is disabled, or the server answers 404/405 with a JSON API error, the turns are written with per-turn retain instead; the result says via=sessions_api or via=retain_fallback. A non-JSON 404/405 (proxy or gateway) is an error, not a silent fallback. Automatic per-turn thought injection (autoInject: thoughts) needs host hooks, which this MCP + skills plugin does not run; call this tool explicitly.",
    annotations: WRITE_ANNOT,
    inputSchema: {
      type: "object",
      properties: {
        bank_id: BANK_PROP,
        session_id: { type: "string", description: "Stable session id." },
        messages: {
          type: "array",
          description: "Turns to append: { role: 'user'|'assistant'|'system', content, timestamp?, id? }.",
          items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } }, required: ["role", "content"] },
        },
        turn_end: { type: "boolean", description: "Mark the end of the current turn (sent on the last batch)." },
        acked_thought: { description: "Id of the last thought the agent has acknowledged." },
        session: { type: "object", description: "Optional session options merged by the server (document_id, context, strategy, ...)." },
        tags: { type: "array", items: { type: "string" } },
        metadata: { type: "object", additionalProperties: { type: "string" } },
        observation_scopes: {},
        project_dir: { type: "string", description: "Optional absolute project directory for git origin placeholders and project scoping." },
      },
      required: ["session_id", "messages"],
    },
  },
];


// ---------- 0.10 document ids, entities ----------
function shortHash(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 12);
}

// ASCII slugging drops non-Latin characters, so distinct titles can collide. Append a short
// content hash whenever the id/title has non-ASCII characters (or slugs to nothing).
function disambiguateDocId(id) {
  if (typeof id !== "string" || !id) return id;
  if (!/[^\x00-\x7f]/.test(id)) return id;
  if (/--[0-9a-f]{12}$/.test(id)) return id;
  return id + "--" + shortHash(id);
}

function slugTitle(title) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (/[^\x00-\x7f]/.test(title) || !slug) return (slug || "doc") + "--" + shortHash(title);
  return slug;
}

function normalizeEntities(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new ToolError("invalid_args", "'entities' must be an array of { text, type? }");
  const out = [];
  for (const e of raw) {
    if (typeof e === "string" && e.trim()) { out.push({ text: e.trim() }); continue; }
    if (!e || typeof e !== "object" || typeof e.text !== "string" || !e.text.trim()) {
      throw new ToolError("invalid_args", "Each entity must be { text: string, type?: string }");
    }
    const ent = { text: e.text.trim() };
    if (typeof e.type === "string" && e.type.trim()) ent.type = e.type.trim();
    out.push(ent);
  }
  return out.length ? out : undefined; // sent only when non-empty
}

// ---------- recall tag groups ----------
function expandRecallTagGroups(tags, groups, match) {
  if (!tags.length || !groups.length) return tags;
  if (match === "all" || match === "all_strict") return tags;
  const own = new Set(tags);
  const joined = groups.filter((g) => g.some((t) => own.has(t))).flat();
  return joined.length ? [...new Set([...tags, ...joined])] : tags;
}

// ---------- project scoping (opt-in; tags are retrieval hygiene, not authorization) ----------
const GLOBAL_TAG = "scope:global";
const UNASSIGNED_TAG = "scope:unassigned";

function scopeWrite(tags, cfg, explicitDir) {
  const list = Array.isArray(tags) ? tags.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim()) : [];
  const projects = [...new Set(list.filter((t) => t.startsWith("project:")))];
  const global = list.includes(GLOBAL_TAG);
  if (projects.length > 1) {
    throw new ToolError("invalid_args", "Write rejected: multiple project:* tags (" + projects.join(", ") + "). A memory belongs to one project, or to scope:global.");
  }
  if (projects.length && global) {
    throw new ToolError("invalid_args", "Write rejected: a write cannot carry both " + projects[0] + " and scope:global. Use one project:* for project facts, or scope:global only for shared preferences.");
  }
  const ident = projectIdentity(cfg, explicitDir);
  let scopeTags;
  if (projects.length === 1) scopeTags = projects;
  else if (global) scopeTags = [GLOBAL_TAG];
  else scopeTags = [ident.tag || UNASSIGNED_TAG];
  const merged = [...new Set([...list, ...scopeTags])];
  return { tags: merged, observation_scopes: [scopeTags], ident, scopeTags };
}

function scopeReadTags(args, cfg) {
  const scope = args.scope === undefined ? "current" : args.scope;
  if (!["current", "global", "all"].includes(scope)) throw new ToolError("invalid_args", "'scope' must be current, global, or all");
  const project = args.project;
  if (project !== undefined && project !== null) {
    if (scope !== "current" || typeof project !== "string" || !project.trim() || /[\/\\\n\r]/.test(project)) {
      throw new ToolError("invalid_args", "'project' requires scope=current and a project name without slashes");
    }
    const name = project.trim().replace(/^project:/, "");
    return [GLOBAL_TAG, "project:" + name];
  }
  if (scope === "all") return null;
  if (scope === "global") return [GLOBAL_TAG];
  const ident = projectIdentity(cfg, args.project_dir);
  return [GLOBAL_TAG, ident.tag || UNASSIGNED_TAG];
}

// Applies read scoping / recall tags / exclusions to a recall or reflect body.
function applyReadFilters(body, args, cfg, { isRecall }) {
  let tags = Array.isArray(args.tags) && args.tags.length ? args.tags.map((t) => applyPlaceholders(String(t), cfg, args.project_dir)) : null;
  let match = args.tags_match;
  if (!tags && cfg.recallTags.length) {
    tags = cfg.recallTags.map((t) => applyPlaceholders(t, cfg, args.project_dir));
    if (!match) match = cfg.recallTagsMatch;
  }
  if (tags) tags = expandRecallTagGroups(tags, cfg.recallTagGroups.map((g) => g.map((t) => applyPlaceholders(t, cfg, args.project_dir))), match || cfg.recallTagsMatch);

  let scopeTags = null;
  if (cfg.projectScoping) {
    scopeTags = scopeReadTags(args, cfg);
    if (scopeTags === null && isRecall && !(Array.isArray(args.types) && args.types.length)) {
      body.types = ["observation", "world", "experience"];
    }
  }
  const exclude = isRecall ? cfg.recallExcludeTags : [];
  if (exclude.length) {
    // tags and tag_groups are exclusive on the wire; move include filters into groups.
    const groups = [];
    if (tags && tags.length) groups.push({ tags, match: match || "any" });
    if (scopeTags) groups.push({ tags: scopeTags, match: "any_strict" });
    groups.push({ not: { tags: exclude, match: "any_strict" } });
    body.tag_groups = groups;
    return;
  }
  if (scopeTags) {
    // Scope is a strict any-match. Caller tags, if any, are ANDed via tag_groups.
    if (tags && tags.length) {
      body.tag_groups = [{ tags, match: match || "any" }, { tags: scopeTags, match: "any_strict" }];
    } else {
      body.tags = scopeTags;
      body.tags_match = "any_strict";
    }
    return;
  }
  if (tags && tags.length) body.tags = tags;
  if (match) body.tags_match = match;
}

function stampMetadata(metadata, cfg, explicitDir, ident) {
  const base = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...metadata } : {};
  for (const [k, v] of Object.entries(cfg.retainMetadata || {})) {
    if (base[k] === undefined) base[k] = v;
  }
  const out = applyPlaceholdersDeep(base, cfg, explicitDir);
  if (cfg.projectScoping && ident) {
    out.cwd = ident.cwd || "";
    out.project_root = ident.root || "";
  }
  return Object.keys(out).length ? out : undefined;
}

function isApiJsonNotFound(err) {
  if (!(err instanceof ToolError)) return false;
  const status = err.details && err.details.status;
  if (status !== 404 && status !== 405) return false;
  const data = err.details && err.details.data;
  return Boolean(data && typeof data === "object" && !Array.isArray(data) && "detail" in data);
}

function sessionMessageText(m) {
  if (typeof m.content === "string") return m.content;
  if (m.content == null) return "";
  return JSON.stringify(m.content);
}

// Deterministic content-based ids: role + text + occurrence count (not index/timestamp).
function sessionMessages(messages) {
  const seen = new Map();
  return messages.map((m) => {
    const role = typeof m.role === "string" && m.role ? m.role : "user";
    const text = sessionMessageText(m);
    const key = crypto.createHash("sha1").update(role + "\n" + text).digest("hex").slice(0, 24);
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    const out = { id: typeof m.id === "string" && m.id ? m.id : "t:" + key + ":" + n, role, content: text };
    if (m.timestamp) out.timestamp = m.timestamp;
    if (Array.isArray(m.tool_calls)) out.tool_calls = m.tool_calls;
    return out;
  });
}

const SESSION_BATCH = 200;

function extractSources(basedOn) {
  const memories = basedOn && Array.isArray(basedOn.memories) ? basedOn.memories : [];
  return memories.map((m) => {
    if (typeof m === "string") return { id: m, document_id: null, type: null, text: "" };
    const text = typeof m.text === "string" ? m.text : "";
    return {
      id: m.id ?? null,
      document_id: m.document_id ?? null,
      type: m.type ?? m.fact_type ?? null,
      text: text.length > 500 ? text.slice(0, 500) : text,
    };
  });
}

// ---------- tool handlers ----------
async function runTool(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const cfg = getConfig();

  switch (name) {
    case "hindsight_retain": {
      const bank = resolveBank(args, cfg);
      let items;
      if (Array.isArray(args.items) && args.items.length > 0) {
        items = args.items.map((it) => {
          if (!it || typeof it.content !== "string" || !it.content.trim()) {
            throw new ToolError("invalid_args", "Each item in 'items' must have a non-empty string 'content'");
          }
          const mergedTags = Array.isArray(it.tags) ? it.tags : (cfg.defaultRetainTags.length ? cfg.defaultRetainTags : undefined);
          const item = { content: it.content };
          if (it.context ?? cfg.defaultRetainContext) item.context = it.context ?? cfg.defaultRetainContext;
          if (it.timestamp) item.timestamp = it.timestamp;
          if (it.document_id) item.document_id = disambiguateDocId(String(it.document_id));
          if (mergedTags) item.tags = mergedTags.map((t) => applyPlaceholders(t, cfg, args.project_dir));
          if (it.metadata) item.metadata = it.metadata;
          if (it.observation_scopes) item.observation_scopes = it.observation_scopes;
          const ents = normalizeEntities(it.entities ?? args.entities);
          if (ents) item.entities = ents;
          item.__explicitTags = Array.isArray(it.tags);
          if (it.strategy) item.strategy = it.strategy;
          if (it.update_mode) item.update_mode = it.update_mode;
          return item;
        });
      } else {
        if (typeof args.content !== "string" || !args.content.trim()) {
          throw new ToolError("invalid_args", "Provide either 'content' (non-empty string) or 'items' (non-empty array)");
        }
        const item = { content: args.content };
        const ctx = args.context ?? cfg.defaultRetainContext;
        if (ctx) item.context = ctx;
        if (args.timestamp) item.timestamp = args.timestamp;
        if (args.document_id) item.document_id = disambiguateDocId(String(args.document_id));
        const tags = Array.isArray(args.tags) ? args.tags : (cfg.defaultRetainTags.length ? cfg.defaultRetainTags : undefined);
        if (tags) item.tags = tags.map((t) => applyPlaceholders(t, cfg, args.project_dir));
        if (args.metadata) item.metadata = args.metadata;
        if (args.observation_scopes) item.observation_scopes = args.observation_scopes;
        const ents = normalizeEntities(args.entities);
        if (ents) item.entities = ents;
        if (args.strategy) item.strategy = args.strategy;
        if (args.update_mode) item.update_mode = args.update_mode;
        items = [item];
      }
      for (const item of items) {
        delete item.__explicitTags;
        if (cfg.projectScoping) {
          const scoped = scopeWrite(item.tags, cfg, args.project_dir);
          item.tags = scoped.tags;
          if (!item.observation_scopes) item.observation_scopes = scoped.observation_scopes;
          item.metadata = stampMetadata(item.metadata, cfg, args.project_dir, scoped.ident);
        } else {
          const md = stampMetadata(item.metadata, cfg, args.project_dir, null);
          if (md) item.metadata = md;
        }
      }
      const body = { items, async: Boolean(args.async) };
      if (Array.isArray(args.document_tags) && args.document_tags.length > 0) body.document_tags = args.document_tags.map((t) => applyPlaceholders(t, cfg, args.project_dir));
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories`, { body });
      return {
        success: Boolean(data?.success ?? true),
        bank_id: data?.bank_id ?? bank,
        items_count: data?.items_count ?? items.length,
        is_async: Boolean(data?.is_async ?? args.async),
        operation_id: data?.operation_id ?? null,
        operation_ids: data?.operation_ids ?? null,
        usage: data?.usage ?? null,
      };
    }

    case "hindsight_recall": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      const body = {
        query: args.query,
        budget: args.budget || "mid",
        max_tokens: args.max_tokens || 4096,
      };
      if (Array.isArray(args.types) && args.types.length > 0) body.types = args.types;
      applyReadFilters(body, args, cfg, { isRecall: true });
      if (args.temporal_window) body.temporal_window = args.temporal_window;
      if (args.query_timestamp) body.query_timestamp = args.query_timestamp;
      if (typeof args.prefer_observations === "boolean") body.prefer_observations = args.prefer_observations;
      if (args.include_entities === true) body.include = { entities: { max_tokens: 500 } };
      else if (args.include_entities === false) body.include = { entities: null };

      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/recall`, { body });
      const results = Array.isArray(data?.results) ? data.results.map(shapeMemory) : [];
      const out = { bank_id: bank, count: results.length, results };
      if (args.include_entities !== false && data?.entities && Object.keys(data.entities).length) out.entities = data.entities;
      return out;
    }

    case "hindsight_reflect": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      const body = {
        query: args.query,
        budget: args.budget || "low",
        max_tokens: args.max_tokens || 4096,
      };
      if (args.context) body.context = args.context;
      applyReadFilters(body, args, cfg, { isRecall: false });
      if (Array.isArray(args.fact_types) && args.fact_types.length > 0) body.fact_types = args.fact_types;
      const wantSources = typeof args.include_sources === "boolean" ? args.include_sources : cfg.reflectIncludeSources;
      if (wantSources) body.include = { ...(body.include || {}), facts: {} };
      if (typeof args.abstain === "boolean") body.abstain = args.abstain;
      if (typeof args.apply_all_directives === "boolean") body.apply_all_directives = args.apply_all_directives;
      if (args.response_schema) body.response_schema = args.response_schema;

      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/reflect`, {
        body,
        timeoutSecs: Math.max(cfg.timeoutSecs, 60),
      });
      const reflected = {
        bank_id: bank,
        text: data?.text ?? "",
        abstained: Boolean(data?.abstained ?? false),
        based_on: data?.based_on ?? null,
        structured_output: data?.structured_output ?? null,
        usage: data?.usage ?? null,
      };
      if (wantSources) {
        reflected.answer = reflected.text;
        reflected.sources = extractSources(data?.based_on);
      }
      return reflected;
    }

    case "hindsight_list_memories": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/memories/list`, {
        query: {
          q: args.q,
          type: args.type,
          consolidation_state: args.consolidation_state,
          state: args.state,
          document_id: args.document_id,
          entity_id: args.entity_id,
          tags: args.tags,
          tags_match: args.tags_match,
          start_date: args.start_date,
          end_date: args.end_date,
          limit: args.limit ?? 50,
          offset: args.offset ?? 0,
        },
      });
      const items = Array.isArray(data?.items) ? data.items.map(shapeMemory) : [];
      const offset = args.offset ?? 0;
      const total = data?.total ?? items.length;
      const out = { bank_id: bank, total, count: items.length, offset, items };
      if (items.length > 0 && offset + items.length < total) out.next_offset = offset + items.length;
      return out;
    }

    case "hindsight_invalidate_memories": {
      const bank = resolveBank(args, cfg);
      if (!Array.isArray(args.memory_ids) || args.memory_ids.length === 0) {
        throw new ToolError("invalid_args", "'memory_ids' must be a non-empty array");
      }
      const body = { memory_ids: args.memory_ids };
      if (args.reason) body.reason = args.reason;
      if (args.memory_ids.length > 1000) {
        throw new ToolError("invalid_args", "'memory_ids' accepts at most 1000 IDs per call");
      }
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/memories/invalidate`, { body });
      const results = Array.isArray(data?.results) ? data.results : [];
      const summary = {};
      for (const r of results) summary[r?.status ?? "unknown"] = (summary[r?.status ?? "unknown"] || 0) + 1;
      return { bank_id: bank, summary, results, ...(data && !Array.isArray(data?.results) ? data : {}) };
    }

    case "hindsight_list_pages": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/tree`);
      return { bank_id: bank, tree: data };
    }

    case "hindsight_search_pages": {
      const bank = resolveBank(args, cfg);
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new ToolError("invalid_args", "'query' is required");
      }
      let floors = cfg.pageSearchMinScores;
      if (args.min_scores !== undefined) floors = resolvePageSearchMinScores(args.min_scores, "min_scores");
      const query = { q: args.query, limit: args.limit ?? 10 };
      if (floors) query.min_scores = JSON.stringify(floors);
      let data;
      try {
        data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/search`, { query });
      } catch (e) {
        const detail = e instanceof ToolError ? JSON.stringify(e.details?.data ?? e.message) : "";
        if (floors && e instanceof ToolError && e.details?.status === 400 && detail.includes("min_scores")) {
          delete query.min_scores;
          data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/search`, { query });
        } else {
          throw e;
        }
      }
      return { bank_id: bank, ...data };
    }

    case "hindsight_read_page": {
      const bank = resolveBank(args, cfg);
      if (!args.page_id) throw new ToolError("invalid_args", "'page_id' is required");
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/pages/${encodeSegment(args.page_id)}`);
      return { bank_id: bank, page: data };
    }

    case "hindsight_create_page": {
      const bank = resolveBank(args, cfg);
      if (!args.name || !args.source_query) {
        throw new ToolError("invalid_args", "'name' and 'source_query' are required");
      }
      const body = { name: args.name, source_query: args.source_query };
      if (args.parent_id) body.parent_id = args.parent_id;
      if (Array.isArray(args.tags) && args.tags.length > 0) body.tags = args.tags;
      if (args.max_tokens) body.max_tokens = args.max_tokens;
      const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/pages`, { body });
      return { bank_id: bank, page: data };
    }

    case "hindsight_refresh_mental_model": {
      const bank = resolveBank(args, cfg);
      if (!args.mental_model_id) throw new ToolError("invalid_args", "'mental_model_id' is required");
      if (args.mode && args.mode !== "full") {
        throw new ToolError("invalid_args", "'mode' must be 'full' (or omitted to use the configured mode)");
      }
      const data = await hsFetch(
        cfg,
        "POST",
        `/v1/default/banks/${encodeSegment(bank)}/mental-models/${encodeSegment(args.mental_model_id)}/refresh`,
        args.mode ? { body: { mode: args.mode } } : {}
      );
      return { bank_id: bank, mental_model_id: args.mental_model_id, ...data };
    }

    case "hindsight_directives": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/directives`, {
          query: { active_only: args.include_inactive ? "false" : undefined, limit: 1000 },
        });
        const out = { bank_id: bank };
        const items = Array.isArray(data?.items) ? data.items.map(shapeDirective) : Array.isArray(data) ? data.map(shapeDirective) : [];
        return { ...out, total: data?.total ?? items.length, count: items.length, directives: items };
      }
      if (action === "create") {
        if (!args.name || !args.content) throw new ToolError("invalid_args", "'name' and 'content' are required for action='create'");
        const body = { name: args.name, content: args.content };
        if (typeof args.priority === "number") body.priority = args.priority;
        if (typeof args.is_active === "boolean") body.is_active = args.is_active;
        if (Array.isArray(args.tags)) body.tags = args.tags;
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/directives`, { body });
        return { bank_id: bank, directive: shapeDirective(data) };
      }
      if (action === "delete") {
        if (!args.directive_id) throw new ToolError("invalid_args", "'directive_id' is required for action='delete'");
        const data = await hsFetch(cfg, "DELETE", `/v1/default/banks/${encodeSegment(bank)}/directives/${encodeSegment(args.directive_id)}`);
        return { bank_id: bank, deleted: true, directive_id: args.directive_id, result: data };
      }
      throw new ToolError("invalid_args", `Unknown directives action: ${action}`);
    }

    case "hindsight_health": {
      const bank = resolveBank(args, cfg);
      const includeStats = args.include_stats !== false;
      const checkLlm = Boolean(args.check_llm);

      const safe = async (fn) => {
        try {
          return { ok: true, data: await fn() };
        } catch (e) {
          return {
            ok: false,
            error: e && e.message ? e.message : String(e),
            category: e instanceof ToolError ? e.category : "internal",
            status: e instanceof ToolError ? e.details?.status : undefined,
          };
        }
      };

      const [live, ready, versionV1] = await Promise.all([
        safe(() => hsFetch(cfg, "GET", "/health/live")),
        safe(() => hsFetch(cfg, "GET", "/health/ready")),
        safe(() => hsFetch(cfg, "GET", "/v1/version")),
      ]);
      const version = versionV1.ok ? versionV1 : await safe(() => hsFetch(cfg, "GET", "/version"));

      const [stats, llmHealth] = await Promise.all([
        includeStats ? safe(() => hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/stats`)) : Promise.resolve(null),
        checkLlm ? safe(() => hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/health/llm`)) : Promise.resolve(null),
      ]);

      const warnings = [];
      if (!live.ok) warnings.push("Liveness probe failed: " + live.error);
      if (!ready.ok) warnings.push("Readiness probe (DB) failed: " + ready.error);
      if (stats && stats.ok && stats.data) {
        if ((stats.data.failed_operations ?? 0) > 0) warnings.push(`${stats.data.failed_operations} failed async operations — run hindsight_operations(action='list', status='failed')`);
        if ((stats.data.failed_consolidation ?? 0) > 0) warnings.push(`${stats.data.failed_consolidation} failed consolidations — consider hindsight_consolidate(action='recover')`);
        if ((stats.data.pending_consolidation ?? 0) > 100) warnings.push(`${stats.data.pending_consolidation} memories awaiting consolidation — consider hindsight_consolidate(action='trigger')`);
        if ((stats.data.paused_mental_models ?? 0) > 0) warnings.push(`${stats.data.paused_mental_models} paused mental models`);
      }
      let bankExists;
      if (stats) {
        if (stats.ok) bankExists = true;
        else if (stats.status === 404) {
          bankExists = false;
          warnings.push("Bank '" + bank + "' does not exist yet — it is created by the first hindsight_retain, or explicitly with hindsight_setup_bank. Check HINDSIGHT_BANK_ID for typos.");
        } else {
          warnings.push("Bank stats unavailable: " + stats.error);
        }
      }
      if (stats && !stats.ok && stats.category === "auth") warnings.push("Authentication failed while reading bank stats — check HINDSIGHT_API_KEY.");
      if (llmHealth && !llmHealth.ok) warnings.push("LLM health probe failed: " + llmHealth.error);
      if (llmHealth && llmHealth.ok && Array.isArray(llmHealth.data?.operations)) {
        for (const op of llmHealth.data.operations) {
          if (!op.ok) warnings.push(`LLM check failed for ${op.operation}: ${op.status}`);
        }
      }

      return {
        ok: live.ok && ready.ok && (!llmHealth || (llmHealth.ok && (llmHealth.data?.operations || []).every((o) => o.ok))),
        api_url: cfg.apiUrl,
        auth_configured: Boolean(cfg.apiKey),
        bank_id: bank,
        ...(bankExists !== undefined ? { bank_exists: bankExists } : {}),
        live: live.ok ? live.data : { ok: false, error: live.error },
        ready: ready.ok ? ready.data : { ok: false, error: ready.error },
        api_version: version.ok ? (version.data?.api_version ?? null) : null,
        features: version.ok ? (version.data?.features ?? null) : null,
        stats: stats ? (stats.ok ? stats.data : { error: stats.error }) : undefined,
        llm_health: llmHealth ? (llmHealth.ok ? llmHealth.data : { error: llmHealth.error }) : undefined,
        warnings,
      };
    }

    case "hindsight_list_banks": {
      const offset = args.offset ?? 0;
      const data = await hsFetch(cfg, "GET", "/v1/default/banks", {
        query: { q: args.q, limit: args.limit ?? 100, offset },
      });
      const banks = Array.isArray(data?.banks) ? data.banks : Array.isArray(data) ? data : [];
      const total = data?.total ?? banks.length;
      const out = { count: banks.length, total, offset, banks };
      if (banks.length > 0 && offset + banks.length < total) out.next_offset = offset + banks.length;
      return out;
    }

    case "hindsight_setup_bank": {
      const bank = resolveBank(args, cfg);
      const body = {};
      for (const k of ["name", "reflect_mission", "retain_mission", "observations_mission"]) {
        if (args[k] !== undefined) {
          if (typeof args[k] !== "string") throw new ToolError("invalid_args", "'" + k + "' must be a string");
          body[k] = args[k];
        }
      }
      for (const k of ["disposition_skepticism", "disposition_literalism", "disposition_empathy"]) {
        if (args[k] !== undefined) {
          const v = args[k];
          if (!Number.isInteger(v) || v < 1 || v > 5) throw new ToolError("invalid_args", "'" + k + "' must be an integer from 1 to 5");
          body[k] = v;
        }
      }
      const profile = await hsFetch(cfg, "PUT", "/v1/default/banks/" + encodeSegment(bank), { body });
      let stats = null;
      try {
        stats = await hsFetch(cfg, "GET", "/v1/default/banks/" + encodeSegment(bank) + "/stats");
      } catch (e) {
        stats = { error: e && e.message ? e.message : String(e) };
      }
      return {
        bank_id: profile?.bank_id ?? bank,
        name: profile?.name ?? null,
        mission: profile?.mission ?? profile?.background ?? null,
        disposition: profile?.disposition ?? null,
        applied: body,
        stats,
      };
    }

    case "hindsight_bank_stats": {
      const bank = resolveBank(args, cfg);
      return await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/stats`);
    }

    case "hindsight_operations": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/operations`, {
          query: { status: args.status, type: args.type, limit: args.limit ?? 25, offset: args.offset ?? 0 },
        });
        const ops = Array.isArray(data?.operations) ? data.operations.map(shapeOperation) : [];
        return { bank_id: bank, total: data?.total ?? ops.length, count: ops.length, operations: ops };
      }
      if (!args.operation_id) throw new ToolError("invalid_args", `'operation_id' is required for action='${action}'`);
      const opPath = `/v1/default/banks/${encodeSegment(bank)}/operations/${encodeSegment(args.operation_id)}`;
      if (action === "get") {
        const data = await hsFetch(cfg, "GET", opPath);
        return { bank_id: bank, operation: shapeOperation(data) };
      }
      if (action === "retry") {
        const data = await hsFetch(cfg, "POST", opPath + "/retry");
        return { bank_id: bank, operation_id: args.operation_id, retried: true, result: data };
      }
      if (action === "cancel") {
        const data = await hsFetch(cfg, "DELETE", opPath);
        return { bank_id: bank, operation_id: args.operation_id, cancelled: true, result: data };
      }
      throw new ToolError("invalid_args", `Unknown operations action: ${action}`);
    }

    case "hindsight_consolidate": {
      const bank = resolveBank(args, cfg);
      if (args.action === "trigger") {
        const body = Array.isArray(args.observation_scopes) ? { observation_scopes: args.observation_scopes } : {};
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/consolidate`, { body });
        return { bank_id: bank, action: "trigger", ...data };
      }
      if (args.action === "recover") {
        const data = await hsFetch(cfg, "POST", `/v1/default/banks/${encodeSegment(bank)}/consolidation/recover`);
        return { bank_id: bank, action: "recover", ...data };
      }
      throw new ToolError("invalid_args", `Unknown consolidate action: ${args.action}`);
    }

    case "hindsight_documents": {
      const bank = resolveBank(args, cfg);
      const action = args.action;
      if (action === "list") {
        const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/documents`, {
          query: { q: args.q, tags: args.tags, limit: args.limit ?? 25, offset: args.offset ?? 0 },
        });
        return { bank_id: bank, total: data?.total ?? (data?.items?.length ?? 0), items: data?.items ?? [] };
      }
      if (!args.document_id) throw new ToolError("invalid_args", `'document_id' is required for action='${action}'`);
      const docPath = `/v1/default/banks/${encodeSegment(bank)}/documents/${encodeDocPath(args.document_id)}`;
      if (action === "get") {
        return { bank_id: bank, document: await hsFetch(cfg, "GET", docPath) };
      }
      if (action === "reprocess") {
        const data = await hsFetch(cfg, "POST", docPath + "/reprocess");
        return { bank_id: bank, document_id: args.document_id, reprocessed: true, result: data };
      }
      if (action === "delete") {
        const data = await hsFetch(cfg, "DELETE", docPath);
        return { bank_id: bank, document_id: args.document_id, deleted: true, result: data };
      }
      throw new ToolError("invalid_args", `Unknown documents action: ${action}`);
    }

    case "hindsight_bank_config": {
      const bank = resolveBank(args, cfg);
      if (args.action === "get") {
        return await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/config`);
      }
      if (args.action === "update") {
        if (!args.updates || typeof args.updates !== "object" || Object.keys(args.updates).length === 0) {
          throw new ToolError("invalid_args", "'updates' must be a non-empty object for action='update'");
        }
        return await hsFetch(cfg, "PATCH", `/v1/default/banks/${encodeSegment(bank)}/config`, {
          body: { updates: args.updates },
        });
      }
      throw new ToolError("invalid_args", `Unknown bank_config action: ${args.action}`);
    }

    case "hindsight_llm_requests": {
      const bank = resolveBank(args, cfg);
      const data = await hsFetch(cfg, "GET", `/v1/default/banks/${encodeSegment(bank)}/llm-requests`, {
        query: {
          status: args.status,
          operation: args.operation,
          provider: args.provider,
          trace_id: args.trace_id,
          document_id: args.document_id,
          limit: args.limit ?? 25,
          offset: args.offset ?? 0,
        },
      });
      return { bank_id: bank, ...data };
    }


    case "hindsight_ingest_document": {
      const bank = resolveBank(args, cfg);
      if (typeof args.title !== "string" || !args.title.trim()) throw new ToolError("invalid_args", "'title' is required");
      if (typeof args.content !== "string" || !args.content.trim()) throw new ToolError("invalid_args", "'content' is required");
      const docId = args.document_id ? disambiguateDocId(String(args.document_id)) : slugTitle(args.title.trim());
      const item = { content: args.content, document_id: docId, context: args.context || "ingested document" };
      let tags = Array.isArray(args.tags) ? args.tags.map((t) => applyPlaceholders(String(t), cfg, args.project_dir)) : [...cfg.defaultRetainTags];
      tags = [...new Set([...tags, "source:upload"])];
      let ident = null;
      if (cfg.projectScoping) {
        const scoped = scopeWrite(tags, cfg, args.project_dir);
        tags = scoped.tags;
        item.observation_scopes = scoped.observation_scopes;
        ident = scoped.ident;
      }
      item.tags = tags;
      const md = stampMetadata({ ...(args.metadata || {}), title: args.title.trim() }, cfg, args.project_dir, ident);
      if (md) item.metadata = md;
      const ents = normalizeEntities(args.entities);
      if (ents) item.entities = ents;
      const data = await hsFetch(cfg, "POST", "/v1/default/banks/" + encodeSegment(bank) + "/memories", { body: { items: [item], async: Boolean(args.async) } });
      return {
        bank_id: bank,
        document_id: docId,
        success: Boolean(data?.success ?? true),
        operation_id: data?.operation_id ?? null,
        entities_sent: ents ? ents.length : 0,
        note: "Re-saving a title with unchanged content does not re-apply new entities until the document is reprocessed (hindsight_documents action=reprocess).",
      };
    }

    case "hindsight_append_session": {
      const bank = resolveBank(args, cfg);
      if (typeof args.session_id !== "string" || !args.session_id.trim()) throw new ToolError("invalid_args", "'session_id' is required");
      if (!Array.isArray(args.messages) || args.messages.length === 0) throw new ToolError("invalid_args", "'messages' must be a non-empty array");
      for (const m of args.messages) {
        if (!m || typeof m !== "object" || Array.isArray(m)) throw new ToolError("invalid_args", "Each message must be an object { role, content }");
      }
      const sessionId = args.session_id.trim();
      const messages = sessionMessages(args.messages);

      let tags = Array.isArray(args.tags) ? args.tags.map((t) => applyPlaceholders(String(t), cfg, args.project_dir)) : [...cfg.defaultRetainTags];
      let observationScopes = args.observation_scopes;
      let ident = null;
      if (cfg.projectScoping) {
        const scoped = scopeWrite(tags, cfg, args.project_dir);
        tags = scoped.tags;
        if (!observationScopes) observationScopes = scoped.observation_scopes;
        ident = scoped.ident;
      }
      const metadata = stampMetadata(args.metadata, cfg, args.project_dir, ident);
      const sessionOpts = args.session && typeof args.session === "object" && !Array.isArray(args.session) ? { ...args.session } : {};
      if (tags.length) sessionOpts.tags = tags;
      if (observationScopes) sessionOpts.observation_scopes = observationScopes;
      if (metadata) sessionOpts.metadata = { ...(sessionOpts.metadata || {}), ...metadata };

      const retainFallback = async (reason) => {
        const items = messages.map((m) => {
          const item = {
            content: m.role + ": " + m.content,
            document_id: "session:" + sessionId,
            context: cfg.defaultRetainContext || "session",
          };
          if (m.timestamp) item.timestamp = m.timestamp;
          if (tags.length) item.tags = tags;
          if (observationScopes) item.observation_scopes = observationScopes;
          if (metadata) item.metadata = metadata;
          return item;
        });
        const data = await hsFetch(cfg, "POST", "/v1/default/banks/" + encodeSegment(bank) + "/memories", { body: { items, async: false } });
        return {
          bank_id: bank,
          session_id: sessionId,
          via: "retain_fallback",
          reason,
          messages_sent: items.length,
          thoughts: [],
          checking: false,
          result: { success: Boolean(data?.success ?? true), items_count: data?.items_count ?? items.length },
        };
      };

      if (!cfg.sessionsApi) return await retainFallback("sessionsApi is disabled (sessionsApi: false / HINDSIGHT_SESSIONS_API=false); wrote per-turn retains");

      const thoughts = [];
      let checking = false;
      let batches = 0;
      for (let i = 0; i < messages.length; i += SESSION_BATCH) {
        const slice = messages.slice(i, i + SESSION_BATCH);
        const last = i + SESSION_BATCH >= messages.length;
        const body = { messages: slice };
        if (last && args.turn_end === true) body.turn_end = true;
        if (args.acked_thought !== undefined) body.acked_thought = args.acked_thought;
        if (Object.keys(sessionOpts).length) body.session = sessionOpts;
        try {
          const data = await hsFetch(cfg, "POST", "/v1/default/banks/" + encodeSegment(bank) + "/sessions/" + encodeSegment(sessionId), { body });
          batches++;
          if (Array.isArray(data?.thoughts)) thoughts.push(...data.thoughts);
          if (data?.checking === true) checking = true;
        } catch (e) {
          if (isApiJsonNotFound(e)) {
            return await retainFallback("Sessions API returned HTTP " + e.details.status + " with a JSON API error; fell back to per-turn retain");
          }
          if (e instanceof ToolError && (e.details?.status === 404 || e.details?.status === 405)) {
            throw new ToolError(
              "sessions_unavailable",
              "Sessions API returned HTTP " + e.details.status + " but the body is not a Hindsight JSON error (likely a proxy or gateway). Not falling back to retain, to avoid silently downgrading or duplicating writes. " + e.message,
              e.details
            );
          }
          throw e;
        }
      }
      return {
        bank_id: bank,
        session_id: sessionId,
        via: "sessions_api",
        batches,
        messages_sent: messages.length,
        message_ids: messages.map((m) => m.id),
        thoughts,
        checking,
      };
    }

    default:
      throw new ToolError("not_found", `Unknown tool: ${name}`);
  }
}

// ---------- context-window protection ----------
// Structurally shrinks a tool result so its pretty-printed JSON fits maxChars, keeping the
// output valid JSON and describing exactly what was cut.
function capResponse(value, maxChars) {
  let text = JSON.stringify(value, null, 2) ?? "null";
  if (text.length <= maxChars) return text;
  const originalChars = text.length;
  const clone = JSON.parse(text);

  const collect = (node, path, arrays, strings) => {
    if (Array.isArray(node)) {
      arrays.push({ node, path });
      node.forEach((v, i) => collect(v, `${path}[${i}]`, arrays, strings));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) collect(v, path ? `${path}.${k}` : k, arrays, strings);
    } else if (typeof node === "string") {
      strings.push({ path });
    }
  };

  const notes = [];
  // 1. Trim long arrays from the end (largest first), down to a floor of 1 item.
  for (let round = 0; round < 200; round++) {
    text = JSON.stringify(clone, null, 2);
    if (text.length <= maxChars) break;
    const arrays = [];
    collect(clone, "", arrays, []);
    const candidates = arrays.filter((a) => a.node.length > 1).sort((a, b) => b.node.length - a.node.length);
    if (!candidates.length) break;
    const target = candidates[0];
    const size = JSON.stringify(target.node, null, 2).length;
    const keep = Math.max(1, Math.floor(target.node.length * Math.max(0.1, (maxChars * 0.8) / Math.max(size, 1))));
    const newLen = Math.min(target.node.length - 1, keep);
    const dropped = target.node.length - newLen;
    target.node.length = newLen;
    const existing = notes.find((n) => n.path === (target.path || "$") && n.kind === "array");
    if (existing) existing.omitted += dropped;
    else notes.push({ kind: "array", path: target.path || "$", omitted: dropped });
  }

  // 2. Trim long strings (largest first).
  for (let limit = 4000; ; limit = Math.floor(limit / 2)) {
    text = JSON.stringify(clone, null, 2);
    if (text.length <= maxChars || limit < 200) break;
    const walk = (node, path) => {
      if (Array.isArray(node)) node.forEach((v, i) => { node[i] = walk(v, `${path}[${i}]`) ?? v; });
      else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (typeof v === "string" && v.length > limit) {
            node[k] = v.slice(0, limit) + `… [truncated ${v.length - limit} of ${v.length} chars]`;
            notes.push({ kind: "string", path: path ? `${path}.${k}` : k });
          } else walk(v, path ? `${path}.${k}` : k);
        }
      }
      return undefined;
    };
    if (typeof clone === "string" && clone.length > limit) break;
    walk(clone, "");
  }

  text = JSON.stringify(clone, null, 2);
  const summary = {
    truncated: true,
    original_chars: originalChars,
    max_chars: maxChars,
    omitted_array_items: notes.filter((n) => n.kind === "array").map((n) => ({ path: n.path, omitted: n.omitted })),
    truncated_strings: [...new Set(notes.filter((n) => n.kind === "string").map((n) => n.path))].slice(0, 20),
    hint: "Response exceeded the context budget. Use smaller limit/offset pages, narrower filters (q, tags, status), or raise HINDSIGHT_MAX_RESPONSE_CHARS.",
  };
  if (text.length > maxChars) {
    // Last resort: return a JSON string preview.
    return JSON.stringify({ ...summary, preview: text.slice(0, Math.max(500, maxChars - 1500)) }, null, 2);
  }
  if (clone && typeof clone === "object" && !Array.isArray(clone)) {
    return JSON.stringify({ ...clone, _truncation: summary }, null, 2);
  }
  return JSON.stringify({ result: clone, _truncation: summary }, null, 2);
}

// ---------- MCP stdio JSON-RPC loop ----------

function listTools() {
  let cfg;
  try { cfg = getConfig(); } catch { return TOOLS; }
  if (!cfg.projectScoping) return TOOLS;
  const tools = JSON.parse(JSON.stringify(TOOLS));
  for (const t of tools) {
    const props = t.inputSchema && t.inputSchema.properties;
    if (!props) continue;
    if (t.name === "hindsight_retain" || t.name === "hindsight_ingest_document" || t.name === "hindsight_append_session") {
      if (props.tags) props.tags.description = "Use one project:<owner:repo> for project facts, or scope:global ONLY for shared preferences. Omit to use the current project (scope:unassigned outside a project). A write with both, or with multiple project:* tags, is rejected. Tags are retrieval hygiene, not authorization.";
    }
    if (t.name === "hindsight_recall" || t.name === "hindsight_reflect") {
      props.scope = { type: "string", enum: ["current", "global", "all"], description: "Default current: current project plus scope:global. global: shared only. all: no project tag filter. Tags are retrieval hygiene, not authorization." };
      props.project = { type: "string", description: "Optional project name to read instead of the current project (plus scope:global). Only with scope=current." };
    }
  }
  return tools;
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}
function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(msg) {
  if (Array.isArray(msg)) return rpcError(null, -32600, "Invalid Request: JSON-RPC batching is not supported by MCP");
  if (!msg || typeof msg !== "object") return rpcError(null, -32600, "Invalid Request");
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  if (msg.jsonrpc !== "2.0" || typeof method !== "string") {
    if (!isNotification) rpcError(id, -32600, "Invalid Request: expected jsonrpc '2.0' and a string method");
    return;
  }

  switch (method) {
    case "initialize": {
      if (isNotification) return;
      const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : null;
      const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return result(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      if (isNotification) return;
      return result(id, {});
    case "tools/list":
      return result(id, { tools: listTools() });
    case "tools/call": {
      if (isNotification) return;
      const toolName = params && params.name;
      const toolArgs = params && params.arguments;
      if (typeof toolName !== "string" || !toolName) {
        return rpcError(id, -32602, "Invalid params: tools/call requires a string 'name'");
      }
      if (!TOOLS.some((t) => t.name === toolName)) {
        return rpcError(id, -32602, "Unknown tool: " + toolName);
      }
      if (toolArgs !== undefined && (toolArgs === null || typeof toolArgs !== "object" || Array.isArray(toolArgs))) {
        return rpcError(id, -32602, "Invalid params: 'arguments' must be an object");
      }
      let maxChars = DEFAULT_MAX_RESPONSE_CHARS;
      try {
        maxChars = getConfig().maxResponseChars;
      } catch {}
      try {
        const out = await runTool(toolName, toolArgs);
        return result(id, {
          content: [{ type: "text", text: capResponse(out, maxChars) }],
          isError: false,
        });
      } catch (e) {
        const payload = {
          error: e instanceof ToolError ? e.category : "internal",
          message: e && e.message ? e.message : String(e),
          ...(e instanceof ToolError && e.details ? { details: e.details } : {}),
        };
        return result(id, {
          content: [{ type: "text", text: capResponse(payload, maxChars) }],
          isError: true,
        });
      }
    }
    default:
      if (!isNotification) rpcError(id, -32601, "Method not found: " + method);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      rpcError(null, -32700, "Parse error");
      continue;
    }
    inFlight++;
    Promise.resolve(handle(msg))
      .catch((e) => {
        if (msg && msg.id != null) rpcError(msg.id, -32603, String((e && e.message) || e));
      })
      .finally(() => { inFlight--; });
  }
});
let inFlight = 0;
process.stdin.on("end", () => {
  const wait = () => (inFlight > 0 ? setTimeout(wait, 20) : process.exit(0));
  wait();
});
