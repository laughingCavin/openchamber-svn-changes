// service/main.ts
import http from "node:http";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
var MAX_OUTPUT = 4e5;
var TIMEOUT_MS = 12e4;
var EDIT_STORE = join(homedir(), ".openchamber-svn-changes", "edits");
function decodeBuf(b) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    try {
      return new TextDecoder("gbk").decode(b);
    } catch {
      return b.toString("latin1");
    }
  }
}
function runProgram(program, args, cwd) {
  return new Promise((resolve) => {
    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    let truncated = false;
    let child;
    try {
      child = spawn(program, args, { cwd, windowsHide: true });
    } catch (e) {
      resolve({ code: -1, out: "", err: String(e), truncated: false });
      return;
    }
    const timer = setTimeout(() => {
      truncated = true;
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }, TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      if (out.length >= MAX_OUTPUT) {
        truncated = true;
        return;
      }
      const room = MAX_OUTPUT - out.length;
      if (d.length > room) {
        out = Buffer.concat([out, d.subarray(0, room)]);
        truncated = true;
      } else {
        out = Buffer.concat([out, d]);
      }
    });
    child.stderr.on("data", (d) => {
      if (err.length < 2e4) err = Buffer.concat([err, d]);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: "", err: String(e?.message ?? e), truncated });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: decodeBuf(out), err: decodeBuf(err), truncated });
    });
  });
}
function runSvn(args, cwd) {
  return runProgram("svn", args, cwd);
}
function isAbsolutePath(p) {
  return typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}
