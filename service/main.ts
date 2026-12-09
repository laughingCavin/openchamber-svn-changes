// service/main.ts — svn-changes extension service.
// Runs svn status/diff for the working-copy lens and serves the AI-edit
// journal written by plugin/index.js (opencode tool.execute.after recorder).
// Only `svn` is ever spawned; every request needs the bearer token.
import http from "node:http";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
const MAX_OUTPUT = 400_000; // cap svn diff payload sent to the panel
const TIMEOUT_MS = 120_000; // svn on huge trees can be slow; hard stop here
const EDIT_STORE = join(homedir(), ".openchamber-svn-changes", "edits");

type SvnResult = { code: number; out: string; err: string; truncated: boolean };

function decodeBuf(b: Buffer): string {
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

function runProgram(program: string, args: string[], cwd: string): Promise<SvnResult> {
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
      } catch {}
    }, TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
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
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 20_000) err = Buffer.concat([err, d]);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: "", err: String((e as any)?.message ?? e), truncated });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: decodeBuf(out), err: decodeBuf(err), truncated });
    });
  });
}

function runSvn(args: string[], cwd: string): Promise<SvnResult> {
  return runProgram("svn", args, cwd);
}

function isAbsolutePath(p: string): boolean {
  return typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

// `svn status --xml` keeps paths intact (no column parsing), so spaces and
// CJK in filenames survive. Cap the entries so a wild tree cannot flood the
// panel; `truncated` tells the page to say so.
function parseStatusXml(xml: string): { entries: Array<{ path: string; item: string }>; truncated: boolean } {
  const entries: Array<{ path: string; item: string }> = [];
  const re = /<entry\s+path="([^"]+)">([\s\S]*?)<\/entry>/g;
  let m: RegExpExecArray | null;
  let truncated = false;
  while ((m = re.exec(xml))) {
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

// Session isolation: the journal is one file per session. A query returns the
// requested session's file plus those of ALL its descendant subagent sessions
// (children, grandchildren, ...), so a conversation sees everything its own
// subagent tree did — and nothing from any other conversation.
function readSessionEdits(sessionId: string): Array<Record<string, unknown>> {
  // 每个 journal 首行 head 携带 sessionId/parentId（容忍首行 BOM——早期版本写入过）
  const heads = new Map<string, { sid: string; parent: string | null }>(); // file -> ids
  if (existsSync(EDIT_STORE)) {
    for (const f of readdirSync(EDIT_STORE)) {
      if (!f.endsWith(".jsonl")) continue;
      try {
        const firstLine = readFileSync(join(EDIT_STORE, f), "utf8")
          .split("\n")
          .find((l) => l.trim());
        if (!firstLine) continue;
        const head = JSON.parse(firstLine.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        const sid = typeof head.sessionId === "string" ? head.sessionId : "";
        const parent = typeof head.parentId === "string" && head.parentId ? head.parentId : null;
        if (sid) heads.set(f, { sid, parent });
      } catch {}
    }
  }
  // 逐层展开后代：子代理的子代理也归并进主会话视图
  const wanted = new Set<string>([String(sessionId)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const { sid, parent } of heads.values()) {
      if (parent && wanted.has(parent) && !wanted.has(sid)) { wanted.add(sid); changed = true; }
    }
  }
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const readOne = (f: string) => {
    const full = join(EDIT_STORE, f);
    if (!existsSync(full)) return;
    for (const line of readFileSync(full, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        // The plugin can be loaded twice (config dir copy + host-managed
        // injection); dedupe on the tool-call id so calls never show twice.
        const key = typeof e.callId === "string" && e.callId ? `c:${e.callId}` : `r:${f}:${out.length}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
      } catch {}
    }
  };
  for (const [f, info] of heads) {
    if (wanted.has(info.sid)) readOne(f);
  }
  // 兜底：自身文件 head 解析失败也要读（保证主会话记录不丢）
  readOne(`${String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
  out.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  return out.slice(0, 200); // newest first, last 200 calls
}

const route = async (method: string, path: string, body: string): Promise<Record<string, unknown> | null> => {
  if (path === "/health") return { ok: true };

  if (method === "POST" && (path === "/svn-status" || path === "/svn-diff")) {
    let input: any = {};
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
      // 定点模式：只查指定文件的状态（会话改动视图用）。
      // 本机 svn 客户端的 status 不支持 --targets（实测 "doesn't accept option"），
      // 改为把路径直接放进命令行，按总长自动分批（每批约 6KB）顺序执行后合并结果。
      const list = (input.targets as unknown[]).map((x) => String(x)).filter((x) => x && !x.includes(".."));
      if (list.length === 0) return { directory, entries: [], truncated: false };
      const batches: string[][] = [];
      let cur: string[] = [];
      let len = 0;
      for (const p of list) {
        if (cur.length > 0 && len + p.length + 1 > 6000) { batches.push(cur); cur = []; len = 0; }
        cur.push(p); len += p.length + 1;
      }
      if (cur.length) batches.push(cur);
      const t0 = Date.now();
      const entries: Array<{ path: string; item: string }> = [];
      let truncated = false;
      let firstErr = "";
      for (const batch of batches) {
        const r = await runSvn(["status", "--xml", "--non-interactive", ...batch], directory);
        if (r.code !== 0 && r.out.length === 0) { if (!firstErr) firstErr = r.err || `svn exited with ${r.code}`; continue; }
        const parsed = parseStatusXml(r.out);
        entries.push(...parsed.entries);
        truncated = truncated || parsed.truncated || r.truncated;
        if (entries.length >= 500) { truncated = true; break; }
      }
      if (entries.length === 0 && firstErr) return { error: firstErr, truncated };
      return { directory, entries, truncated, elapsedMs: Date.now() - t0 };
    }
    let args: string[];
    if (path === "/svn-status") {
      args = [
        "status",
        "--xml",
        "--non-interactive",
        // Quick mode walks only the top level; full walks the entire tree,
        // which on huge working copies (tens of thousands of files) can
        // take minutes.
        ...(input.depth === "immediates" ? ["--depth", "immediates"] : []),
      ];
    } else {
      args = ["diff", "--internal-diff", "--non-interactive", ...(file ? [file] : [])];
    }
    const t0 = Date.now();
    const r = await runSvn(args, directory);
    if (r.code !== 0 && r.out.length === 0) {
      return { error: r.err || `svn exited with ${r.code}`, truncated: r.truncated };
    }
    if (path === "/svn-status") {
      const { entries, truncated } = parseStatusXml(r.out);
      if (entries.length === 0 && /W155007|E155007|not a working copy/i.test(r.err)) {
        return { error: "此目录不是 SVN 工作副本（没有 .svn 元数据）" };
      }
      return { directory, entries, truncated: truncated || r.truncated, elapsedMs: Date.now() - t0 };
    }
    return { directory, file: file || null, diff: r.out, truncated: r.truncated, elapsedMs: Date.now() - t0 };
  }

  if (method === "POST" && path === "/session-edits") {
    let input: any = {};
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
    // Saved working-copy path tags (persisted outside the package).
    let input: any = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const file = join(homedir(), ".openchamber-svn-changes", "tags.json");
    try {
      if (input.action === "set") {
        const tags = Array.isArray(input.tags)
          ? input.tags
              .filter((t: any) => t && typeof t.path === "string" && isAbsolutePath(t.path))
              .slice(0, 20)
              .map((t: any) => ({ id: String(t.id ?? ""), name: String(t.name ?? t.path), path: String(t.path) }))
          : [];
        mkdirSync(join(homedir(), ".openchamber-svn-changes"), { recursive: true });
        writeFileSync(file, JSON.stringify({ tags, active: input.active ?? null }), "utf8");
        return { ok: true, tags, active: input.active ?? null };
      }
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8")) as { tags?: unknown[]; active?: string | null };
        return { tags: Array.isArray(saved.tags) ? saved.tags : [], active: saved.active ?? null };
      }
      return { tags: [], active: null };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  if (method === "POST" && path === "/pref") {
    // Small persisted preferences (e.g. splitter width). Body: { key, value? }
    let input: any = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const key = String(input.key ?? "").replace(/[^A-Za-z0-9_.-]/g, "");
    if (!key) return { error: "key required" };
    const file = join(homedir(), ".openchamber-svn-changes", "prefs.json");
    try {
      let prefs: Record<string, unknown> = {};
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
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  if (method === "POST" && path === "/panel-debug") {
    // Panel diagnostics journal — tiny, capped, purely for remote troubleshooting.
    try {
      const store = join(homedir(), ".openchamber-svn-changes");
      const { mkdirSync, statSync, appendFileSync, writeFileSync } = await import("node:fs");
      mkdirSync(store, { recursive: true });
      const file = join(store, "panel-debug.jsonl");
      try {
        if (statSync(file).size > 100_000) writeFileSync(file, "");
      } catch {}
      appendFileSync(file, body + "\n");
    } catch {}
    return { ok: true };
  }

  // 用系统默认应用打开文件（宿主未向扩展面板暴露该能力）。
  // 只接受绝对路径且文件必须存在；平台分派：win=rundll32，mac=open，linux=xdg-open。
  if (method === "POST" && path === "/open") {
    try {
      const input = body ? JSON.parse(body) as { path?: unknown } : {};
      const p = typeof input.path === "string" ? input.path.replace(/\//g, "\\") : "";
      if (!isAbsolutePath(p)) return { error: "不是绝对路径：" + p };
      if (!existsSync(p)) return { error: "文件不存在：" + p };
      let child: ReturnType<typeof spawn>;
      if (process.platform === "darwin") {
        child = spawn("open", [p], { windowsHide: true, detached: true, stdio: "ignore" });
      } else if (process.platform === "linux") {
        child = spawn("xdg-open", [p], { windowsHide: true, detached: true, stdio: "ignore" });
      } else {
        child = spawn("rundll32", ["url.dll,FileProtocolHandler", p], { windowsHide: true, detached: true, stdio: "ignore" });
      }
      child.on("error", (e) => {
        try {
          appendFileSync(join(homedir(), ".openchamber-svn-changes", "panel-debug.jsonl"),
            JSON.stringify({ event: "spawn-error", op: "open", err: String((e as any)?.message ?? e), ts: Date.now() }) + "\n");
        } catch {}
      });
      child.unref();
      return { ok: true };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  // Everything 文件检索（文件查看页签入口；参考 DSH file-finder 插件的通道定案）：
  // 绝对路径直击（存在且是文件 → 唯一结果），其余走 es.exe -export-txt（规避控制台中文乱码）；
  // 退出码 8 / "Everything IPC not found" = Everything 客户端未运行（服务在跑也没用）。
  if (method === "POST" && path === "/find") {
    try {
      const input = body ? JSON.parse(body) as { query?: unknown; limit?: unknown } : {};
      const query = String(input.query ?? "").trim();
      const limit = Math.max(1, Math.min(100, Number(input.limit) || 50));
      if (!query) return { ok: true, state: "ready", results: [] };
      if (isAbsolutePath(query)) {
        try {
          const info = statSync(query);
          if (info.isFile()) return { ok: true, state: "ready", direct: { path: query, size: info.size, mtime: info.mtimeMs } };
        } catch { /* 不存在 → 落回 Everything 检索 */ }
      }
      // es.exe 候选：Everything 常见安装位置（含绿色版兜底），逐个探测
      const esCandidates = [
        process.env.ProgramFiles ? join(process.env.ProgramFiles, "Everything", "es.exe") : "",
        process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Everything", "es.exe") : "",
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Everything", "es.exe") : "",
        "C:\\Tools\\everything\\es.exe",
      ].filter((p) => p.length > 0);
      const exportFile = join(tmpdir(), `svn-changes-find-${Date.now()}.txt`);
      const esArgs = ["-n", String(limit), "-export-txt", exportFile, ...query.split(/\s+/)];
      let r: SvnResult | null = null;
      let esMissing = false;
      for (const candidate of esCandidates) {
        const one = await runProgram(candidate, esArgs, homedir());
        if (one.code === -1 && /enoent/i.test(one.err)) continue; // 该候选路径不存在，试下一个
        r = one;
        break;
      }
      if (!r) return { ok: false, error: "未找到 es.exe（Everything 命令行工具，请确认 Everything 已安装）", missing: true };
      if (r.code === 8 || /everything ipc not found/i.test(r.err)) return { ok: true, state: "everything-down" };
      if (r.code !== 0 && r.err) return { ok: false, error: "es.exe 执行失败：" + r.err.slice(0, 300) };
      let text = "";
      try {
        text = readFileSync(exportFile, "utf8").replace(/^\uFEFF/, "");
      } catch {
        return { ok: true, state: "ready", results: [] }; // 零结果时 es 可能不落导出文件
      }
      try { rmSync(exportFile, { force: true }); } catch {}
      const seen = new Set<string>();
      const lines: string[] = [];
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || seen.has(line)) continue;
        seen.add(line);
        lines.push(line);
        if (lines.length >= 200) break;
      }
      // 逐条 stat 过滤：只留真实存在的普通文件（剔除目录与索引滞后残留）
      const results: Array<{ path: string; size: number; mtime: number }> = [];
      for (const line of lines) {
        try {
          const info = statSync(line);
          if (info.isFile()) results.push({ path: line, size: info.size, mtime: info.mtimeMs });
        } catch {}
        if (results.length >= limit) break;
      }
      return { ok: true, state: "ready", results };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  // 读取任意文件全文（文件查看页签；utf8 → gbk 回退，400KB 截断，NUL 字节判二进制）
  if (method === "POST" && path === "/read") {
    try {
      const input = body ? JSON.parse(body) as { path?: unknown } : {};
      const p = typeof input.path === "string" ? input.path : "";
      if (!isAbsolutePath(p)) return { error: "不是绝对路径：" + p };
      const info = statSync(p);
      if (!info.isFile()) return { error: "不是文件：" + p };
      const MAX_READ = 400_000;
      const buf = readFileSync(p);
      const truncated = buf.length > MAX_READ;
      const data = truncated ? buf.subarray(0, MAX_READ) : buf;
      const binary = data.includes(0);
      const text = binary ? "" : decodeBuf(data);
      return { path: p, text, binary, truncated, size: info.size };
    } catch (e) {
      return { error: String((e as Error)?.message ?? e) };
    }
  }

  return null;
};

http
  .createServer((req, res) => {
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
        },
      );
    });
  })
  .listen(Number(process.env.OPENCHAMBER_SERVICE_PORT), "127.0.0.1");
