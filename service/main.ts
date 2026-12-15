// service/main.ts — svn-changes extension service.
// Runs svn status/diff for the working-copy lens and serves the AI-edit
// journal written by plugin/index.js (opencode tool.execute.after recorder).
// Spawned programs are limited to `svn`, `reg` (font enumeration),
// `rundll32`/`open`/`xdg-open` (/open) and `es.exe` (/find);
// every request needs the bearer token.
import http from "node:http";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!token) {
  // 空 token 时鉴权比较对象退化为公开常量 "Bearer "，行为取决于 HTTP 解析器是否
  // 保留头部尾空白（保留=本机任意进程可全开，裁掉=谁都进不来）——不确定即拒绝启动
  process.stderr.write("[svn-changes] OPENCHAMBER_SERVICE_TOKEN 未设置，服务拒绝启动\n");
  process.exit(1);
}
const MAX_OUTPUT = 400_000; // cap svn diff payload sent to the panel
const TIMEOUT_MS = 120_000; // svn on huge trees can be slow; hard stop here
const EDIT_STORE = join(homedir(), ".openchamber-svn-changes", "edits");

type SvnResult = { code: number; out: string; err: string; truncated: boolean };

function decodeBuf(b: Buffer, cut = false): string {
  const strictUtf8 = (x: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(x);
  try {
    return strictUtf8(b);
  } catch {}
  if (cut) {
    // 截断按字节切，切点可能落在多字节字符中间：先回退尾部最多 3 字节再严格解码，
    // 只有非截断也非法才按 GBK 回退——否则 >400KB 的 UTF-8 中文文件整篇变乱码
    for (let back = 1; back <= 3 && back < b.length; back++) {
      try { return strictUtf8(b.subarray(0, b.length - back)); } catch {}
    }
  }
  try {
    return new TextDecoder("gbk").decode(b);
  } catch {
    return b.toString("latin1");
  }
}

function runProgram(program: string, args: string[], cwd: string): Promise<SvnResult> {
  return new Promise((resolve) => {
    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    let truncated = false;
    let errCut = false;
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
      else errCut = true;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: "", err: String((e as any)?.message ?? e), truncated });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: decodeBuf(out, truncated), err: decodeBuf(err, errCut), truncated });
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
// 两层 journal 缓存（均以 mtime+size 键控）：
// 1) journalHeadCache：所有历史会话文件的极轻头部（sid/parentId + mtimeMs/size），仅读文件前段，不占内存
// 2) journalFileCache：仅缓存被真正访问的会话家族的完整解析结果，LRU 上限 24 个文件，避免服务长运行内存无界增长
type EditBody = { diff: string | null; content: string | null };
type JournalHead = { sid: string; parent: string | null };
type JournalHeadEntry = { mtimeMs: number; size: number; head: JournalHead | null };
type JournalFileEntry = {
  mtimeMs: number;
  size: number;
  head: JournalHead | null;
  entries: Array<Record<string, unknown>>;
  metas: Array<Record<string, unknown>>;
  byKey: Map<string, EditBody>;
};
const JOURNAL_FILE_CACHE_MAX = 24;
const journalHeadCache = new Map<string, JournalHeadEntry>();
const journalFileCache = new Map<string, JournalFileEntry>();