function xmlUnescape(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function parseStatusXml(xml) {
  const entries = [];
  const re = /<entry\s+path="([^"]+)">([\s\S]*?)<\/entry>/g;
  let m;
  let truncated = false;
  while (m = re.exec(xml)) {
    const path = xmlUnescape(m[1]);
    const inner = m[2];
    const st = inner.match(/<wc-status[^>]*\sitem="([a-z-]+)"/);
    const item = st ? st[1] : "unknown";
    if (item === "none" || item === "external") continue;
    if (entries.length >= 500) {
      truncated = true;
      break;
    }
    entries.push({ path, item });
  }
  return { entries, truncated };
}
function readSessionEdits(sessionId) {
  const heads = /* @__PURE__ */ new Map();
  if (existsSync(EDIT_STORE)) {
    for (const f of readdirSync(EDIT_STORE)) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const firstLine = readFileSync(join(EDIT_STORE, f), "utf8").split("\n").find((l) => l.trim());
        if (!firstLine) continue;
        const head = JSON.parse(firstLine.replace(/^\uFEFF/, ""));
        const sid = typeof head.sessionId === "string" ? head.sessionId : "";
        const parent = typeof head.parentId === "string" && head.parentId ? head.parentId : null;
        if (sid) heads.set(f, { sid, parent });
      } catch {
      }
    }
  }
  const wanted = /* @__PURE__ */ new Set([String(sessionId)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { sid, parent } of heads.values()) {
      if (parent && wanted.has(parent) && !wanted.has(sid)) {
        wanted.add(sid);
        changed = true;
      }
    }
  }
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const readOne = (f) => {
    const full = join(EDIT_STORE, f);
    if (!existsSync(full)) return;
    for (const line of readFileSync(full, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line.replace(/^\uFEFF/, ""));
        const key = typeof e.callId === "string" && e.callId ? `c:${e.callId}` : `r:${f}:${out.length}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
      } catch {
      }
    }
  };
  for (const [f, info] of heads) {
    if (wanted.has(info.sid)) readOne(f);
  }
  readOne(`${String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
  out.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  return out.slice(0, 200);
}
var route = async (method, path, body) => {
  if (path === "/health") return { ok: true };
  if (method === "POST" && (path === "/svn-status" || path === "/svn-diff")) {
    let input = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const directory = String(input.directory ?? "");
    if (!isAbsolutePath(directory)) return { error: "absolute directory required" };
    const file = String(input.path ?? "");
    if (file && !isAbsolutePath(file) && file.includes("..")) return { error: "bad path" };
    if (path === "/svn-status" && Array.isArray(input.targets) && input.targets.length > 0) {
      const list = input.targets.map((x) => String(x)).filter((x) => x && !x.includes(".."));
      if (list.length === 0) return { directory, entries: [], truncated: false };
      const batches = [];
      let cur = [];
      let len = 0;
      for (const p of list) {
        if (cur.length > 0 && len + p.length + 1 > 6e3) {
          batches.push(cur);
          cur = [];
          len = 0;
        }
        cur.push(p);
        len += p.length + 1;
      }
      if (cur.length) batches.push(cur);
      const t02 = Date.now();
      const entries = [];
      let truncated = false;
      let firstErr = "";
      for (const batch of batches) {
        const r2 = await runSvn(["status", "--xml", "--non-interactive", ...batch], directory);
        if (r2.code !== 0 && r2.out.length === 0) {
          if (!firstErr) firstErr = r2.err || `svn exited with ${r2.code}`;
          continue;
        }
        const parsed = parseStatusXml(r2.out);
        entries.push(...parsed.entries);
        truncated = truncated || parsed.truncated || r2.truncated;
        if (entries.length >= 500) {
          truncated = true;
          break;
        }
      }
      if (entries.length === 0 && firstErr) return { error: firstErr, truncated };
      return { directory, entries, truncated, elapsedMs: Date.now() - t02 };
    }
    let args;
    if (path === "/svn-status") {
      args = [
        "status",
        "--xml",
        "--non-interactive",
        // Quick mode walks only the top level; full walks the entire tree,
        // which on huge working copies (tens of thousands of files) can
        // take minutes.
        ...input.depth === "immediates" ? ["--depth", "immediates"] : []
      ];
    } else {
      args = ["diff", "--internal-diff", "--non-interactive", ...file ? [file] : []];
    }
    const t0 = Date.now();
    const r = await runSvn(args, directory);
    if (r.code !== 0 && r.out.length === 0) {
      return { error: r.err || `svn exited with ${r.code}`, truncated: r.truncated };
    }
    if (path === "/svn-status") {
      const { entries, truncated } = parseStatusXml(r.out);
      if (entries.length === 0 && /W155007|E155007|not a working copy/i.test(r.err)) {
        return { error: "\u6B64\u76EE\u5F55\u4E0D\u662F SVN \u5DE5\u4F5C\u526F\u672C\uFF08\u6CA1\u6709 .svn \u5143\u6570\u636E\uFF09" };
      }
      return { directory, entries, truncated: truncated || r.truncated, elapsedMs: Date.now() - t0 };
    }
    return { directory, file: file || null, diff: r.out, truncated: r.truncated, elapsedMs: Date.now() - t0 };
  }
  if (method === "POST" && path === "/session-edits") {
    let input = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    return { sessionId, edits: readSessionEdits(sessionId) };
  }
  if (method === "POST" && path === "/tags") {
    let input = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const file = join(homedir(), ".openchamber-svn-changes", "tags.json");
    try {
      if (input.action === "set") {
        const tags = Array.isArray(input.tags) ? input.tags.filter((t) => t && typeof t.path === "string" && isAbsolutePath(t.path)).slice(0, 20).map((t) => ({ id: String(t.id ?? ""), name: String(t.name ?? t.path), path: String(t.path) })) : [];
        mkdirSync(join(homedir(), ".openchamber-svn-changes"), { recursive: true });
        writeFileSync(file, JSON.stringify({ tags, active: input.active ?? null }), "utf8");
        return { ok: true, tags, active: input.active ?? null };
      }
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        return { tags: Array.isArray(saved.tags) ? saved.tags : [], active: saved.active ?? null };
      }
      return { tags: [], active: null };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  if (method === "POST" && path === "/pref") {
    let input = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const key = String(input.key ?? "").replace(/[^A-Za-z0-9_.-]/g, "");
    if (!key) return { error: "key required" };
    const file = join(homedir(), ".openchamber-svn-changes", "prefs.json");
    try {
      let prefs = {};
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (saved && typeof saved === "object") prefs = saved;
      }
      if ("value" in input) {
        const v = input.value;
        prefs[key] = typeof v === "number" || typeof v === "string" || typeof v === "boolean" ? v : null;
        mkdirSync(join(homedir(), ".openchamber-svn-changes"), { recursive: true });
        writeFileSync(file, JSON.stringify(prefs), "utf8");
        return { ok: true, value: prefs[key] };
      }
      return { value: prefs[key] ?? null };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  if (method === "POST" && path === "/panel-debug") {
    try {
      const store = join(homedir(), ".openchamber-svn-changes");
      const { mkdirSync: mkdirSync2, statSync: statSync2, appendFileSync: appendFileSync2, writeFileSync: writeFileSync2 } = await import("node:fs");
      mkdirSync2(store, { recursive: true });
      const file = join(store, "panel-debug.jsonl");
      try {
        if (statSync2(file).size > 1e5) writeFileSync2(file, "");
      } catch {
      }
      appendFileSync2(file, body + "\n");
    } catch {
    }
    return { ok: true };
  }
  if (method === "POST" && path === "/open") {
    try {
      const input = body ? JSON.parse(body) : {};
      const p = typeof input.path === "string" ? input.path.replace(/\//g, "\\") : "";
      if (!isAbsolutePath(p)) return { error: "\u4E0D\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF1A" + p };
      if (!existsSync(p)) return { error: "\u6587\u4EF6\u4E0D\u5B58\u5728\uFF1A" + p };
      let child;
      if (process.platform === "darwin") {
        child = spawn("open", [p], { windowsHide: true, detached: true, stdio: "ignore" });
      } else if (process.platform === "linux") {
        child = spawn("xdg-open", [p], { windowsHide: true, detached: true, stdio: "ignore" });
      } else {
        child = spawn("rundll32", ["url.dll,FileProtocolHandler", p], { windowsHide: true, detached: true, stdio: "ignore" });
      }
      child.on("error", (e) => {
        try {
          appendFileSync(
            join(homedir(), ".openchamber-svn-changes", "panel-debug.jsonl"),
            JSON.stringify({ event: "spawn-error", op: "open", err: String(e?.message ?? e), ts: Date.now() }) + "\n"
          );
        } catch {
        }
      });
      child.unref();
      return { ok: true };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  if (method === "POST" && path === "/find") {
    try {
      const input = body ? JSON.parse(body) : {};
      const query = String(input.query ?? "").trim();
      const limit = Math.max(1, Math.min(100, Number(input.limit) || 50));
      if (!query) return { ok: true, state: "ready", results: [] };
      if (isAbsolutePath(query)) {
        try {
          const info = statSync(query);
          if (info.isFile()) return { ok: true, state: "ready", direct: { path: query, size: info.size, mtime: info.mtimeMs } };
        } catch {
        }
      }
      const esCandidates = [
        process.env.ProgramFiles ? join(process.env.ProgramFiles, "Everything", "es.exe") : "",
        process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Everything", "es.exe") : "",
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Everything", "es.exe") : "",
        "C:\\Tools\\everything\\es.exe"
      ].filter((p) => p.length > 0);
      const exportFile = join(tmpdir(), `svn-changes-find-${Date.now()}.txt`);
      const esArgs = ["-n", String(limit), "-export-txt", exportFile, ...query.split(/\s+/)];
      let r = null;
      let esMissing = false;
      for (const candidate of esCandidates) {
        const one = await runProgram(candidate, esArgs, homedir());
        if (one.code === -1 && /enoent/i.test(one.err)) continue;
        r = one;
        break;
      }
      if (!r) return { ok: false, error: "\u672A\u627E\u5230 es.exe\uFF08Everything \u547D\u4EE4\u884C\u5DE5\u5177\uFF0C\u8BF7\u786E\u8BA4 Everything \u5DF2\u5B89\u88C5\uFF09", missing: true };
      if (r.code === 8 || /everything ipc not found/i.test(r.err)) return { ok: true, state: "everything-down" };
      if (r.code !== 0 && r.err) return { ok: false, error: "es.exe \u6267\u884C\u5931\u8D25\uFF1A" + r.err.slice(0, 300) };
      let text = "";
      try {
        text = readFileSync(exportFile, "utf8").replace(/^\uFEFF/, "");
      } catch {
        return { ok: true, state: "ready", results: [] };
      }
      try {
        rmSync(exportFile, { force: true });
      } catch {
      }
      const seen = /* @__PURE__ */ new Set();
      const lines = [];
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || seen.has(line)) continue;
        seen.add(line);
        lines.push(line);
        if (lines.length >= 200) break;
      }
      const results = [];
      for (const line of lines) {
        try {
          const info = statSync(line);
          if (info.isFile()) results.push({ path: line, size: info.size, mtime: info.mtimeMs });
        } catch {
        }
        if (results.length >= limit) break;
      }
      return { ok: true, state: "ready", results };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  if (method === "POST" && path === "/read") {
    try {
      const input = body ? JSON.parse(body) : {};
      const p = typeof input.path === "string" ? input.path : "";
      if (!isAbsolutePath(p)) return { error: "\u4E0D\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF1A" + p };
      const info = statSync(p);
      if (!info.isFile()) return { error: "\u4E0D\u662F\u6587\u4EF6\uFF1A" + p };
      const MAX_READ = 4e5;
      const buf = readFileSync(p);
      const truncated = buf.length > MAX_READ;
      const data = truncated ? buf.subarray(0, MAX_READ) : buf;
      const binary = data.includes(0);
      const text = binary ? "" : decodeBuf(data);
      return { path: p, text, binary, truncated, size: info.size };
    } catch (e) {
      return { error: String(e?.message ?? e) };
    }
  }
  return null;
};
http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401).end();
    return;
  }
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
    return;
  }
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    route(req.method ?? "GET", path, body).then(
      (answer) => {
        res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(answer ?? {}));
      },
      () => {
        res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"internal"}');
      }
    );
  });
}).listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