// 计算单条改动的增删行数（口径与前端 parseUnifiedDiff + countChanges + write 整体写入完全一致，
// 让 /session-edits 元数据直出统计，列表渲染无需拉取或解析全量 diff 正文）
function summarizeEditStats(e: Record<string, unknown>): { statAdd: number; statDel: number } {
  let added = 0;
  let deleted = 0;
  const diff = typeof e.diff === "string" && e.diff ? e.diff : "";
  if (diff) {
    const lines = diff.replace(/\r\n/g, "\n").split("\n");
    let kind: "none" | "text" | "props" | "binary" = "none";
    let inHunk = false;
    let hunkLines = 0;
    for (const line of lines) {
      if (/^Index: .+$/.test(line)) { kind = "text"; inHunk = false; hunkLines = 0; continue; }
      if (/^Property changes on: .+$/.test(line)) { kind = "props"; inHunk = false; hunkLines = 0; continue; }
      if (kind === "props") continue;
      if (/^Binary files .* differ$/.test(line) && kind !== "none") { kind = "binary"; inHunk = false; continue; }
      if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
        if (kind === "none") kind = "text";
        if (kind === "text") { inHunk = true; hunkLines = 0; }
        continue;
      }
      if (kind === "text" && inHunk) {
        if (line.startsWith("\\")) continue;
        if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.length === 0) {
          if (hunkLines < 3000) {
            hunkLines++;
            if (line.startsWith("+")) added++;
            else if (line.startsWith("-")) deleted++;
          }
        }
      }
    }
    return { statAdd: added, statDel: deleted };
  }
  const content = typeof e.content === "string" && e.content ? e.content : "";
  if (content && Array.isArray(e.files) && e.files.length > 0) {
    const n = content.replace(/\r\n/g, "\n").split("\n").length;
    return { statAdd: n * e.files.length, statDel: 0 };
  }
  return { statAdd: 0, statDel: 0 };
}

function toEditMeta(e: Record<string, unknown>, key: string): Record<string, unknown> {
  // 剥离大字段 diff/content 以及前端未使用的 title（工具输出文本），让全量元数据体积最小化
  const { diff, content, title: _title, ...rest } = e;
  void _title;
  const { statAdd, statDel } = summarizeEditStats(e);
  return {
    ...rest,
    key,
    statAdd,
    statDel,
    hasDiff: typeof diff === "string" && diff.length > 0,
    hasContent: typeof content === "string" && content.length > 0,
  };
}

// 从 jsonl 文本前段提取 sessionId / parentId（仅做家族归并，无需全量 JSON.parse 整文件）
function scanHeadFromLines(text: string): JournalHead | null {
  let head: JournalHead | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
      if (!head) {
        const sid = typeof e.sessionId === "string" ? e.sessionId : "";
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        head = sid ? { sid, parent } : null;
      } else if (!head.parent) {
        const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
        if (parent) head = { sid: head.sid, parent };
      }
      if (head?.parent) break;
    } catch {}
  }
  return head;
}

function readJournalHead(f: string): JournalHeadEntry | null {
  const full = join(EDIT_STORE, f);
  let st;
  try { st = statSync(full); } catch { journalHeadCache.delete(f); journalFileCache.delete(f); return null; }
  const cached = journalHeadCache.get(f);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  // 若完整解析缓存已命中同版本，直接复用其 head，零磁盘读
  const fullCached = journalFileCache.get(f);
  if (fullCached && fullCached.mtimeMs === st.mtimeMs && fullCached.size === st.size) {
    const h: JournalHeadEntry = { mtimeMs: st.mtimeMs, size: st.size, head: fullCached.head };
    journalHeadCache.set(f, h);
    return h;
  }
  let head: JournalHead | null = null;
  let readOk = false;
  try {
    // 先读前 64KB（绝大多数文件首行即可拿到 sid + parentId）；若前 64KB 没解析出任何行才回退全读；
    // 若拿到 sid 但缺 parentId 且文件 > 64KB，额外 O(1) 探测末尾 64KB 补齐子代理晚出现的 parentId
    const HEAD_PROBE = 65536;
    if (st.size <= HEAD_PROBE) {
      head = scanHeadFromLines(readFileSync(full, "utf8"));
    } else {
      const buf = Buffer.alloc(HEAD_PROBE);
      const fd = openSync(full, "r");
      let n = 0;
      let tailText = "";
      try {
        n = readSync(fd, buf, 0, HEAD_PROBE, 0);
        head = scanHeadFromLines(buf.subarray(0, n).toString("utf8"));
        if (head && !head.parent) {
          const tailOff = Math.max(0, st.size - HEAD_PROBE);
          const tn = readSync(fd, buf, 0, HEAD_PROBE, tailOff);
          tailText = buf.subarray(0, tn).toString("utf8");
        }
      } finally { closeSync(fd); }
      if (!head) {
        // 仅当首行超大导致前 64KB 没解析出任何有效 JSON 行时，才回退读全文件
        head = scanHeadFromLines(readFileSync(full, "utf8"));
      } else if (!head.parent && tailText) {
        const tailHead = scanHeadFromLines(tailText);
        if (tailHead?.parent) head = { sid: head.sid, parent: tailHead.parent };
      }
    }
    readOk = true;
  } catch {}
  if (!readOk) { journalHeadCache.delete(f); return null; }
  const v: JournalHeadEntry = { mtimeMs: st.mtimeMs, size: st.size, head };
  journalHeadCache.set(f, v);
  return v;
}

function touchJournalFileCache(f: string, v: JournalFileEntry) {
  journalFileCache.delete(f);
  journalFileCache.set(f, v);
  while (journalFileCache.size > JOURNAL_FILE_CACHE_MAX) {
    const oldest = journalFileCache.keys().next().value;
    if (oldest === undefined) break;
    journalFileCache.delete(oldest);
  }
}

function readJournalFile(f: string): JournalFileEntry | null {
  const full = join(EDIT_STORE, f);
  let st;
  try { st = statSync(full); } catch { journalHeadCache.delete(f); journalFileCache.delete(f); return null; }
  const cached = journalFileCache.get(f);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    touchJournalFileCache(f, cached);
    return cached;
  }
  let head: JournalHead | null = null;
  const entries: Array<Record<string, unknown>> = [];
  const metas: Array<Record<string, unknown>> = [];
  const byKey = new Map<string, EditBody>();
  const seenPerFile = new Set<string>();
  let readOk = false;
  try {
    for (const line of readFileSync(full, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line.replace(/^\uFEFF/, "")) as Record<string, unknown>;
        if (!head) {
          const sid = typeof e.sessionId === "string" ? e.sessionId : "";
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          head = sid ? { sid, parent } : null;
        } else if (!head.parent) {
          // head 行取 parentId 偶发失败（插件吞错写 null）时用后续记录补齐，否则该子代理永远归并不进主会话
          const parent = typeof e.parentId === "string" && e.parentId ? e.parentId : null;
          if (parent) head = { sid: head.sid, parent };
        }
        // 文件内按 callId 去重（插件可能双装载双写）；无 callId 的旧记录以 文件名+行序 作为稳定键
        const key = typeof e.callId === "string" && e.callId ? `c:${e.callId}` : `r:${f}:${entries.length}`;
        if (seenPerFile.has(key)) continue;
        seenPerFile.add(key);
        entries.push(e);
        metas.push(toEditMeta(e, key));
        byKey.set(key, {
          diff: typeof e.diff === "string" ? e.diff : null,
          content: typeof e.content === "string" ? e.content : null,
        });
      } catch {}
    }
    readOk = true;
  } catch {}
  // 读失败（EBUSY/EACCES 等）不缓存空结果——否则该会话会一直显示空清单直到文件再变化
  if (!readOk) { journalFileCache.delete(f); return null; }
  const v: JournalFileEntry = { mtimeMs: st.mtimeMs, size: st.size, head, entries, metas, byKey };
  journalHeadCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, head });
  touchJournalFileCache(f, v);
  return v;
}

// 解析当前会话及其全部后代子代理对应的 journal 文件集合与家族指纹（复用 head 缓存，不重复 stat、不读非本家族全文）
function resolveSessionFamily(sessionId: string): { files: string[]; fingerprint: string } {
  const heads = new Map<string, JournalHeadEntry>(); // file -> head entry (with mtimeMs/size)
  if (existsSync(EDIT_STORE)) {
    let names: string[] = [];
    try { names = readdirSync(EDIT_STORE); } catch { names = []; }
    const existing = new Set<string>();
    for (const f of names) {
      if (!f.endsWith(".jsonl")) continue;
      existing.add(f);
      const h = readJournalHead(f);
      if (h) heads.set(f, h);
    }
    // 惰性清理磁盘上已删除文件的死键，防止 journalHeadCache 随时间残留无效项
    for (const k of journalHeadCache.keys()) {
      if (!existing.has(k)) { journalHeadCache.delete(k); journalFileCache.delete(k); }
    }
  }
  // 逐层展开后代：子代理的子代理也归并进主会话视图
  const wanted = new Set<string>([String(sessionId)]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of heads.values()) {
      const h = entry.head;
      if (h && h.parent && wanted.has(h.parent) && !wanted.has(h.sid)) { wanted.add(h.sid); changed = true; }
    }
  }
  // 指纹只覆盖本会话家族（+自身兜底文件）：其他会话/后台子代理写自己的 journal
  // 不应触发当前会话的全量重传（全库指纹在多会话并行时永远命中不了）
  const selfFile = `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`;
  const files: string[] = [];
  const statList: Array<[string, number, number]> = [];
  for (const [f, entry] of heads) {
    if (!entry.head || !wanted.has(entry.head.sid)) continue;
    files.push(f);
    statList.push([f, entry.mtimeMs, entry.size]);
  }
  if (!files.includes(selfFile)) {
    files.push(selfFile);
    const selfHead = heads.get(selfFile) ?? readJournalHead(selfFile);
    if (selfHead) statList.push([selfFile, selfHead.mtimeMs, selfHead.size]);
  }
  statList.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { files, fingerprint: JSON.stringify(statList) };
}

function readSessionEdits(sessionId: string, metaOnly = false, expectedFingerprint?: string): { edits: Array<Record<string, unknown>>; fingerprint: string; unchanged?: boolean } {
  const { files, fingerprint } = resolveSessionFamily(sessionId);
  if (typeof expectedFingerprint === "string" && expectedFingerprint === fingerprint) {
    return { unchanged: true, fingerprint, edits: [] };
  }
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const f of files) {
    const parsed = readJournalFile(f);
    if (!parsed) continue;
    const list = metaOnly ? parsed.metas : parsed.entries;
    for (let i = 0; i < list.length; i++) {
      const m = parsed.metas[i];
      const key = String(m.key ?? `r:${f}:${i}`);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(list[i]);
    }
  }
  out.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  // metaOnly 模式全量返回轻量元数据（不截断历史）；兼容老客户端调用时仍保留 200 条上限防巨型载荷
  return { edits: metaOnly ? out : out.slice(0, 200), fingerprint };
}

// 按需批量取指定条目的 diff/content 正文（严格限定在本会话家族内，命中内存缓存零磁盘读）
function readEditBodies(sessionId: string, keys: string[]): Record<string, EditBody> {
  const { files } = resolveSessionFamily(sessionId);
  const want = new Set(keys);
  const bodies: Record<string, EditBody> = {};
  if (want.size === 0) return bodies;
  for (const f of files) {
    const parsed = readJournalFile(f);
    if (!parsed) continue;
    for (const k of want) {
      if (bodies[k] !== undefined) continue;
      const b = parsed.byKey.get(k);
      if (b) bodies[k] = b;
    }
    if (Object.keys(bodies).length >= want.size) break;
  }
  return bodies;
}

// 本机已安装字体族（注册表枚举，进程内缓存；供设置页下拉选择）
// 注意：这组函数必须在 route 之外——放 route 内每次请求重建，缓存永不命中（审计 B6）
let fontsCache: string[] | null = null;
const cleanFontName = (name: string): string | null => {
  if (!name) return null;
  let f = name.replace(/\s*\((TrueType|TrueTypeVision|OpenType|Type1|All|Catalog|VGA res)[^)]*\)\s*$/i, "").trim();
  // & 连接的组合注册名拆成多个族全保留（如 Microsoft YaHei & Microsoft YaHei UI）
  const parts = f.split(" & ").map((s) => s.trim()).filter((s) => s.length > 0);
  const fams: string[] = [];
  for (const base of parts) {
    // 剥样式后缀；Semilight 与 (VGA res) 同为注册名常见尾部词
    const g = base.replace(/\s+(Bold Italic|Light Italic|Bold|Italic|Regular|Light|SemiBold|Semilight|Black|Thin|Medium|ExtraBold|ExtraLight|Demibold|Condensed)\s*$/i, "").trim();
    fams.push(g || base);
  }
  const out = fams.filter((s) => s.length > 0 && !/^HKEY_/i.test(s));
  return out.length > 0 ? out.join(" & ") : null;
};
const queryFonts = (key: string): Promise<string[]> => new Promise((resolve) => {
  // 直接 spawn reg.exe（不经 cmd）：node 传含引号/反斜杠参数给 cmd 会转义打烂键名。
  // 重定向输出编码 = ANSI 代码页（中文系统即 GBK），用全 ICU 的 TextDecoder('gbk') 解码
  const child = spawn("reg", ["query", key], { windowsHide: true });
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (d: Buffer) => { chunks.push(d); });
  child.on("error", () => resolve([]));
  child.on("close", (code) => {
    let out: string;
    try { out = new TextDecoder("gbk").decode(Buffer.concat(chunks)); } catch { out = Buffer.concat(chunks).toString("latin1"); }
    resolve(code === 0 ? out.split(/\r?\n/)
      .filter((l) => !/^HKEY_/i.test(l.trim())) // reg 输出首行是键路径本身，不是字体族
      .map((l) => l.replace(/\s*REG_(EXPAND_)?SZ\s*.*$/, "").trim())
      .filter((l) => l.length > 0) : []);
  });
});
async function installedFontFamilies(): Promise<string[]> {
  if (fontsCache) return fontsCache;
  const raw: string[] = [];
  if (process.platform === "win32") {
    raw.push(...await queryFonts("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"));
    raw.push(...await queryFonts("HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"));
  }
  const fam = new Set<string>();
  for (const name of raw) {
    const f = cleanFontName(name);
    if (f) {
      for (const one of f.split(" & ")) fam.add(one);
    }
  }
  fontsCache = Array.from(fam).sort((a, b) => a.localeCompare(b, "zh"));
  return fontsCache;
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
        const r = await runSvn(["status", "--xml", "--non-interactive", "--", ...batch], directory);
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
      args = ["diff", "--internal-diff", "--non-interactive", ...(file ? ["--", file] : [])];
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
    const metaOnly = input.metaOnly === true;
    const expectedFp = typeof input.fingerprint === "string" ? input.fingerprint : undefined;
    const { edits, fingerprint, unchanged } = readSessionEdits(sessionId, metaOnly, expectedFp);
    if (unchanged) return { unchanged: true, fingerprint, edits: [] };
    return { sessionId, edits, fingerprint };
  }

  if (method === "POST" && path === "/edit-bodies") {
    let input: any = {};
    try {
      input = JSON.parse(body || "{}");
    } catch {
      return { error: "bad json body" };
    }
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId) return { error: "sessionId required" };
    const rawKeys = Array.isArray(input.keys) ? input.keys.slice(0, 500) : [];
    const keys = rawKeys.map((k: unknown) => String(k ?? "")).filter(Boolean);
    const bodies = readEditBodies(sessionId, keys);
    return { ok: true, bodies };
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
    const key = String(input.key ?? "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120);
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
        // value=null 删除该键（会话视图状态淘汰时清理）；对象值（如整包视图状态 JSON 串之外的形态）拒绝写入防膨胀
        if (v === null) { delete prefs[key]; }
        else if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
          if (typeof v === "string" && v.length > 16_000) return { error: "value too large" };
          prefs[key] = v;
        } else {
          return { error: "unsupported value type" };
        }
        mkdirSync(join(homedir(), ".openchamber-svn-changes"), { recursive: true });
        writeFileSync(file, JSON.stringify(prefs), "utf8");
        return { ok: true, value: prefs[key] ?? null };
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

  if (method === "POST" && path === "/fonts") {
    try {
      return { fonts: await installedFontFamilies() };
    } catch (e) {
      return { fonts: [], error: String((e as Error)?.message ?? e) };
    }
  }

  // 用系统默认应用打开文件（宿主未向扩展面板暴露该能力）。
  // 只接受绝对路径且文件必须存在；平台分派：win=rundll32，mac=open，linux=xdg-open。
  if (method === "POST" && path === "/open") {
    try {
      const input = body ? JSON.parse(body) as { path?: unknown } : {};
      const p = typeof input.path === "string" ? input.path.replace(/\//g, "\\") : "";
      if (!isAbsolutePath(p)) return { error: "不是绝对路径：" + p };
      // UNC/网络路径拒绝：ShellExecute 会触发外连 SMB（防提示注入诱导外连）
      if (p.startsWith("\\\\")) return { error: "不支持 UNC/网络路径：" + p };
      let info;
      try { info = statSync(p); } catch { return { error: "文件不存在：" + p }; }
      if (!info.isFile()) return { error: "不是文件：" + p };
      // 可执行/脚本类一律拒绝（rundll32 FileProtocolHandler 等价 ShellExecute，会直接执行；
      // AI 可被诱导落一个伪装成文本的脚本，用户以为是普通文件点开即执行）
      if (/\.(exe|bat|cmd|com|msi|msp|mst|scr|pif|lnk|url|scf|hta|vbs|vbe|js|jse|wsf|wsh|ps1|psm1|psd1|cpl|reg|inf|gadget|jar|jnlp|application|diagcab|chm|docm|xlsm|pptm|appx|msix)$/i.test(p)) {
        return { error: "出于安全考虑不打开可执行/脚本类文件：" + p };
      }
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
      // es.exe 候选：先查 PATH 中的 es.exe，再探测 Everything 常见安装位置
      const esCandidates = [
        "es.exe",
        process.env.ProgramFiles ? join(process.env.ProgramFiles, "Everything", "es.exe") : "",
        process.env["ProgramFiles(x86)"] ? join(process.env["ProgramFiles(x86)"], "Everything", "es.exe") : "",
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Everything", "es.exe") : "",
        "C:\\Tools\\everything\\es.exe",
      ].filter((p) => p.length > 0);
      const exportFile = join(tmpdir(), `svn-changes-find-${Date.now()}-${process.pid}.txt`);
      const tokens = query.split(/\s+/).filter(Boolean);
      // es.exe 把 `-` 开头的词当自己的选项（-export-txt/-n 0 会被真实执行）——检索词禁带选项
      if (tokens.some((t) => t.startsWith("-"))) return { ok: false, error: "检索词不能包含以 - 开头的片段（会被 es.exe 当作选项）" };
      const esArgs = ["-n", String(limit), "-export-txt", exportFile, ...tokens];
      let r: SvnResult | null = null;
      for (const candidate of esCandidates) {
        const one = await runProgram(candidate, esArgs, homedir());
        if (one.code === -1) continue; // spawn 级失败（不存在/无执行权限），试下一个候选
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
      // 只读前 400KB（整读大文件会拖住请求并制造内存尖峰，400KB 护栏没守住读取成本）；
      // 多读 3 字节给截断尾部回退用（切点可能落在多字节字符中间）
      const truncated = info.size > MAX_READ;
      const buf = Buffer.alloc(truncated ? MAX_READ + 3 : info.size);
      const fd = openSync(p, "r");
      let data: Buffer;
      try {
        data = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
      } finally {
        closeSync(fd);
      }
      const binary = data.includes(0);
      const text = binary ? "" : decodeBuf(data, truncated);
      return { path: p, text, binary, truncated, size: info.size };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      // 文件不存在是最常见场景（journal 里的历史文件可能已被清理），给友好文案
      if (/ENOENT|no such file/i.test(msg)) return { error: "文件不存在（可能已被删除或清理）", notFound: true };
      return { error: msg.slice(0, 300) };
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
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://x").pathname;
    } catch {
      res.writeHead(400).end(); // 畸形请求行：new URL 会同步抛，不接住进程直接崩
      return;
    }
    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }
    let body = "";
    let tooBig = false;
    req.setEncoding("utf8"); // 逐块字符串解码会把跨块的多字节字符切成 U+FFFD（中文标签/检索词）
    req.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 2_000_000) tooBig = true; // 请求体上限 2MB
    });
    req.on("end", () => {
      if (tooBig) {
        res.writeHead(413, { "Content-Type": "application/json" }).end('{"error":"请求体过大"}');
        return;
      }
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
