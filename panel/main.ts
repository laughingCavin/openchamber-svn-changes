// panel/main.ts — svn-changes panel (v5, design borrowed from the DSH
// svn-review plugin): header + path tags + left list (search, grouped, action
// badges, smart time) + right detail (split/unified diff, wrap, ↑/↓ file
// navigation, stats; file list + single-file master-detail when >3 files).
//   - "AI 每次改动": current session's journal (session-isolated).
//   - "工作副本 (SVN·全项目)": project-wide svn status/diff, strictly manual,
//     with saved working-copy path tags.
import { connectHost } from "@openchamber/sdk";
import { applyHostReady, mountTabs, mountSwitch } from "@openchamber/sdk/ui";
// 成熟渲染组件替代手搓高亮/Markdown：hljs 按需注册语言控体积；md-it 关闭 raw HTML 防注入
import hljs from "highlight.js/lib/core";
import MarkdownIt from "markdown-it";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsJava from "highlight.js/lib/languages/java";
import hljsXml from "highlight.js/lib/languages/xml";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsCss from "highlight.js/lib/languages/css";
import hljsPython from "highlight.js/lib/languages/python";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsYaml from "highlight.js/lib/languages/yaml";
import hljsMarkdown from "highlight.js/lib/languages/markdown";
import hljsProperties from "highlight.js/lib/languages/properties";
import hljsIni from "highlight.js/lib/languages/ini";
import hljsC from "highlight.js/lib/languages/c";
import hljsCpp from "highlight.js/lib/languages/cpp";
import hljsCsharp from "highlight.js/lib/languages/csharp";
import hljsGo from "highlight.js/lib/languages/go";
import hljsPhp from "highlight.js/lib/languages/php";

hljs.registerLanguage("typescript", hljsTypescript);
hljs.registerLanguage("javascript", hljsJavascript);
hljs.registerLanguage("json", hljsJson);
hljs.registerLanguage("java", hljsJava);
hljs.registerLanguage("xml", hljsXml);
hljs.registerLanguage("sql", hljsSql);
hljs.registerLanguage("css", hljsCss);
hljs.registerLanguage("python", hljsPython);
hljs.registerLanguage("bash", hljsBash);
hljs.registerLanguage("yaml", hljsYaml);
hljs.registerLanguage("markdown", hljsMarkdown);
hljs.registerLanguage("properties", hljsProperties);
hljs.registerLanguage("ini", hljsIni);
hljs.registerLanguage("c", hljsC);
hljs.registerLanguage("cpp", hljsCpp);
hljs.registerLanguage("csharp", hljsCsharp);
hljs.registerLanguage("go", hljsGo);
hljs.registerLanguage("php", hljsPhp);
// Markdown 渲染：html:false=源内 raw HTML 一律转义（本地文件内容也不放行注入）；
// highlight 回调给围栏代码块接 hljs，返回空串走 markdown-it 默认转义
const md = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: false,
  highlight(code: string, lang: string) {
    const l = lang && hljs.getLanguage(lang) ? lang : "";
    if (!l) return "";
    try { return hljs.highlight(code, { language: l, ignoreIllegals: true }).value; } catch { return ""; }
  },
});
// 远程图片一律不渲染（只出 alt 文本）：本地 md 预览不应向网络发起任何图片请求
md.renderer.rules.image = (tokens, idx) => md.utils.escapeHtml(tokens[idx].content ?? "");
// 给所有块级 token 注入源码 0-based 行区间 data-sl / data-el，供 Markdown 预览叠加红绿 diff 高亮与变更块定位
md.core.ruler.push("srcmap", (state: any) => {
  for (const tok of state.tokens) {
    if (tok.map && (tok.nesting === 1 || tok.type === "fence" || tok.type === "code_block" || tok.type === "hr")) {
      tok.attrSet("data-sl", String(tok.map[0]));
      tok.attrSet("data-el", String(tok.map[1]));
    }
  }
});

type AnyRecord = Record<string, any>;
type Line = { t: string; s: string };
type Hunk = { header: string; oldStart: number; oldCount: number; newStart: number; newCount: number; lines: Line[] };
type File = { path: string; kind: "text" | "binary" | "props" | "raw" | "deleted"; hunks: Hunk[]; raw?: string[] };

const host = connectHost();
const root = document.querySelector<HTMLElement>("#root")!;

// ---------- tiny DOM builder ----------
function h(tag: string, attrs?: AnyRecord | null, ...children: Array<Node | string | null | undefined>): HTMLElement {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = String(v);
      else if (k === "style") el.style.cssText = String(v);
      else if (k === "title") el.title = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else if (k === "disabled") (el as HTMLButtonElement).disabled = true;
      else if (k.startsWith("data-") || k.startsWith("aria-") || k === "role") el.setAttribute(k, String(v));
      else (el as any)[k] = v;
    }
  }
  for (const c of children) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return el;
}
function clear(el: HTMLElement) { el.innerHTML = ""; }

// ---------- service + diagnostics ----------
async function svc<T = AnyRecord>(path: string, body: unknown): Promise<T> {
  const r = await host.serviceRequest({ method: "POST", path, body: JSON.stringify(body) });
  if (typeof r.body !== "string") return r.body as T;
  try { return JSON.parse(r.body) as T; } catch { throw new Error("服务返回无法解析"); }
}
function dbg(event: string, extra?: AnyRecord) {
  try { void svc("/panel-debug", { event, ts: Date.now(), ...(extra ?? {}) }); } catch {}
}
// 请求超时包装：挂起的请求不该把 editsLoading 卡成永久 true（轮询全停）
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("请求超时")), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
// journal 出现新条目 → 对应文件的全文缓存与失败缓存全部失效（旧全文对齐新 diff 会标错行）
function invalidateFullFileCaches(entries: AnyRecord[]) {
  for (const e of entries) {
    const files = Array.isArray(e.files) ? e.files : [];
    for (const f of files) {
      const abs = resolvePath(String(f), dir);
      if (!abs) continue;
      fileContentCache.delete(abs);
      fullFileErrors.delete(abs);
    }
  }
}
window.addEventListener("error", (e) => dbg("window-error", { msg: String((e as ErrorEvent).message ?? "").slice(0, 200) }));
window.addEventListener("unhandledrejection", (e) => dbg("unhandled-rejection", { msg: String((e as PromiseRejectionEvent).reason ?? "").slice(0, 200) }));

// ---------- formatting ----------
function pad2(n: number) { return n < 10 ? "0" + n : String(n); }
function sameDay(a: Date, b: Date) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
function dayKey(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return "今天";
  if (sameDay(d, y)) return "昨天";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function smartWhen(ts: number): string {
  const d = new Date(ts);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return hm;
  if (sameDay(d, y)) return "昨天 " + hm;
  if (d.getFullYear() === today.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
// 秒级版 smartWhen：轮次卡片用（同分钟多轮需分辨先后，跨天需带日期）
function smartWhenSec(ts: number): string {
  const d = new Date(ts);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const today = new Date();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return hms;
  if (sameDay(d, y)) return "昨天 " + hms;
  if (d.getFullYear() === today.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}
function fullTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
// "…/a/b/file.ts" → { name: "file.ts", parent: "…/a/b" } (parent keeps at most two segments)
function splitPath(p: string): { name: string; parent: string } {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  const name = parts.pop() || p;
  let parent = parts.join("/");
  if (parts.length > 2) parent = "…/" + parts.slice(-2).join("/");
  return { name, parent };
}

// ---------- unified diff parsing (ported from svn-review) ----------
function parseUnifiedDiff(text: string): File[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: File[] = [];
  let current: File | undefined;
  const flush = () => { if (current) { files.push(current); current = undefined; } };
  let sawIndex = false;
  for (const line of lines) {
    const idx = line.match(/^Index: (.+)$/);
    if (idx) { flush(); sawIndex = true; current = { path: idx[1].trim(), kind: "text", hunks: [] }; continue; }
    const prop = line.match(/^Property changes on: (.+)$/);
    if (prop) { flush(); current = { path: prop[1].trim(), kind: "props", hunks: [], raw: [] }; continue; }
    if (current && current.kind === "props") { if ((current.raw?.length ?? 0) < 80) current.raw!.push(line); continue; }
    if (/^Binary files .* differ$/.test(line) && current) { current.kind = "binary"; continue; }
    const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hm) {
      if (!current) current = { path: "(未知文件)", kind: "text", hunks: [] };
      current.hunks.push({
        header: line,
        oldStart: Number(hm[1]), oldCount: hm[2] === undefined ? 1 : Number(hm[2]),
        newStart: Number(hm[3]), newCount: hm[4] === undefined ? 1 : Number(hm[4]),
        lines: [],
      });
      continue;
    }
    if (current && current.kind === "text" && current.hunks.length > 0) {
      const hunk = current.hunks[current.hunks.length - 1];
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.length === 0) {
        if (hunk.lines.length < 3000) hunk.lines.push({ t: line.length === 0 ? " " : line[0], s: line.slice(1) });
      }
    }
  }
  flush();
  if (!sawIndex && files.length === 0 && text.trim()) {
    files.push({ path: "(原始 diff)", kind: "raw", hunks: [], raw: text.replace(/\r\n/g, "\n").split("\n") });
  }
  return files;
}
function countChanges(file: File): { added: number; deleted: number } {
  let added = 0, deleted = 0;
  for (const hk of file.hunks) for (const l of hk.lines) { if (l.t === "+") added++; else if (l.t === "-") deleted++; }
  return { added, deleted };
}
function statsOf(files: File[]): { added: number; deleted: number } {
  let added = 0, deleted = 0;
  for (const f of files) { const s = countChanges(f); added += s.added; deleted += s.deleted; }
  return { added, deleted };
}
type Cell = { no: number; mark: string; text: string; kind: "del" | "add" | "ctx" };
function pairHunk(hunk: Hunk): Array<{ l: Cell | null; r: Cell | null }> {
  const rows: Array<{ l: Cell | null; r: Cell | null }> = [];
  const pendingDels: Cell[] = [];
  let oldNo = hunk.oldStart, newNo = hunk.newStart;
  const flushDels = () => { for (const d of pendingDels) rows.push({ l: d, r: null }); pendingDels.length = 0; };
  for (const line of hunk.lines) {
    if (line.t === "-") pendingDels.push({ no: oldNo++, mark: "-", text: line.s, kind: "del" });
    else if (line.t === "+") {
      const right: Cell = { no: newNo++, mark: "+", text: line.s, kind: "add" };
      const left = pendingDels.shift();
      rows.push(left !== undefined ? { l: left, r: right } : { l: null, r: right });
    } else {
      flushDels();
      rows.push({ l: { no: oldNo++, mark: " ", text: line.s, kind: "ctx" }, r: { no: newNo++, mark: " ", text: line.s, kind: "ctx" } });
    }
  }
  flushDels();
  return rows;
}
// ---------- syntax highlighting (lightweight, per-line) ----------
// 语言识别：返回 hljs 语言名（未识别返回空串走纯文本）
function langOf(path: string): string {
  const ext = (path.split(".").pop() || "").toLowerCase();
  if (["ts", "tsx", "mts", "cts"].includes(ext)) return "typescript";
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "javascript";
  if (ext === "json") return "json";
  if (ext === "java") return "java";
  if (["xml", "html", "htm", "svg", "tld", "vm"].includes(ext)) return "xml";
  if (ext === "sql" || ext === "prc") return "sql";
  if (ext === "css" || ext === "scss" || ext === "less") return "css";
  if (ext === "py") return "python";
  if (["sh", "bash"].includes(ext)) return "bash";
  if (["yml", "yaml"].includes(ext)) return "yaml";
  if (ext === "md" || ext === "markdown") return "markdown";
  if (["properties", "conf"].includes(ext)) return "properties";
  if (ext === "ini" || ext === "cfg") return "ini";
  if (ext === "c" || ext === "h") return "c";
  if (["cpp", "hpp", "cc", "cxx"].includes(ext)) return "cpp";
  if (ext === "cs") return "csharp";
  if (ext === "go") return "go";
  if (ext === "php") return "php";
  return "";
}
function highlightInto(target: HTMLElement, text: string, lang: string) {
  if (!lang || !text) { target.textContent = text; return; }
  try {
    // hljs 输出对文本本体已做 HTML 转义、token 仅为 span 标签，innerHTML 安全
    target.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    target.textContent = text;
  }
}

function lineNo(line: Cell | null) {
  const cls = "svc-no" + (line?.kind === "del" ? " svc-no-del" : line?.kind === "add" ? " svc-no-add" : "");
  return h("span", { class: cls }, line ? String(line.no) : "");
}
function codeCell(line: Cell | null, wrap: boolean, lang: string) {
  if (line === null) return h("span", { class: "svc-code svc-code-pad" });
  const cls = "svc-code" + (line.kind === "del" ? " svc-code-del" : line.kind === "add" ? " svc-code-add" : "");
  const mcls = "svc-mark svc-mark-" + (line.kind === "del" ? "del" : line.kind === "add" ? "add" : "ctx");
  const text = h("span", { class: "svc-code-text" });
  highlightInto(text, line.text, lang);
  return h("span", { class: cls }, h("span", { class: mcls }, line.mark === " " ? "" : line.mark), text);
}
function ctxRow(count: number): HTMLElement {
  return h("div", { class: "svc-ctx", title: "未变更的上下文行（已折叠）" }, `${count} unmodified lines`);
}
function codeText(text: string, lang: string): HTMLElement {
  const el = h("span", { class: "svc-code-text" });
  highlightInto(el, text, lang);
  return el;
}

// ---------- Markdown 渲染：markdown-it（html:false 防 raw HTML 注入） ----------
// 整篇渲染走 md.render；「变更预览」模式按 hunk 片段调本函数（片段即小文档）。
// 链接仅展示不放行跳转；代码块经 highlight 回调接 hljs。
function renderMarkdown(target: HTMLElement, text: string) {
  target.innerHTML = md.render(text ?? "");
  for (const a of Array.from(target.querySelectorAll("a"))) {
    a.addEventListener("click", (e) => e.preventDefault());
    a.addEventListener("auxclick", (e) => e.preventDefault()); // 中键新标签页跳转同样拦截
  }
}
type MdDeletion = { beforeLine: number; lines: string[] };
// 从行序列（newText 的 0-based 行 + 标记）渲染带红绿块级 diff 高亮的 Markdown，返回变更块跳转锚点
function renderMarkdownDiff(target: HTMLElement, newLines: string[], addedLines: Set<number>, deletions: MdDeletion[]): HTMLElement[] {
  renderMarkdown(target, newLines.join("\n"));
  // fence/code_block 的 data-sl 落在内部 <code> 上，提升到父级 <pre> 统一按块级元素处理
  for (const code of Array.from(target.querySelectorAll("pre > code[data-sl]"))) {
    const pre = code.parentElement;
    if (pre) {
      pre.setAttribute("data-sl", code.getAttribute("data-sl")!);
      pre.setAttribute("data-el", code.getAttribute("data-el")!);
    }
    code.removeAttribute("data-sl");
    code.removeAttribute("data-el");
  }
  // 非代码块跳过尾部空行：markdown-it 常把块后空行算入 el，收缩后既不误染前块，也不让删块错插到前块上方
  const effectiveEnd = (sl: number, el: number, isCode: boolean): number => {
    let end = el;
    if (!isCode) {
      while (end > sl + 1 && !(newLines[end - 1] ?? "").trim()) end--;
    }
    return end;
  };
  const hasAddedInRange = (sl: number, el: number, isCode: boolean): boolean => {
    const end = effectiveEnd(sl, el, isCode);
    for (let ln = sl; ln < end; ln++) {
      if (addedLines.has(ln)) return true;
    }
    return false;
  };
  // 1) 收集块级行号槽位（按文档顺序，天然按源码行号递增）：
  //    - 普通叶子块（不含子 [data-sl]），松散列表单一 li > p 归并到父 li
  //    - 紧缩嵌套列表父 li（markdown-it 对紧缩列表隐藏父项 <p>，其自有文本在 [liSl, firstChildSl) 内）
  type BlockSlot = { el: HTMLElement; sl: number; end: number; tightParentLi?: boolean };
  const allMapped = Array.from(target.querySelectorAll<HTMLElement>("[data-sl]"));
  const slots: BlockSlot[] = [];
  for (const el of allMapped) {
    const sl = Number(el.getAttribute("data-sl"));
    const rawEnd = Number(el.getAttribute("data-el"));
    if (!Number.isFinite(sl) || !Number.isFinite(rawEnd)) continue;
    const firstChildMapped = el.querySelector<HTMLElement>("[data-sl]");
    if (!firstChildMapped) {
      const markEl = (el.tagName === "P" && el.parentElement?.tagName === "LI" && el.parentElement.children.length === 1) ? el.parentElement : el;
      slots.push({ el: markEl, sl, end: effectiveEnd(sl, rawEnd, markEl.tagName === "PRE") });
    } else if (el.tagName === "LI") {
      const childSl = Number(firstChildMapped.getAttribute("data-sl"));
      if (Number.isFinite(childSl) && sl < childSl) {
        slots.push({ el, sl, end: effectiveEnd(sl, childSl, false), tightParentLi: true });
      }
    }
  }
  const BLOCK_TAGS = new Set(["UL", "OL", "PRE", "BLOCKQUOTE", "TABLE", "P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "HR"]);
  // 2) 标绿：按槽位区间判断是否命中新增行
  for (const slot of slots) {
    if (!hasAddedInRange(slot.sl, slot.end, slot.el.tagName === "PRE")) continue;
    if (slot.tightParentLi) {
      // 紧缩嵌套列表父项：仅把首个块级子元素前的行内节点包进 span 高亮，不连累未改的子列表
      const inlineNodes: ChildNode[] = [];
      let curNode = slot.el.firstChild;
      while (curNode && !(curNode.nodeType === 1 && BLOCK_TAGS.has((curNode as HTMLElement).tagName))) {
        inlineNodes.push(curNode);
        curNode = curNode.nextSibling;
      }
      if (inlineNodes.length > 0) {
        const span = h("span", { class: "svc-md-add svc-md-add-inline", "data-md-change": "1" });
        slot.el.insertBefore(span, inlineNodes[0]);
        for (const n of inlineNodes) span.appendChild(n);
      }
    } else {
      slot.el.classList.add("svc-md-add");
      slot.el.dataset.mdChange = "1";
    }
  }
  // 3) 插红：每个非空删除组按 beforeLine 原地插入到对应新侧块之前
  const nonEmptyDels = deletions.filter((d) => d.lines.some((s) => s.trim().length > 0));
  if (nonEmptyDels.length > 0) {
    const findSlot = (beforeLine: number): BlockSlot | null => {
      for (const s of slots) {
        if (s.sl >= beforeLine || (s.sl < beforeLine && beforeLine < s.end)) return s;
      }
      return null;
    };
    const isSameKindChild = (tag: string, firstLine: string): boolean => {
      if (tag === "TABLE" || tag === "THEAD" || tag === "TBODY") return firstLine.includes("|");
      if (tag === "UL" || tag === "OL") return /^\s*([-*+]|\d+[.)])\s+/.test(firstLine);
      if (tag === "BLOCKQUOTE") return /^\s*>/.test(firstLine);
      return false;
    };
    const CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "UL", "OL", "BLOCKQUOTE"]);
    for (const del of nonEmptyDels) {
      const delText = del.lines.join("\n");
      const firstLine = del.lines.find((s) => s.trim().length > 0) ?? "";
      const hit = findSlot(del.beforeLine);
      let anchor: HTMLElement | null = hit ? hit.el : null;
      // 若删除落在表格/列表/引用块正上方且内容非同类子项（如删了标题或段落），
      // 将锚点向上提升到最外层同起始行容器，避免把普通删除块错塞进 <thead>/<ul>/<blockquote> 内部
      if (anchor && hit && del.beforeLine <= hit.sl) {
        while (anchor.parentElement && anchor.parentElement !== target && CONTAINERS.has(anchor.parentElement.tagName)) {
          const p = anchor.parentElement;
          const pSl = Number(p.getAttribute("data-sl"));
          const sameStart = Number.isFinite(pSl) && pSl === hit.sl;
          if (!sameStart) break;
          if (isSameKindChild(p.tagName, firstLine)) break;
          anchor = p;
          // THEAD/TBODY 不能作为 div 兄弟插在 TABLE 内，连带提升到 TABLE
          if ((anchor.tagName === "THEAD" || anchor.tagName === "TBODY") && anchor.parentElement?.tagName === "TABLE") {
            anchor = anchor.parentElement;
          }
        }
      }
      if (anchor && anchor.tagName === "LI" && anchor.parentElement) {
        const li = h("li", { class: "svc-md-del svc-md-del-li", "data-md-change": "1" });
        renderMarkdown(li, delText);
        if (li.firstElementChild && (li.firstElementChild.tagName === "UL" || li.firstElementChild.tagName === "OL")) {
          li.classList.add("svc-md-del-haslist");
        }
        anchor.parentElement.insertBefore(li, anchor);
      } else if (anchor && anchor.tagName === "TR" && anchor.parentElement) {
        const cols = Math.max(1, anchor.children.length);
        const tr = h("tr", { class: "svc-md-del-tr", "data-md-change": "1" });
        const td = document.createElement("td");
        td.colSpan = cols;
        const inner = h("div", { class: "svc-md-del" });
        renderMarkdown(inner, delText);
        td.appendChild(inner);
        tr.appendChild(td);
        anchor.parentElement.insertBefore(tr, anchor);
      } else {
        const box = h("div", { class: "svc-md-del", "data-md-change": "1" });
        renderMarkdown(box, delText);
        if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(box, anchor);
        else target.appendChild(box);
      }
    }
  }
  // 3) 收集变更块跳转锚点：按文档顺序，连续相邻的变更节点归为一个变更块
  const marked = Array.from(target.querySelectorAll<HTMLElement>("[data-md-change='1']"));
  const changeEls: HTMLElement[] = [];
  for (let i = 0; i < marked.length; i++) {
    const cur = marked[i];
    const prev = i > 0 ? marked[i - 1] : null;
    const adjacent = !!(prev && prev.parentElement === cur.parentElement && prev.nextElementSibling === cur);
    if (!adjacent) changeEls.push(cur);
  }
  return changeEls;
}
// md 变更预览：取一轮 diff 每个 hunk 的新侧内容并叠加红绿块级 diff 高亮
function renderMdPreview(container: HTMLElement, file: File) {
  const holder = h("div", { class: "svc-md" + (file.hunks.length > 1 ? " svc-md-multi" : "") });
  file.hunks.forEach((hunk, hi) => {
    const block = h("div", { class: "svc-md-block" });
    if (file.hunks.length > 1) block.appendChild(h("div", { class: "svc-md-sep" }, `变更片段 ${hi + 1} / ${file.hunks.length}`));
    const body = h("div");
    const newLines: string[] = [];
    const addedLines = new Set<number>();
    const deletions: MdDeletion[] = [];
    let pendingDel: MdDeletion | null = null;
    for (const l of hunk.lines) {
      if (l.t === "-") {
        if (!pendingDel) { pendingDel = { beforeLine: newLines.length, lines: [] }; deletions.push(pendingDel); }
        pendingDel.lines.push(l.s);
      } else {
        pendingDel = null;
        if (l.t === "+") addedLines.add(newLines.length);
        newLines.push(l.s);
      }
    }
    renderMarkdownDiff(body, newLines, addedLines, deletions);
    block.appendChild(body);
    holder.appendChild(block);
  });
  container.appendChild(holder);
}

// ---------- resizable left/right splitter ----------
let leftWidth = 440; // px, persisted through the service (/pref)
const LEFT_MIN = 220;
// 变更详情布局（AI 每次改动 + 工作副本共用）：side=左右分栏 / bottom=详情在底部（左列表在上），
// 模式与 bottom 高度均持久化；文件查看页签固定左右分栏
let editsLayout: "side" | "bottom" = "side";
const BOTTOM_MIN = 160;
let editsBottomH = 340;
let editsLayoutSeg: HTMLElement | null = null;
let editsSplitterEl: HTMLElement | null = null;
let wcSplitterEl: HTMLElement | null = null;

function applyPaneLayout(leftEl: HTMLElement, sp: HTMLElement | null) {
  const bodyEl = leftEl.parentElement as HTMLElement | null;
  if (bodyEl) bodyEl.classList.toggle("svc-body-vert", editsLayout === "bottom");
  // 分隔条直接持引用 + 内联样式钉死尺寸（横向模式基础样式无高度，类切换一旦失效即 0 高隐形不可交互）
  if (sp) {
    sp.classList.toggle("svc-splitter-h", editsLayout === "bottom");
    if (editsLayout === "bottom") {
      sp.style.width = "100%";
      sp.style.height = "14px";
      sp.style.flex = "0 0 14px";
    } else {
      sp.style.width = "9px";
      sp.style.height = "";
      sp.style.flex = "";
    }
  }
  if (editsLayout === "side") {
    leftEl.style.width = leftWidth + "px";
    leftEl.style.height = "";
  } else {
    leftEl.style.width = "";
    leftEl.style.height = editsBottomH + "px";
  }
}

function applyWidths() {
  fileLeft.style.width = leftWidth + "px";
  applyPaneLayout(editsLeft, editsSplitterEl);
  applyPaneLayout(wcLeft, wcSplitterEl);
  if (editsLayoutSeg) {
    for (const btn of Array.from(editsLayoutSeg.children) as HTMLElement[]) {
      btn.classList.toggle("svc-on", btn.dataset.mode === editsLayout);
    }
  }
}
function saveEditsLayoutPref() {
  void svc("/pref", { key: "editsLayout", value: editsLayout }).catch(() => {});
}
function makeSplitter(body: HTMLElement, mode?: () => "side" | "bottom"): HTMLElement {
  const sp = h("div", { class: "svc-splitter", title: "拖动调整分栏大小" });
  // pointer 事件（非 mouse）：setPointerCapture 需要 pointerId，mouse 事件没有该字段
  sp.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const vertical = !!(mode && mode() === "bottom");
    document.body.classList.add(vertical ? "svc-resizing-vert" : "svc-resizing");
    // 拖动可能滑出 iframe 边界（竖直拖尤其容易从底边出去，事件丢失即"卡死"）——
    // pointer capture 把后续事件锁在分隔条上；try 包裹兼容不支持的环境
    try { sp.setPointerCapture((e as PointerEvent).pointerId); } catch {}
    const zoom = parseFloat(document.body.style.zoom || "1") || 1; // 缩放下 clientX/Y 是视觉坐标，宽度值是内容坐标
    const onMove = (ev: PointerEvent) => {
      if (vertical) {
        const bodyH = body.getBoundingClientRect().height / zoom;
        editsBottomH = Math.max(BOTTOM_MIN, Math.min(bodyH - 220 / zoom, startH + (ev.clientY - startY) / zoom));
      } else {
        const bodyW = body.getBoundingClientRect().width / zoom;
        leftWidth = Math.max(LEFT_MIN, Math.min(bodyW - 320 / zoom, startW + (ev.clientX - startX) / zoom));
      }
      applyWidths();
    };
    const onUp = (ev: PointerEvent) => {
      sp.removeEventListener("pointermove", onMove);
      sp.removeEventListener("pointerup", onUp);
      sp.removeEventListener("pointercancel", onUp);
      document.body.classList.remove(vertical ? "svc-resizing-vert" : "svc-resizing");
      try { sp.releasePointerCapture(ev.pointerId); } catch {}
      void svc("/pref", { key: vertical ? "editsBottomH" : "leftWidth", value: vertical ? editsBottomH : leftWidth }).catch(() => {});
    };
    const startY = (e as PointerEvent).clientY;
    const startX = (e as PointerEvent).clientX;
    const startH = editsBottomH;
    const startW = leftWidth;
    sp.addEventListener("pointermove", onMove);
    sp.addEventListener("pointerup", onUp);
    sp.addEventListener("pointercancel", onUp);
  });
  sp.addEventListener("dblclick", () => {
    // 双击复位：上下模式复位列表高度，左右模式复位左栏宽度
    if (mode && mode() === "bottom") { editsBottomH = 340; void svc("/pref", { key: "editsBottomH", value: editsBottomH }).catch(() => {}); }
    else { leftWidth = 440; void svc("/pref", { key: "leftWidth", value: leftWidth }).catch(() => {}); }
    applyWidths();
  });
  return sp;
}
async function loadPrefs() {
  for (const key of ["leftWidth", "editsLayout", "editsBottomH", "defaultDiffView", "defaultWrap", "defaultMdPreview", "uiFontOverride", "codeFontOverride", "uiZoom"] as const) {
    try {
      const r = await svc<{ value?: unknown }>("/pref", { key });
      if (key === "leftWidth" && typeof r.value === "number" && r.value >= LEFT_MIN) leftWidth = r.value;
      if (key === "editsLayout" && (r.value === "side" || r.value === "bottom")) editsLayout = r.value;
      if (key === "editsBottomH" && typeof r.value === "number" && r.value >= BOTTOM_MIN) editsBottomH = r.value;
      if (key === "defaultDiffView" && (r.value === "side" || r.value === "unified" || r.value === "full")) {
        prefs.split = r.value !== "unified";
        prefs.full = r.value === "full";
      }
      if (key === "defaultWrap" && typeof r.value === "boolean") prefs.wrap = r.value;
      if (key === "defaultMdPreview" && typeof r.value === "boolean") prefs.mdPreview = r.value;
      if (key === "uiFontOverride" && typeof r.value === "string") uiFontOverride = r.value;
      if (key === "codeFontOverride" && typeof r.value === "string") codeFontOverride = r.value;
      if (key === "uiZoom" && typeof r.value === "number" && r.value >= 80 && r.value <= 150) uiZoom = r.value;
    } catch {}
  }
  applyFonts();
  applyZoom();
  await loadFileRecents();
  applyWidths();
}
function renderFileDiff(container: HTMLElement, file: File, opts: { split: boolean; wrap: boolean; bare?: boolean; onChip?: (path: string) => void; openPath?: (file: File) => string; mdPreview?: boolean }) {
  const stats = countChanges(file);
  const section = h("section", { class: "svc-file" });
  if (!opts.bare) {
    section.appendChild(h("div", { class: "svc-file-head" },
      h("span", { class: "svc-path", title: file.path }, file.path),
      file.kind === "text" && (stats.added || stats.deleted)
        ? h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + stats.added), h("span", { class: "svc-stat-del" }, "−" + stats.deleted))
        : null,
      file.kind === "binary" ? h("span", { class: "svc-note" }, "二进制文件") : null,
      file.kind === "props" ? h("span", { class: "svc-note" }, "属性变更") : null,
      ...(opts.openPath ? openButtonsFor(opts.openPath(file)) : []),
    ));
  }
  const wrapCls = opts.wrap ? " svc-wrap" : "";
  if (file.kind === "deleted") {
    section.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, "文件已删除"),
        h("div", { class: "svc-empty-note" }, "该文件在本轮已被删除，无 diff 可显示。"))));
  } else if (file.kind === "binary") section.appendChild(h("div", { class: "svc-file-note" }, "二进制文件，不显示内容对照。"));
  else if (file.kind === "props") section.appendChild(h("pre", { class: "svc-file-note", style: "white-space:pre-wrap;margin:0;font-family:var(--svc-mono)" }, (file.raw ?? []).join("\n")));
  else if (file.kind === "raw") section.appendChild(h("pre", { class: "svc-file-note" + wrapCls, style: "white-space:pre;margin:0;font-family:var(--svc-mono)" }, (file.raw ?? []).join("\n")));
  else if (file.hunks.length === 0) section.appendChild(h("div", { class: "svc-file-note" }, "该文件没有可显示的文本差异。"));
  else if (opts.mdPreview && /\.(md|markdown)$/i.test(file.path)) {
    // Markdown 预览：每轮 diff 按 hunk 新侧内容（上下文 + 新增）渲染成排版后的文档片段
    renderMdPreview(section, file);
    container.appendChild(section);
    return;
  }
  else {
    const lang = langOf(file.path);
    const body = h("div", { class: "svc-fileview-body" + wrapCls });
    const leftPanes: HTMLElement[] = [];
    const rightPanes: HTMLElement[] = [];
    let prevEndNew = 0;
    for (const hunk of file.hunks) {
      // Collapsed context between hunks (like the built-in chat diff):
      // "N unmodified lines" derived from the hunk headers' new-file ranges.
      const gap = hunk.newStart - prevEndNew - 1;
      if (gap > 0) body.appendChild(ctxRow(gap));
      if (opts.split && opts.wrap) {
        for (const row of pairHunk(hunk)) body.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.l), codeCell(row.l, true, lang), lineNo(row.r), codeCell(row.r, true, lang)));
      } else if (opts.split) {
        // split + no-wrap: two synchronized panes with a fixed center gutter.
        body.classList.add("svc-split-nowrap");
        const panes = h("div", { class: "svc-split-panes" });
        const pl = h("div", { class: "svc-pane svc-pane-l" });
        const pr = h("div", { class: "svc-pane svc-pane-r" });
        for (const row of pairHunk(hunk)) {
          pl.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.l), codeCell(row.l, false, lang)));
          pr.appendChild(h("div", { class: "svc-splitrow", title: hunk.header }, lineNo(row.r), codeCell(row.r, false, lang)));
        }
        panes.appendChild(pl); panes.appendChild(pr);
        body.appendChild(panes);
        leftPanes.push(pl); rightPanes.push(pr);
      } else {
        let oldNo = hunk.oldStart, newNo = hunk.newStart;
        for (const line of hunk.lines) {
          const kind: Cell["kind"] = line.t === "+" ? "add" : line.t === "-" ? "del" : "ctx";
          const shownNo = kind === "del" ? oldNo : newNo;
          body.appendChild(h("div", { class: "svc-urow", title: hunk.header },
            h("span", { class: "svc-no" + (kind === "del" ? " svc-no-del" : kind === "add" ? " svc-no-add" : "") }, String(shownNo)),
            h("span", { class: "svc-code svc-u-code" + (kind === "del" ? " svc-code-del" : kind === "add" ? " svc-code-add" : "") },
              h("span", { class: "svc-mark svc-mark-" + (kind === "del" ? "del" : kind === "add" ? "add" : "ctx") }, line.t === " " ? "" : line.t),
              codeText(line.s, lang))));
          if (kind !== "add") oldNo++;
          if (kind !== "del") newNo++;
        }
      }
      prevEndNew = Math.max(prevEndNew, hunk.newStart + hunk.newCount - 1);
    }
    if (leftPanes.length > 0) {
      // Synchronize horizontal scrolling across every pane of this file:
      // the left pane owns the visible scrollbar, the right pane follows.
      const all = [...leftPanes, ...rightPanes];
      let syncing = false;
      for (const p of all) {
        p.addEventListener("scroll", () => {
          if (syncing) return;
          syncing = true;
          for (const q of all) if (q !== p) q.scrollLeft = p.scrollLeft;
          syncing = false;
        });
      }
      for (const p of rightPanes) {
        p.addEventListener("wheel", (e) => {
          const we = e as WheelEvent;
          if (Math.abs(we.deltaX) > Math.abs(we.deltaY)) { e.preventDefault(); leftPanes[0].scrollLeft += we.deltaX; }
        }, { passive: false });
      }
    }
    section.appendChild(body);
  }
  container.appendChild(section);
}

// 可搜索下拉选择器（显示值不可编辑）：点击弹出过滤面板，输入关键字过滤，点选回调 onPick
// items: { label 显示行, stats 右侧统计(可省), value 选中值, title 悬停全文(可省) }；cur 当前显示项（同结构）
// 全局单例：同一时刻只开一个弹层，右栏重绘或打开新弹层前先关旧弹层（清外点监听器）
function makeSearchSelect(cur: { label: string; stats?: string; title?: string; value: number }, items: Array<{ label: string; stats?: string; value: number; title?: string }>, onPick: (value: number) => void): HTMLElement {
  const wrap = h("div", { class: "svc-roundsel" });
  const pop = h("div", { class: "svc-popsel", style: "display:none" });
  const filter = h("input", { class: "svc-popsel-filter", placeholder: "输入关键字过滤…" });
  const listEl = h("div", { class: "svc-popsel-list" });
  pop.appendChild(filter); pop.appendChild(listEl);
  const close = () => {
    pop.style.display = "none";
    document.removeEventListener("click", onDoc, true);
    if (closeOpenSelect === close) closeOpenSelect = null;
  };
  const onDoc = (ev: MouseEvent) => { if (!wrap.contains(ev.target as Node)) close(); };
  const renderList = () => {
    clear(listEl);
    const q = (filter as HTMLInputElement).value.trim().toLowerCase();
    let hit = 0;
    items.forEach((L) => {
      // 关键字同时匹配显示行与悬停全文（如同名不同目录的文件可按目录搜）
      if (q && !L.label.toLowerCase().includes(q) && !((L.title ?? "")).toLowerCase().includes(q)) return;
      hit++;
      listEl.appendChild(h("button", { class: "svc-popsel-item" + (L.value === cur.value ? " svc-cur" : ""), type: "button", title: L.title ?? L.label, onClick: () => { close(); if (L.value !== cur.value) onPick(L.value); } },
        h("span", { class: "svc-label" }, L.label),
        L.stats ? h("span", { class: "svc-popsel-stats" }, L.stats) : null));
    });
    if (hit === 0) listEl.appendChild(h("div", { class: "svc-popsel-empty" }, "没有匹配的项"));
  };
  wrap.appendChild(h("button", { class: "svc-roundsel-btn", type: "button", title: cur.title ?? cur.label, onClick: () => {
    if (pop.style.display !== "none") { close(); return; }
    closeOpenSelect?.();
    pop.style.display = "";
    (filter as HTMLInputElement).value = "";
    renderList();
    document.addEventListener("click", onDoc, true);
    closeOpenSelect = close;
    (filter as HTMLInputElement).focus();
  } },
    h("span", { class: "svc-label" }, cur.label),
    cur.stats ? h("span", { class: "svc-popsel-stats" }, cur.stats) : null,
    h("span", { class: "svc-chev" }, "▾")));
  wrap.appendChild(pop);
  filter.addEventListener("input", renderList);
  wrap.addEventListener("keydown", (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopPropagation(); close(); } });
  return wrap;
}

// ---------- detail pane (shared by both views) ----------
// 变更块导航状态所属的"文件|全文"键（paintDetail 据此判断是否重置导航）
let fullNavKey = "";
// 当前打开的下拉弹层的关闭函数：右栏重绘/新弹层打开前先关，避免外点监听器与脱离 DOM 的弹层残留
let closeOpenSelect: (() => void) | null = null;
// 文件选择项：同文件多条按时间正序编号（最老=第 1 次，最新=第 N 次），与轮次编号方向一致
function fileSelectItems(files: File[]): Array<{ label: string; stats?: string; value: number; title?: string }> {
  const seqByPos = new Map<number, number>();
  const pathTotal = new Map<string, number>();
  for (let i = files.length - 1; i >= 0; i--) {
    const p = files[i].path;
    const n = (pathTotal.get(p) ?? 0) + 1;
    pathTotal.set(p, n);
    seqByPos.set(i, n);
  }
  return files.map((f, i) => {
    const st = countChanges(f);
    const bsp = splitPath(f.path);
    const dup = (pathTotal.get(f.path) ?? 1) > 1;
    return { value: i, label: dup ? `${bsp.name} · 第 ${seqByPos.get(i) ?? 1} 次` : bsp.name, stats: f.kind === "deleted" ? "已删除" : (st.added || st.deleted) ? `+${st.added} −${st.deleted}` : "", title: f.path };
  });
}
type DetailModel = {
  title: string;          // selection heading (file path or entry title)
  when?: string;         // 行1 标题后的时间（三种分组模式统一：标题 · 时间）
  tip?: string;          // 行1 标题的悬停补充（如回合的类型摘要与起止时间）
  files: File[];
  activeFile: number;
  split: boolean;
  wrap: boolean;
  note?: string;          // shown when files is empty
  emptyFiles?: string[];  // 空态附带的文件路径清单（如删除记录展示被删文件）
  absPathOf?: (file: File) => string;  // 绝对路径解析（供"打开文件"按钮），换不出返回空串则隐藏按钮
};
let detailNav: ((delta: number) => void) | null = null; // keyboard hook for the current detail

function seg(container: HTMLElement, items: Array<{ label: string; on: boolean; onClick: () => void }>) {
  const seg = h("div", { class: "svc-seg", role: "group" });
  for (const it of items) seg.appendChild(h("button", { class: "svc-btn" + (it.on ? " svc-on" : ""), type: "button", "aria-pressed": it.on ? "true" : "false", onClick: it.onClick }, it.label));
  container.appendChild(seg);
}

function paintDetail(host: HTMLElement, model: DetailModel, repaint: () => void, onNav?: (idx: number) => void) {
  detailNav = null;
  // 变更块导航状态只在"记录、文件、全文或预览模式变化"时重置——同一记录切换行保留位置，切同文件的另一记录自动重定位
  const firstIdx = model.files.length ? Math.max(0, Math.min(model.activeFile, model.files.length - 1)) : 0;
  const navKey = model.files.length ? `${model.title}|${model.when ?? ""}|${model.files[firstIdx].path}|${prefs.full ? 1 : 0}|${prefs.mdPreview ? 1 : 0}` : "";
  if (fullNavKey !== navKey) { fullNavKey = navKey; fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1; fullNav.autoJumped = false; }
  // 右栏统一结构（原型方案 A，三种分组模式同构）：
  //   行1 上下文（标题+统计）/ 行2 工具栏（子项选择器+视图控件+变更块跳转+打开）/ 行3 细路径 / 内容区（唯一滚动）
  const { head, body } = rightPanel(host);
  body.classList.add("svc-fit");
  if (model.files.length === 0) {
    head.style.display = "none";
    const listEl = model.emptyFiles && model.emptyFiles.length
      ? h("div", { class: "svc-empty-files" }, ...model.emptyFiles.map((p) => h("div", { class: "svc-empty-file", title: p }, p)))
      : null;
    body.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, model.title + (model.when ? ` · ${model.when}` : "")),
        h("div", { class: "svc-empty-note" }, model.note ?? "没有可显示的差异。"),
        listEl)));
    return;
  }
  const line1 = h("div", { class: "svc-row", style: "min-width:0" });
  head.appendChild(line1);
  const stats = statsOf(model.files);
  const total = model.files.length;
  const idx = Math.max(0, Math.min(model.activeFile, total - 1));
  const multi = total > 1;

  line1.appendChild(h("span", { class: "svc-head-path", title: model.tip ?? model.title }, model.title + (model.when ? ` · ${model.when}` : "")));
  if (stats.added || stats.deleted) line1.appendChild(h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + stats.added), h("span", { class: "svc-stat-del" }, "−" + stats.deleted)));
  // 工具栏：子项选择器（多文件时）+ 视图控件（全局入口）+ 变更块跳转 + 打开
  const bar = h("div", { class: "svc-toolbar" });
  if (multi) {
    const items = fileSelectItems(model.files);
    bar.appendChild(makeSearchSelect(items[idx], items, (i) => onNav?.(i)));
  }
  const cur = model.files[idx];
  const inFull = prefs.full && !!model.absPathOf;
  const inMdPreview = prefs.mdPreview && /\.(md|markdown)$/i.test(cur.path);
  seg(bar, [
    { label: "并排", on: model.split && !inFull, onClick: () => { prefs.split = true; prefs.full = false; repaint(); } },
    { label: "统一", on: !model.split && !inFull, onClick: () => { prefs.split = false; prefs.full = false; repaint(); } },
    ...(model.absPathOf ? [{ label: "全文", on: prefs.full, onClick: () => { prefs.full = !prefs.full; repaint(); } }] : []),
  ]);
  bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (model.wrap && !inMdPreview ? " svc-on" : ""), type: "button", disabled: inMdPreview, title: inMdPreview ? "Markdown 渲染预览下自动换行" : undefined, "aria-pressed": model.wrap ? "true" : "false", onClick: () => { const sc = host.querySelector(".svc-detail") as HTMLElement | null; if (sc && sc.scrollTop > 0) pendingRightScroll = sc.scrollTop; prefs.wrap = !prefs.wrap; repaint(); } }, "换行"));
  if (model.files.some((f) => /\.(md|markdown)$/i.test(f.path))) {
    bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.mdPreview ? " svc-on" : ""), type: "button", title: "Markdown 以渲染预览显示（差异态展示变更片段，全文态渲染整篇文档）", "aria-pressed": prefs.mdPreview ? "true" : "false", onClick: () => { prefs.mdPreview = !prefs.mdPreview; repaint(); } }, "预览"));
  }
  const navSlot = h("span", { class: "svc-navslot" });
  bar.appendChild(navSlot);
  if (model.absPathOf && cur.kind !== "deleted") for (const b of openButtonsFor(model.absPathOf(cur))) bar.appendChild(b);
  head.appendChild(bar);
  // 行3：当前文件全路径（三种模式统一；随选择器切换）
  head.appendChild(h("div", { class: "svc-head-sub", title: cur.path }, cur.path));

  // 内容区：唯一滚动容器（body 是 svc-fit 纵向 flex，直接承载内容，不再套不可滚的外壳——
  // 否则按 ".svc-detail" 查找滚动位置会命中外壳恒为 0；renderFullFileInto 会清空宿主，独立容器不波及头部）
  const content = h("div", { class: "svc-detail", style: "flex:1;min-height:0" });
  body.appendChild(content);

  // 只渲染当前选中文件；全文模式需能解析出本地绝对路径（已删文件不走全文）
  let contentReady = true;
  if (prefs.full && model.absPathOf && cur.kind !== "deleted") {
    const abs = model.absPathOf(cur);
    if (abs) contentReady = renderFullFileInto(content, cur, abs, { wrap: model.wrap, repaint, bare: true, split: model.split, mdPreview: prefs.mdPreview });
    else renderFileDiff(content, cur, { split: model.split, wrap: model.wrap, bare: true, mdPreview: prefs.mdPreview });
  } else {
    renderFileDiff(content, cur, { split: model.split, wrap: model.wrap, bare: true, openPath: model.absPathOf, mdPreview: prefs.mdPreview });
  }
  if (multi && onNav) {
    detailNav = (delta) => { const next = Math.max(0, Math.min(total - 1, idx + delta)); if (next !== idx) onNav(next); };
  }
  // 变更块跳转挂工具栏右段；仅在内容实际就绪（非全文异步加载占位）时才消费待恢复滚动位置
  if (contentReady && pendingRightScroll != null) {
    const t = pendingRightScroll;
    pendingRightScroll = null;
    fullNav.autoJumped = true;
    requestAnimationFrame(() => { content.scrollTop = t; });
  }
  mountFullNav(navSlot);
}

document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
  // 导航只属于 edits/wc 详情；文件查看与设置页不劫持方向键（否则设置页下拉、全文滚动被拦）
  if (activeView !== "edits" && activeView !== "wc") return;
  if (!detailNav) return;
  if (e.key === "ArrowDown") { e.preventDefault(); detailNav(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); detailNav(-1); }
});

// ---------- global state ----------
let dir: string | null = null;
let sessionId: string | null = null;
let mounted = false;
let tabs: any = null;
let editsWrap!: HTMLElement, wcWrap!: HTMLElement;
let settingsWrap!: HTMLElement, settingsBody!: HTMLElement;
let editsLeft!: HTMLElement, editsRight!: HTMLElement, wcLeft!: HTMLElement, wcRight!: HTMLElement;
let activeView: "edits" | "wc" | "file" | "settings" = "edits";
let preSettingsView: "edits" | "wc" | "file" = "edits";
let fileFilter = "";
let prefs = { split: true, wrap: true, mdPreview: false, full: false };

// edits state
let editsEntries: AnyRecord[] | null = null;
let editsLoading = false;

// 子会话标签：主会话条目返回空串；子代理条目拼「子会话 · {派发描述}（agent 类型）」
function childSuffix(e: AnyRecord): string {
  if (!(e.sessionId && sessionId && String(e.sessionId) !== sessionId)) return "";
  let label = " · 子会话";
  const t = typeof e.sessionTitle === "string" && e.sessionTitle ? String(e.sessionTitle) : "";
  if (t) label += " · " + (t.length > 24 ? t.slice(0, 24) + "…" : t);
  const a = typeof e.agent === "string" && e.agent ? String(e.agent) : "";
  if (a) label += `（${a}）`;
  return label;
}
// 子会话胶囊：文本=子代理名称（agent 字段，缺省"子代理"），悬停=完整描述。
// 空串=主会话条目（无胶囊）
function childTagEl(e: AnyRecord): HTMLElement | null {
  const full = childSuffix(e);
  if (!full) return null;
  const name = typeof e.agent === "string" && e.agent ? e.agent : "子代理";
  return h("span", { class: "svc-childtag", title: full.replace(/^ · /, "") }, name);
}
function childAgentName(e: AnyRecord): string | null {
  if (!(e.sessionId && sessionId && String(e.sessionId) !== sessionId)) return null;
  return typeof e.agent === "string" && e.agent ? e.agent : "子代理";
}
let editsSeq = 0;
let editsSelected: number | null = null;
let editsFilter = "";
let editsGroupBy: "time" | "type" | "file" | "turn" = "time";
let editsTypeFilter: "all" | "edit" | "add" | "other" | "del" = "all";
let editsDateFilter: "all" | "today" | "yesterday" | "older" = "all";
let editsScopeFilter: "all" | "inproject" = "all";
let fileSelKey: string | null = null; // 按文件分组模式下当前选中的文件（解析后的绝对路径）
let turnSelKey: string | null = null; // 按轮次分组模式下当前选中的回合
let editsPollTimer: ReturnType<typeof setInterval> | null = null;
// 会话间视图状态快照：内存保留最近 12 个会话（iframe 存活期内快速切换秒恢复），
// 同时整包持久化到 /pref（键带会话号）——宿主会按需回收/重建面板 iframe，重建后内存 Map 清空，
// 只靠内存会导致"切走再切回状态全丢"（实测复现）；持久化层让重建后的首次 onReady 也能恢复原样。
// 恢复优先级：内存快照（最新，含未及落盘的滚动位置）> /pref 持久化 > 默认值
type EditViewState = {
  view: "edits" | "wc" | "file";  // 该会话离开时所在的页签
  filter: string;
  groupBy: "time" | "type" | "file" | "turn";
  typeFilter: "all" | "edit" | "add" | "del" | "other";
  dateFilter: "all" | "today" | "yesterday" | "older";
  scopeFilter: "all" | "inproject";
  selected: number | null;        // 记录模式选中的索引（数据重载后按 selectedCallId 重新锚定）
  selectedCallId: string | null;
  fileKey: string | null;         // 文件模式选中的文件
  fileRoundCallId: string | null; // 文件模式选中的轮次（callId 锚定，六审 R3）
  turnKey: string | null;         // 轮次模式选中的回合
  leftScroll: number;
  rightScroll: number;
  wcSelected: string | null;      // 工作副本页签选中的文件
  wcFilter: string;
  wcGroupBy: "type" | "dir" | "tree";
  wcTypeFilter: "all" | "modified" | "added" | "deleted" | "replaced" | "conflicted" | "unversioned";
  wcActiveFile: number;
  wcLeftScroll: number;
};
const editViewStates = new Map<string, EditViewState>();
const EDIT_VIEW_STATES_MAX = 12;
let pendingLeftScroll: number | null = null;   // 会话恢复时待消费的滚动位置
let pendingRightScroll: number | null = null;
let pendingSelectedCallId: string | null = null;
let pendingWcLeftScroll: number | null = null;
let pendingWcRightScroll: number | null = null; // wc 视图右栏（.svc-detail）待恢复滚动，与 edits 的 pendingRightScroll 隔离
let editsActiveFile = 0;
let editsParsed = new Map<number, File[]>(); // 随会话缓存整体切换（sessionEditsCache.parsed）
// 按会话缓存 journal 拉取结果（指纹命中即复用，切换会话秒开）
const sessionEditsCache = new Map<string, { fp: string; edits: AnyRecord[]; parsed: Map<number, File[]> }>();
// 按需拉取的改动正文缓存（键 = `${sid}:${entryKey}`，LRU 上限 300 条）：
// /session-edits 全量返回轻量元数据（不截断历史），右栏打开某条/某轮时再通过 /edit-bodies 按需拉正文
type EditBody = { diff: string | null; content: string | null };
const editBodyCache = new Map<string, EditBody>();
const editBodyErrors = new Map<string, string>();
const editBodyInflight = new Map<string, Promise<void>>();
const EDIT_BODY_CACHE_MAX = 300;
const EDIT_TURN_BODY_CAP = 500; // 单轮正文加载上限：防止极端大轮（如旧记录按 180s 聚类出数百条）撑爆内存或缓存抖动
let editBodySeq = 0; // 右栏正文加载代号：切换选中/切会话/切模式递增，过期回调只落缓存不重绘

// wc state
let wcDir: string | null = null; // 会话工程目录（扫描根）
let wcState: "idle" | "loading" | "ready" = "idle";
let wcEntries: Array<{ path: string; item: string }> | null = null;
let wcTruncated = false;
let wcError: string | null = null;
let wcScanSeq = 0; // 工作副本扫描专用序号
let wcDiffSeq = 0; // 单文件 diff 专用序号（与扫描分离，互不判过期）
let wcSelected: string | null = null; // path
let wcDiffPending: string | null = null; // 扫描期间挂起的选中文件（恢复值），扫描完成后由 want 链路重新拉取 diff
let wcFilter = "";
let wcGroupBy: "type" | "dir" | "tree" = "tree"; // 默认目录树（2026-12-15 用户定案；会话快照持久化后以恢复值为准）
let wcTypeFilter: "all" | "modified" | "added" | "deleted" | "replaced" | "conflicted" | "unversioned" = "all";
let wcActiveFile = 0;
const wcParsed = new Map<string, File[]>();
const wcErrors = new Map<string, string>();
const wcTreeCollapsed = new Map<string, boolean>();
let wcTreeDirKeys: string[] = []; // 全树目录键（由未筛选的 wcEntries 建树收集，refreshWcTreeDirKeys 维护）
let wcDiffLoading = false;

function relTo(p: string, base: string | null): string {
  if (!base) return p;
  const norm = p.replace(/\//g, "\\"), b = base.replace(/\//g, "\\").replace(/\\$/, "") + "\\";
  return norm.toLowerCase().startsWith(b.toLowerCase()) ? norm.slice(b.length) : p;
}

// ---------- list helpers ----------
function statusBadge(item: string): { letter: string; cls: string } {
  switch (item) {
    case "modified": return { letter: "M", cls: "M" };
    case "added": return { letter: "A", cls: "A" };
    case "deleted": return { letter: "D", cls: "D" };
    case "replaced": return { letter: "R", cls: "R" };
    case "conflicted": return { letter: "C", cls: "C" };
    case "missing": return { letter: "!", cls: "D" };
    default: return { letter: "?", cls: "Q" };
  }
}
// 空态图标：文件 + 变更符号（弱化呈现，配 svc-empty-box）
function emptyIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const el = document.createElementNS(ns, "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("width", "26");
  el.setAttribute("height", "26");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "1.5");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z M14 3v5h5 M9.5 15h5 M12 12.5v5");
  el.appendChild(p);
  return el;
}
function searchIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const c = document.createElementNS(ns, "circle"); c.setAttribute("cx", "11"); c.setAttribute("cy", "11"); c.setAttribute("r", "7");
  const l = document.createElementNS(ns, "line"); l.setAttribute("x1", "21"); l.setAttribute("y1", "21"); l.setAttribute("x2", "16.65"); l.setAttribute("y2", "16.65");
  svg.appendChild(c); svg.appendChild(l);
  return svg;
}
function searchBox(value: string, placeholder: string, onInput: (v: string) => void, grow = true): HTMLElement {
  const input = h("input", { placeholder, value, onInput: (e: Event) => onInput((e.target as HTMLInputElement).value) });
  return h("div", { class: "svc-search-wrap", style: grow ? "" : "flex:none;margin:6px 6px 2px" }, searchIcon(), input);
}
// 信息图标（ⓘ）：承载两个页签的范围说明（悬停显示）
function infoIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const c = document.createElementNS(ns, "circle"); c.setAttribute("cx", "12"); c.setAttribute("cy", "12"); c.setAttribute("r", "10");
  const l = document.createElementNS(ns, "line"); l.setAttribute("x1", "12"); l.setAttribute("y1", "16"); l.setAttribute("x2", "12"); l.setAttribute("y2", "12");
  const d = document.createElementNS(ns, "line"); d.setAttribute("x1", "12"); d.setAttribute("y1", "8"); d.setAttribute("x2", "12.01"); d.setAttribute("y2", "8");
  svg.appendChild(c); svg.appendChild(l); svg.appendChild(d);
  return svg;
}
// 刷新图标（rotate-cw）
function refreshIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const poly = document.createElementNS(ns, "polyline"); poly.setAttribute("points", "23 4 23 10 17 10");
  const p = document.createElementNS(ns, "path"); p.setAttribute("d", "M20.49 15a9 9 0 1 1-2.12-9.36L23 10");
  svg.appendChild(poly); svg.appendChild(p);
  return svg;
}
// 眼睛图标：面板内查看完整文件内容
function eyeIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z");
  const c = document.createElementNS(ns, "circle"); c.setAttribute("cx", "12"); c.setAttribute("cy", "12"); c.setAttribute("r", "3");
  svg.appendChild(p); svg.appendChild(c);
  return svg;
}
// 外链图标（external-link），用于"用系统默认应用打开"按钮
function extIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6");
  const pl = document.createElementNS(ns, "polyline");
  pl.setAttribute("points", "15 3 21 3 21 9");
  const l = document.createElementNS(ns, "line");
  l.setAttribute("x1", "10"); l.setAttribute("y1", "14"); l.setAttribute("x2", "21"); l.setAttribute("y2", "3");
  svg.appendChild(p); svg.appendChild(pl); svg.appendChild(l);
  return svg;
}
function isAbsPath(p: string): boolean {
  return typeof p === "string" && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\"));
}
// 相对路径按基座目录解析成绝对路径（journal 里的工程内文件是相对形态）；解析不出返回空
function resolvePath(p: string, base: string | null): string {
  if (!p) return "";
  if (isAbsPath(p)) return p;
  if (!base) return "";
  return base.replace(/[\\/]+$/, "") + "\\" + p.replace(/\//g, "\\").replace(/^[\\/]+/, "");
}
function openExternally(abs: string) {
  void svc<{ ok?: boolean; error?: string }>("/open", { path: abs }).then((r) => {
    if (r && r.error) void host.toast({ kind: "error", message: "打开失败：" + r.error });
  }, (e) => {
    void host.toast({ kind: "error", message: String((e as Error)?.message ?? e) });
  });
}
// 文件头右侧的打开按钮（系统默认应用）；abs 为空（换不出绝对路径）时返回空数组
function openButtonsFor(abs: string): HTMLElement[] {
  if (!abs) return [];
  return [
    h("button", { class: "svc-btn svc-openbtn", type: "button", title: "查看完整文件内容", onClick: () => openFileView(abs) }, eyeIcon()),
    h("button", { class: "svc-btn svc-openbtn", type: "button", title: "用系统默认应用打开", onClick: () => openExternally(abs) }, extIcon()),
  ];
}
// A bordered panel with a head strip (search/controls) and a scrolling body.
// Keeps the body's scroll position across repaints (filter typing, refresh).
function leftPanel(left: HTMLElement): { head: HTMLElement; body: HTMLElement } {
  const prev = left.querySelector(".svc-panel-body") as HTMLElement | null;
  const keep = prev ? prev.scrollTop : 0;
  clear(left);
  left.classList.add("svc-panel");
  const head = h("div", { class: "svc-panel-head" });
  const body = h("div", { class: "svc-panel-body" });
  // 旧滚动位置随 dataset 携带到新 body（消费一次即删）：body 绘画函数里的 rAF 注册晚于
  // 这里的 rAF，直接 rAF 恢复会被后注册的 `scrollTop = keep(新 body 实为 0)` 覆盖归零
  if (keep > 0) body.dataset.keep = String(keep);
  left.appendChild(head); left.appendChild(body);
  return { head, body };
}
function rightPanel(right: HTMLElement): { head: HTMLElement; body: HTMLElement } {
  closeOpenSelect?.(); // 右栏即将重建：先关掉挂在其内的下拉弹层（清外点监听器）
  clear(right);
  right.classList.add("svc-panel");
  const head = h("div", { class: "svc-panel-head svc-col" });
  const body = h("div", { class: "svc-panel-body svc-fit" });
  right.appendChild(head); right.appendChild(body);
  return { head, body };
}
// 复制图标（工作副本路径清单一键复制）
function copyIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const rect = document.createElementNS(ns, "rect");
  rect.setAttribute("x", "9"); rect.setAttribute("y", "9"); rect.setAttribute("width", "13"); rect.setAttribute("height", "13"); rect.setAttribute("rx", "2");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1");
  svg.appendChild(rect); svg.appendChild(p);
  return svg;
}
// 文件夹线框图标（目录树节点用）
function folderIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z");
  svg.appendChild(p);
  return svg;
}
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

// 分组折叠：组头可点击展开/收起（历史组一击可达，不必长滚动）。
// 默认首组无条件展开（最新内容直接可见），其余收起；defaultExpandAll=true 时未手动点过的组默认全展；用户点过的组记住显式状态
const groupCollapsedState = new Map<string, boolean>();
function groupedCards(container: HTMLElement, scope: string, groups: Array<{ key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }>, onToggle: () => void, expandAll = false, defaultExpandAll = false) {
  let first = true;
  for (const g of groups) {
    if (g.cards.length === 0) continue;
    const k = scope + ":" + g.key;
    // 搜索时强制展开全部命中组（匹配项不能藏在折叠组里）；否则按记忆状态，无记忆时按 defaultExpandAll / 首组展开
    const collapsed = expandAll ? false : (groupCollapsedState.get(k) ?? (defaultExpandAll ? false : !first));
    container.appendChild(h("div", { class: "svc-dayhead svc-dayhead-tgl", role: "button", title: collapsed ? "展开这一组" : "收起这一组", onClick: () => { groupCollapsedState.set(k, !collapsed); onToggle(); } },
      h("span", { class: "svc-chev" + (collapsed ? " svc-chev-off" : "") }, "▾"),
      h("span", { class: "svc-dayhead-title" }, g.title),
      g.badge ?? null,
      h("span", { class: "svc-dayhead-cnt" }, String(g.cards.length))));
    if (!collapsed) for (const c of g.cards) container.appendChild(c);
    first = false;
  }
}
// body 的滚动保持值：优先 dataset.keep（leftPanel 重建时携带的旧位置，消费一次即删）
function takeBodyKeep(body: HTMLElement): number {
  const v = body.dataset.keep;
  if (v != null) { delete body.dataset.keep; const n = Number(v); return Number.isFinite(n) ? n : 0; }
  return body.scrollTop;
}
function statSpan(added: number, deleted: number) {
  return (added || deleted) ? h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + added), h("span", { class: "svc-stat-del" }, "−" + deleted)) : null;
}

// ---------- edits view ----------
function entryKeyOf(e: AnyRecord): string {
  if (typeof e.key === "string" && e.key) return e.key;
  if (typeof e.callId === "string" && e.callId) return "c:" + e.callId;
  return "";
}
function bodyCacheKey(sid: string, key: string): string {
  return `${sid}:${key}`;
}
function putEditBody(sid: string, key: string, body: EditBody, minCap = EDIT_BODY_CACHE_MAX) {
  const ck = bodyCacheKey(sid, key);
  editBodyCache.delete(ck); // 刷新 LRU 顺序
  editBodyCache.set(ck, body);
  const cap = Math.max(EDIT_BODY_CACHE_MAX, minCap);
  while (editBodyCache.size > cap) {
    const oldest = editBodyCache.keys().next().value;
    if (oldest === undefined) break;
    editBodyCache.delete(oldest);
  }
}
function hasInlineBody(e: AnyRecord): boolean {
  return e.diff !== undefined || e.content !== undefined;
}
function needsEditBody(e: AnyRecord, sid: string | null): boolean {
  if (!sid || hasInlineBody(e)) return false;
  if (e.hasDiff !== true && e.hasContent !== true) return false;
  const k = entryKeyOf(e);
  if (!k) return false;
  return !editBodyCache.has(bodyCacheKey(sid, k));
}
function getEditBody(e: AnyRecord): EditBody {
  if (hasInlineBody(e)) {
    return {
      diff: typeof e.diff === "string" ? e.diff : null,
      content: typeof e.content === "string" ? e.content : null,
    };
  }
  const k = entryKeyOf(e);
  if (sessionId && k) {
    const ck = bodyCacheKey(sessionId, k);
    const hit = editBodyCache.get(ck);
    if (hit) {
      // 命中时刷新 LRU 顺序，避免正在查看的条目先被淘汰
      editBodyCache.delete(ck);
      editBodyCache.set(ck, hit);
      return hit;
    }
  }
  return { diff: null, content: null };
}
// 优先读服务端预计算的轻量增删行数，零 diff 解析开销；旧 service 未返回时回退前端解析
function entryStats(e: AnyRecord, idx?: number): { added: number; deleted: number } {
  if (typeof e.statAdd === "number") return { added: e.statAdd, deleted: Number(e.statDel ?? 0) };
  return idx != null ? statsOf(filesOfEdit(idx)) : { added: 0, deleted: 0 };
}
function missingBodyKeys(idxs: number[]): string[] {
  const sid = sessionId;
  const edits = editsEntries;
  if (!sid || !edits) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const i of idxs) {
    const e = edits[i];
    if (!e) continue;
    const k = entryKeyOf(e);
    if (!k) continue;
    const ck = bodyCacheKey(sid, k);
    // 已命中的键刷新 LRU 位置，防止大轮次分片拉取剩余条目时先把同轮已缓存条目挤出（四审 RISK-2）
    const hit = editBodyCache.get(ck);
    if (hit) { editBodyCache.delete(ck); editBodyCache.set(ck, hit); continue; }
    if (!needsEditBody(e, sid) || seen.has(k) || editBodyErrors.has(ck)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}
function firstBodyError(idxs: number[]): string | null {
  const sid = sessionId;
  const edits = editsEntries;
  if (!sid || !edits) return null;
  for (const i of idxs) {
    const e = edits[i];
    if (!e) continue;
    const k = entryKeyOf(e);
    if (!k) continue;
    const err = editBodyErrors.get(bodyCacheKey(sid, k));
    if (err) return err;
  }
  return null;
}
function loadEditBodies(keys: string[], seq: number, onReady: () => void, minCap = EDIT_BODY_CACHE_MAX) {
  const sid = sessionId;
  if (!sid || keys.length === 0) return;
  // 动态容量至少盖住本批全部键，防止单轮超默认缓存上限时后片淘汰前片导致无限重拉（三审 BUG-2）
  const effCap = Math.max(EDIT_BODY_CACHE_MAX, minCap, keys.length + 20);
  const waits: Array<Promise<void>> = [];
  const toFetch: string[] = [];
  for (const k of keys) {
    const ck = bodyCacheKey(sid, k);
    const inflight = editBodyInflight.get(ck);
    if (inflight) waits.push(inflight);
    else toFetch.push(k);
  }
  // 单次最多批量拉 200 条（匹配服务端上限，超大回合自动分片）
  const CHUNK = 200;
  for (let off = 0; off < toFetch.length; off += CHUNK) {
    const chunk = toFetch.slice(off, off + CHUNK);
    const p = withTimeout(svc<{ ok?: boolean; bodies?: Record<string, EditBody>; error?: string }>("/edit-bodies", { sessionId: sid, keys: chunk }), 15000).then((r) => {
      if (r.error) {
        for (const k of chunk) editBodyErrors.set(bodyCacheKey(sid, k), String(r.error));
        return;
      }
      const bodies = r.bodies ?? ({} as Record<string, EditBody>);
      for (const k of chunk) {
        editBodyErrors.delete(bodyCacheKey(sid, k));
        // 服务端确实未找到该条时也写入空体，防止重绘时死循环重发请求
        putEditBody(sid, k, bodies[k] ?? { diff: null, content: null }, effCap);
      }
    }, (e) => {
      const msg = String((e as Error)?.message ?? e);
      for (const k of chunk) editBodyErrors.set(bodyCacheKey(sid, k), msg);
    }).finally(() => {
      for (const k of chunk) editBodyInflight.delete(bodyCacheKey(sid, k));
    });
    for (const k of chunk) editBodyInflight.set(bodyCacheKey(sid, k), p);
    waits.push(p);
  }
  void Promise.all(waits).then(() => {
    if (seq !== editBodySeq || sessionId !== sid) return;
    onReady();
  });
}
function renderBodyPending(host: HTMLElement, err: string | null, onRetry: () => void) {
  if (err) {
    host.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        h("div", { class: "svc-error", style: "width:100%;box-sizing:border-box" }, "加载改动正文失败：" + err),
        h("button", { class: "svc-btn", type: "button", onClick: onRetry }, "重试"))));
  } else {
    host.appendChild(h("div", { class: "svc-empty" }, "正在加载改动详情…"));
  }
}

function filesOfEdit(i: number): File[] {
  const e = editsEntries![i];
  // 正文尚未按需拉回时不缓存空壳，拉回后再解析写入 editsParsed
  if (needsEditBody(e, sessionId)) return [];
  let files = editsParsed.get(i);
  if (!files) {
    const body = getEditBody(e);
    files = body.diff ? parseUnifiedDiff(body.diff) : [];
    // `write` entries carry the written content instead of a patch: show it
    // as an all-additions diff so new files are reviewable too.
    if (files.length === 0 && body.content && Array.isArray(e.files) && e.files.length) {
      const lines = body.content.replace(/\r\n/g, "\n").split("\n");
      files = e.files.map((p: any) => ({
        path: String(p), kind: "text",
        hunks: [{ header: "@@ -0,0 +1," + lines.length + " @@ (新建/整体写入)", oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines: lines.map((s) => ({ t: "+", s })) }],
      }));
    }
    // 删除条目不造 raw 文件壳（空壳会让 paintDetail 走文件渲染而不显示删除说明）
    if (!e.deleted && files.length === 0 && Array.isArray(e.files) && e.files.length) files = e.files.map((p: any) => ({ path: String(p), kind: "raw", hunks: [], raw: [] }));
    editsParsed.set(i, files);
  }
  return files;
}

// Select a record without rebuilding the list (keeps the left scroll position).
function selectEdit(i: number) {
  editsSelected = i; editsActiveFile = 0;
  pendingSelectedCallId = null; // 手动选中即作废会话恢复锚点（否则下次刷新跳回离开时的旧记录）
  editsLeft.querySelectorAll(".svc-card.svc-on").forEach((n) => n.classList.remove("svc-on"));
  editsLeft.querySelector(`.svc-card[data-i="${i}"]`)?.classList.add("svc-on");
  paintEditsRight();
  trackViewStateChange(sessionId, true); // 选中变化立即落盘（防止 iframe 被回收时丢选中）
}
function selectWc(path: string) {
  wcSelected = path; wcActiveFile = 0;
  wcLeft.querySelectorAll(".svc-card.svc-on").forEach((n) => n.classList.remove("svc-on"));
  const k = wcEntries ? wcEntries.findIndex((en) => en.path === path) : -1;
  if (k >= 0) wcLeft.querySelector(`.svc-card[data-k="${k}"]`)?.classList.add("svc-on");
  trackViewStateChange(sessionId, true); // 同上：选中工作副本文件立即落盘
}

// 拉取当前会话（含子代理）的 journal 元数据（供工作副本"会话改动"扫描复用；失败返回空）
function fetchEdits(): Promise<AnyRecord[]> {
  if (!sessionId) return Promise.resolve([]);
  return svc<{ edits: AnyRecord[] }>("/session-edits", { sessionId, metaOnly: true }).then((r) => r.edits ?? [], () => []);
}

// ---------- 会话间视图状态（切走保存、切回恢复） ----------
// 会话视图状态的 /pref 持久化（键 = `viewState:<sid>`）；与内存 Map 双写双读。
// 关键：保存时机不能只靠 switchSessionContext——宿主可能在任何时刻回收 iframe（页签关闭/应用退出），
// 没有任何回调机会。因此持续追踪"当前会话的可保存状态"（captureLiveViewState），在
// ①会话切换 ②页签/过滤/选中/分组变化 ③滚动（节流）时刷新内存快照并 debounce 落盘，
// 保证任意时刻磁盘上都有一份尽量新的快照，iframe 被杀也能恢复。
const viewStatePersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
function persistViewState(sid: string | null) {
  if (!sid) return;
  const st = editViewStates.get(sid);
  if (!st) return;
  const t = viewStatePersistTimers.get(sid);
  if (t) clearTimeout(t);
  viewStatePersistTimers.set(sid, setTimeout(() => {
    viewStatePersistTimers.delete(sid);
    void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
  }, 600));
}
// 采集当前活跃会话的即时视图状态（DOM 滚动位置 + 模块级过滤/选中），不落 DOM 重绘。
// 只采当前可见页签（activeView）对应容器的滚动：隐藏页签的 scrollTop 读出来恒为 0，
// 无条件采集会把其他页签已保存的滚动位置覆盖成 0（六审 R5）——隐藏页签沿用内存快照旧值
function captureLiveViewState(sid: string | null): EditViewState | null {
  if (!sid) return null;
  const prev = editViewStates.get(sid);
  const body = editsLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  const detail = editsRight.querySelector(".svc-detail") as HTMLElement | null;
  const wcBodyEl = wcLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  const wcDetail = wcRight.querySelector(".svc-detail") as HTMLElement | null;
  const visible = activeView === "settings" ? preSettingsView : activeView;
  return {
    view: visible, // 设置页不算业务视图，保存离开前的页签
    filter: editsFilter,
    groupBy: editsGroupBy,
    typeFilter: editsTypeFilter,
    dateFilter: editsDateFilter,
    scopeFilter: editsScopeFilter,
    selected: editsSelected,
    selectedCallId: editsSelected != null && editsEntries?.[editsSelected] ? String(editsEntries[editsSelected].callId ?? "") : null,
    fileKey: fileSelKey,
    fileRoundCallId,
    turnKey: turnSelKey,
    leftScroll: visible === "edits" && body ? body.scrollTop : (prev?.leftScroll ?? 0),
    rightScroll: visible === "edits" && detail ? detail.scrollTop : (prev?.rightScroll ?? 0),
    wcSelected,
    wcFilter,
    wcGroupBy,
    wcTypeFilter,
    wcActiveFile,
    wcLeftScroll: visible === "wc" && wcBodyEl ? wcBodyEl.scrollTop : (prev?.wcLeftScroll ?? 0),
  };
}
// 更新内存快照 + debounce 落盘（可选仅滚动节流：滚动高频触发时跳过重绘相关字段无影响，字段本就全量采集）
function trackViewStateChange(sid: string | null, immediate = false) {
  if (!sid || activeView === "settings") return;
  const st = captureLiveViewState(sid);
  if (!st) return;
  editViewStates.set(sid, st);
  if (editViewStates.size > EDIT_VIEW_STATES_MAX) {
    const oldest = editViewStates.keys().next().value;
    if (oldest !== undefined && oldest !== sid) { editViewStates.delete(oldest); void svc("/pref", { key: `viewState:${oldest}`, value: null }).catch(() => {}); }
  }
  // 离散变更（页签/过滤/选中/切会话）立即 flush——宿主回收 iframe 不挑时机，600ms debounce 内被杀即丢（六审 R7）；
  // 仅滚动保留 600ms debounce（高频合并，最多丢最后一段滚动）
  if (immediate) {
    if (viewStateRestoring.has(sid)) return; // 同 R2：恢复在途不落盘
    const t = viewStatePersistTimers.get(sid);
    if (t) { clearTimeout(t); viewStatePersistTimers.delete(sid); }
    void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
    return;
  }
  persistViewState(sid);
}
function sanitizeViewState(raw: unknown): EditViewState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as AnyRecord;
  const views = ["edits", "wc", "file"];
  const groupBys = ["time", "type", "file", "turn"];
  const editTypes = ["all", "edit", "add", "del", "other"];
  const dates = ["all", "today", "yesterday", "older"];
  const scopes = ["all", "inproject"];
  const wcGroupBys = ["type", "dir", "tree"];
  const wcTypes = ["all", "modified", "added", "deleted", "replaced", "conflicted", "unversioned"];
  const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback);
  const sOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    view: pickStr(o.view, views, "edits"),
    filter: typeof o.filter === "string" ? o.filter : "",
    groupBy: pickStr(o.groupBy, groupBys, "time"),
    typeFilter: pickStr(o.typeFilter, editTypes, "all"),
    dateFilter: pickStr(o.dateFilter, dates, "all"),
    scopeFilter: pickStr(o.scopeFilter, scopes, "all"),
    selected: typeof o.selected === "number" && Number.isFinite(o.selected) && o.selected >= 0 ? o.selected : null,
    selectedCallId: sOrNull(o.selectedCallId),
    fileKey: sOrNull(o.fileKey),
    fileRoundCallId: sOrNull(o.fileRoundCallId),
    turnKey: sOrNull(o.turnKey),
    leftScroll: num(o.leftScroll),
    rightScroll: num(o.rightScroll),
    wcSelected: sOrNull(o.wcSelected),
    wcFilter: typeof o.wcFilter === "string" ? o.wcFilter : "",
    wcGroupBy: pickStr(o.wcGroupBy, wcGroupBys, "tree"),
    wcTypeFilter: pickStr(o.wcTypeFilter, wcTypes, "all"),
    wcActiveFile: num(o.wcActiveFile),
    wcLeftScroll: num(o.wcLeftScroll),
  };
}
function pickStr<T extends string>(v: unknown, allowed: string[], fallback: T): T {
  return typeof v === "string" && (allowed as string[]).includes(v) ? v as T : fallback;
}

// ---------- 持续追踪当前会话的视图状态（挂接在各状态变更点 + 滚动节流） ----------
let viewStateTrackTimer: ReturnType<typeof setTimeout> | null = null;
function trackViewStateThrottled() { trackViewStateChange(sessionId); }
function trackViewStateScroll() {
  // 滚动高频：500ms 节流，一次定时器覆盖连续滚动
  if (viewStateTrackTimer) return;
  viewStateTrackTimer = setTimeout(() => { viewStateTrackTimer = null; trackViewStateChange(sessionId); }, 500);
}
// 在每个会话内的状态变更点调用：页签切换、过滤/分组/筛选、选中、滚动、diff 打开等
function hookViewStateTracking() {
  const hook = (rootEl: HTMLElement) => {
    rootEl.addEventListener("scroll", (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.classList?.contains("svc-panel-body") || t.classList?.contains("svc-detail"))) trackViewStateScroll();
    }, true); // 捕获阶段：内部滚动容器不冒泡
  };
  hook(editsLeft); hook(editsRight); hook(wcLeft); hook(wcRight); hook(fileLeft); hook(fileRight);
}

function saveEditsViewState(sid: string | null) {
  if (!sid) return;
  const st = captureLiveViewState(sid); // 与持续追踪共用同一采集逻辑，保证口径一致
  if (!st) return;
  editViewStates.set(sid, st);
  if (editViewStates.size > EDIT_VIEW_STATES_MAX) {
    const oldest = editViewStates.keys().next().value;
    if (oldest !== undefined && oldest !== sid) { editViewStates.delete(oldest); void svc("/pref", { key: `viewState:${oldest}`, value: null }).catch(() => {}); }
  }
  // 恢复在途的会话：内存快照是默认态，落盘会覆盖磁盘真实快照（六审 R2）——只留内存，跳过 flush
  if (viewStateRestoring.has(sid)) return;
  // 切会话时刻的保存立即 flush：宿主回收 iframe 不挑时机，debounce 内被杀即丢切换前的状态（六审 R7）
  const t = viewStatePersistTimers.get(sid);
  if (t) { clearTimeout(t); viewStatePersistTimers.delete(sid); }
  void svc("/pref", { key: `viewState:${sid}`, value: JSON.stringify(st) }).catch(() => {});
}
// iframe 重建后的兜底恢复：内存 Map 没有（新 iframe 实例）时从 /pref 读回该会话的持久化快照。
// 内存命中走同步快路径；未命中异步读盘。注意：调用方必须把"拿到的视图"与"重绘"绑定在 Promise 链上，
// 因为异步分支下恢复完成时面板可能已按默认值绘制，需要调用方按返回视图补一次 showView/重绘
let viewStateRestoreSeq = 0; // 恢复代号：快速连切 A→B→C 时只认最新一次的落地，旧响应不 apply（六审 R1）
// 恢复在途的会话集合：这些会话的内存快照还是默认态，切走时跳过落盘（六审 R2——默认态会覆盖磁盘真实快照）
const viewStateRestoring = new Set<string>();
async function restoreViewStateFromPref(sid: string | null): Promise<"edits" | "wc" | "file"> {
  const seq = ++viewStateRestoreSeq;
  const memView = applyEditsViewState(sid); // 内存命中即同步恢复（最新）
  if (!sid || editViewStates.has(sid)) return memView;
  viewStateRestoring.add(sid); // 标记恢复在途：期间该会话的切走保存跳过落盘（内存快照是默认态，落盘会污染磁盘）
  try {
    const r = await svc<{ value?: unknown }>("/pref", { key: `viewState:${sid}` });
    viewStateRestoring.delete(sid);
    if (seq !== viewStateRestoreSeq || sid !== sessionId) return memView; // 迟到响应：目标会话已变，放弃落地（六审 R1）
    // /pref 存的是 JSON 字符串：先反序列化再校验（六审 B1——漏 parse 会让磁盘层整体失效）
    let raw = r.value;
    if (typeof raw === "string") {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    const st = sanitizeViewState(raw);
    if (st) {
      editViewStates.set(sid, st);
      return applyEditsViewState(sid); // 用持久化快照覆盖默认值（含页签/过滤/选中锚点/滚动位置）
    }
  } catch { viewStateRestoring.delete(sid); }
  return memView;
}
function applyEditsViewState(sid: string | null): "edits" | "wc" | "file" {
  const st = sid ? editViewStates.get(sid) : undefined;
  const view = st?.view ?? "edits";
  editsFilter = st?.filter ?? "";
  editsGroupBy = st?.groupBy ?? "time";
  editsTypeFilter = st?.typeFilter ?? "all";
  editsDateFilter = st?.dateFilter ?? "all";
  editsScopeFilter = st?.scopeFilter ?? "all";
  editsSelected = st?.selected ?? null;
  fileSelKey = st?.fileKey ?? null;
  fileRoundCallId = st?.fileRoundCallId ?? null;
  turnSelKey = st?.turnKey ?? null;
  editsActiveFile = 0;
  pendingSelectedCallId = st?.selectedCallId ?? null;
  pendingLeftScroll = st ? st.leftScroll : null;
  // 右栏滚动恢复按视图隔离：edits 的滚动偏移不能被 wc 的 paintDetail 消费（六审 R6），反之亦然
  if (view === "edits") { pendingRightScroll = st ? st.rightScroll : null; pendingWcRightScroll = null; }
  else if (view === "wc") { pendingWcRightScroll = st ? st.rightScroll : null; pendingRightScroll = null; }
  else { pendingRightScroll = null; pendingWcRightScroll = null; }
  wcSelected = st?.wcSelected ?? null;
  wcFilter = st?.wcFilter ?? "";
  wcGroupBy = st?.wcGroupBy ?? "tree";
  wcTypeFilter = st?.wcTypeFilter ?? "all";
  wcActiveFile = st?.wcActiveFile ?? 0;
  pendingWcLeftScroll = st ? st.wcLeftScroll : null;
  return view;
}

function loadEdits() {
  if (!sessionId || editsLoading) return Promise.resolve();
  const sid = sessionId; // 回调只信发起时的会话（防切会话后旧响应写入新会话缓存）
  const seq = ++editsSeq;
  const cached = sessionEditsCache.get(sid);
  // 指纹命中前的乐观渲染：有缓存直接上屏（无 loading 态），没有才进读取态
  if (cached) { editsEntries = cached.edits; editsParsed = cached.parsed; }
  else { editsEntries = null; editsParsed = new Map(); editsLoading = true; paintEditsLeft(); }
  return withTimeout(svc<{ edits: AnyRecord[]; unchanged?: boolean; fingerprint?: string; error?: string }>("/session-edits", { sessionId: sid, fingerprint: cached?.fp, metaOnly: true }), 15000).then((r) => {
    if (seq !== editsSeq) return;
    editsLoading = false;
    // 服务错误体（{error}）不能当成空清单——否则界面谎报"本会话没有改动"
    if ((r as AnyRecord).error) { editsFetchFailed(sid, String((r as AnyRecord).error)); return; }
    if (r.unchanged && cached) {
      // journal 无变化：完全复用缓存（含解析结果）。只有选中锚点漂移时才补重绘——
      // 无条件重绘会把切换会话时恢复的滚动位置清零
      editsEntries = cached.edits; editsParsed = cached.parsed;
      const prevSel = editsSelected;
      reanchorSelected();
      if (editsSelected !== prevSel) { paintEditsLeft(); paintEditsRight(); }
    } else {
      editsEntries = r.edits ?? [];
      const parsed = new Map<number, File[]>();
      editsParsed = parsed;
      invalidateFullFileCaches(editsEntries);
      if (r.fingerprint) { sessionEditsCache.set(sid, { fp: r.fingerprint, edits: editsEntries, parsed }); capSessionEditsCache(sid); }
      reanchorSelected();
      paintEditsLeft(); paintEditsRight();
    }
  }, (e) => {
    if (seq !== editsSeq) return;
    editsFetchFailed(sid, String((e as Error)?.message ?? e));
  });
}
// 拉取失败：保留缓存数据照常展示（清空会把界面打回空态且轮询 unchanged 不会重绘恢复）
function editsFetchFailed(sid: string, msg: string) {
  editsLoading = false;
  dbg("edits-fetch-error", { error: msg.slice(0, 200) });
  const c = sessionEditsCache.get(sid);
  if (c) { editsEntries = c.edits; editsParsed = c.parsed; }
  else editsEntries = null;
  paintEditsLeft();
}
// 会话恢复/数据重载后的选中重锚定：journal 新记录插头部，索引会漂移，按 callId 校正
function reanchorSelected() {
  if (!editsEntries) return;
  if (pendingSelectedCallId) {
    const k = editsEntries.findIndex((e) => String(e.callId ?? "") === pendingSelectedCallId);
    editsSelected = k >= 0 ? k : null;
    pendingSelectedCallId = null;
  } else if (editsSelected != null && editsSelected >= editsEntries.length) {
    editsSelected = null;
  }
}
// 会话缓存上限：超出时淘汰最旧的会话（防多会话使用后缓存无界增长）
function capSessionEditsCache(keepKey: string) {
  const MAX = 8;
  while (sessionEditsCache.size > MAX) {
    let oldest: string | null = null;
    for (const k of sessionEditsCache.keys()) { if (k !== keepKey) { oldest = k; break; } }
    if (!oldest) break;
    sessionEditsCache.delete(oldest);
  }
}

// 轻量轮询：会话有新改动时自动刷新左清单，免手动点「刷新」。
// 守卫：只看 AI 改动页签、面板可见、用户没在输入框里打字；数据没变就不重绘。
function pollEdits() {
  if (activeView !== "edits" || !sessionId || editsLoading) return;
  if (document.visibilityState !== "visible") return;
  // 下拉弹层打开期间不重绘右栏（否则打开中的弹层会被刷新销毁）
  if (closeOpenSelect) return;
  const ae = document.activeElement;
  if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
  const sid = sessionId;
  const seq = ++editsSeq;
  const cached = sessionEditsCache.get(sid);
  const prev = editsEntries;
  void withTimeout(svc<{ edits: AnyRecord[]; unchanged?: boolean; fingerprint?: string; error?: string }>("/session-edits", { sessionId: sid, fingerprint: cached?.fp, metaOnly: true }), 15000).then((r) => {
    if (seq !== editsSeq) return;
    if ((r as AnyRecord).error) return; // 轮询容忍单次失败，下次轮询重试
    if (r.unchanged && cached) {
      editsEntries = cached.edits; editsParsed = cached.parsed;
      if (!prev) { reanchorSelected(); paintEditsBody(); } // 失败态恢复后补一次绘制
      return; // 无变化零成本
    }
    const next = r.edits ?? [];
    if (r.fingerprint) {
      const parsed = new Map<number, File[]>(); // 缓存与现场共用同一个 Map（分离会导致缓存永远不填充）
      sessionEditsCache.set(sid, { fp: r.fingerprint, edits: next, parsed });
      capSessionEditsCache(sid);
      editsParsed = parsed;
    }
    const changed = next.length !== prev?.length ||
      (next.length > 0 && prev && prev.length > 0 && (String(next[0].callId ?? "") !== String(prev[0].callId ?? "") || Number(next[0].ts) !== Number(prev[0].ts)));
    if (!changed) { editsEntries = next; if (!r.fingerprint) editsParsed = new Map(); return; }
    invalidateFullFileCaches(next);
    // journal 是新记录在前（索引会漂移）：优先用会话恢复锚点，其次按 callId 锚定当前选中记录
    const pendingId = pendingSelectedCallId;
    pendingSelectedCallId = null;
    const selId = pendingId ?? (editsSelected != null && prev && prev[editsSelected] ? String(prev[editsSelected].callId ?? "") : "");
    editsEntries = next;
    if (selId) {
      const k = next.findIndex((e) => String(e.callId ?? "") === selId);
      editsSelected = k >= 0 ? k : null;
    } else if (editsSelected != null && editsSelected >= next.length) {
      editsSelected = null;
    }
    paintEditsBody();
    // 文件模式下选中文件可能新增了轮次，同步刷新右栏回放
    if (editsGroupBy === "file" && fileSelKey) paintEditsFileRight();
    if (editsGroupBy === "turn" && turnSelKey) paintEditsTurnRight();
    // 仅当选中记录因轮转/截断消失时才需要收回右侧详情
    if (selId && editsSelected == null) paintEditsRight();
  }, () => { if (seq === editsSeq) editsLoading = false; });
}

// ---------- edits 视图的过滤/分组判定（模块级：轮次回放与列表共用同一套口径） ----------
function editKind(e: AnyRecord): "edit" | "add" | "del" | "other" {
  if (e.deleted) return "del";
  return e.tool === "write" || e.tool === "batchWrite" ? "add" : e.tool === "edit" ? "edit" : "other";
}
function editInDateRange(ts: number): boolean {
  if (editsDateFilter === "all") return true;
  const now = new Date();
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yest0 = today0 - 86400000;
  return editsDateFilter === "today" ? ts >= today0
    : editsDateFilter === "yesterday" ? ts >= yest0 && ts < today0
    : ts < yest0;
}
function editInProject(e: AnyRecord): boolean {
  if (!dir) return false;
  const base = dir.replace(/[\\/]+$/, "").toLowerCase() + "\\";
  const files = Array.isArray(e.files) ? e.files : [];
  return files.some((f) => {
    const abs = resolvePath(String(f), dir);
    return !!abs && abs.replace(/\//g, "\\").toLowerCase().startsWith(base);
  });
}
function editMatchesFilters(e: AnyRecord): boolean {
  if (!editInDateRange(Number(e.ts))) return false;
  if (editsTypeFilter !== "all" && editKind(e) !== editsTypeFilter) return false;
  if (editsScopeFilter === "inproject" && !editInProject(e)) return false;
  const q = editsFilter.trim().toLowerCase();
  if (q) {
    const files = Array.isArray(e.files) ? e.files.map(String).join(" ") : "";
    if (!(files.toLowerCase().includes(q) || String(e.tool).toLowerCase().includes(q))) return false;
  }
  return true;
}
// 条目主文件（第一个文件）按工程目录解析出的分组键
function editFileKey(e: AnyRecord): string {
  const files = Array.isArray(e.files) && e.files.length ? e.files.map(String) : [];
  return files.length ? resolvePath(files[0], dir) : "(未解析到文件路径)";
}

// ---------- 路径复制（AI 每次改动页签，2026-12-15） ----------
// 单文件路径文本：工程内取相对路径（正斜杠），工程外取原路径；Map 去重（小写键防大小写形态重复，保留首现形态），换行分隔。
// 跳过 $ 占位（删除捕获抽出的未解析环境变量路径，如 $TEMP/opencode/x）与含 glob 通配的 rm 参数残留
function filePathsText(files: string[]): string {
  const base = dir ? dir.replace(/[\\/]+$/, "").toLowerCase() + "\\" : "";
  const out = new Map<string, string>();
  for (const f of files) {
    if (!f || f.includes("$") || /[*?]/.test(f)) continue;
    const abs = resolvePath(f, dir) || f;
    const norm = abs.replace(/\//g, "\\");
    const lk = norm.toLowerCase();
    if (base && norm.toLowerCase().startsWith(base)) out.set(lk, norm.slice(base.length).replace(/\\/g, "/"));
    else out.set(lk, abs);
  }
  return Array.from(out.values()).join("\n");
}
// 条目级复制 chip：span 承载（卡片本身是 button，避免 button 嵌套 button 的解析/焦点怪癖），
// stopPropagation 防止触发卡片打开 diff；文本为空时点击无操作
function copyChipEl(getText: () => string, title: string): HTMLElement {
  return h("span", { class: "svc-copychip", title, onClick: (ev: Event) => {
    ev.stopPropagation();
    const text = getText();
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      void host.toast({ kind: ok ? "success" : "error", message: ok ? "已复制文件路径" : "复制失败（剪贴板不可用）" });
    });
  } }, copyIcon());
}
// 工具栏批量复制：遍历当前过滤条件下的全部条目（随“全部位置/仅工程内”范围与其他筛选联动），路径去重换行分隔。
// 只输出工程内文件：跳过删除条目（2026-12-15 用户定案）、删除捕获抽出的 $ 环境变量占位路径、工程外/临时目录文件——
// 输出目标是 svn targets / 提交清单，混入临时与不存在路径只会添乱
function copyEditsListPaths(style: "rel" | "abs") {
  const edits = editsEntries ?? [];
  if (!edits.length) return;
  const base = dir ? dir.replace(/[\\/]+$/, "").toLowerCase() + "\\" : "";
  const out = new Map<string, string>();
  for (const e of edits) {
    if (!editMatchesFilters(e) || e.deleted) continue;
    const files = Array.isArray(e.files) ? e.files.map(String) : [];
    for (const f of files) {
      if (f.includes("$") || /[*?]/.test(f)) continue; // 删除捕获抽出的未解析环境变量占位 / rm glob 残留
      const abs = resolvePath(f, dir) || f;
      const norm = abs.replace(/\//g, "\\");
      if (!(base && norm.toLowerCase().startsWith(base))) continue; // 仅工程内文件
      const lk = norm.toLowerCase();
      if (style === "rel") out.set(lk, norm.slice(base.length).replace(/\\/g, "/"));
      else out.set(lk, norm);
    }
  }
  if (out.size === 0) {
    void host.toast({ kind: "error", message: "当前清单没有可复制的工程内文件路径" });
    return;
  }
  void copyTextToClipboard(Array.from(out.values()).join("\n")).then((ok) => {
    void host.toast({ kind: ok ? "success" : "error", message: ok ? `已复制 ${out.size} 条工程内文件路径` : "复制失败（剪贴板不可用）" });
  });
}

function paintEditsLeft() {
  const { head } = leftPanel(editsLeft);
  head.appendChild(searchBox(editsFilter, "搜索文件 / 工具…", (v) => { editsFilter = v; paintEditsBody(); if (editsGroupBy === "file") paintEditsFileRight(); else if (editsGroupBy === "turn") paintEditsTurnRight(); }));
  head.appendChild(h("span", { class: "svc-pos", title: "记录数", "data-edits-count": "1" }, String((editsEntries ?? []).length)));
  // 批量复制当前清单的文件路径（随全部位置/仅工程内范围与各筛选联动；相对=工程内相对正斜杠）
  head.appendChild(h("button", { class: "svc-btn svc-openbtn svc-actbtn", type: "button", title: "复制当前清单的工程内文件相对路径（换行分隔，随当前筛选与范围；不含临时目录与已删除）", onClick: () => copyEditsListPaths("rel") }, copyIcon(), h("span", null, "相对")));
  head.appendChild(h("button", { class: "svc-btn svc-openbtn svc-actbtn", type: "button", title: "复制当前清单的工程内文件绝对路径（换行分隔，随当前筛选与范围；不含临时目录与已删除）", onClick: () => copyEditsListPaths("abs") }, copyIcon(), h("span", null, "绝对")));
  // 过滤/分组工具行：分组方式（时间/类型/文件）+ 类型过滤 + 日期过滤 + 位置过滤
  const bar = h("div", { style: "flex:1 1 100%;display:flex;gap:4px;flex-wrap:wrap;align-items:center;min-width:0" });
  // 重新分组后右栏也要跟着切换视图；改过滤条件时按文件模式的轮次回放要同步刷新
  const refilter = (apply: () => void) => { apply(); paintEditsLeft(); if (editsGroupBy === "file") paintEditsFileRight(); else if (editsGroupBy === "turn") paintEditsTurnRight(); trackViewStateChange(sessionId, true); };
  seg(bar, [
    { label: "按时间", on: editsGroupBy === "time", onClick: () => { editsGroupBy = "time"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按类型", on: editsGroupBy === "type", onClick: () => { editsGroupBy = "type"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按文件", on: editsGroupBy === "file", onClick: () => { editsGroupBy = "file"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
    { label: "按轮次", on: editsGroupBy === "turn", onClick: () => { editsGroupBy = "turn"; paintEditsLeft(); paintEditsRight(); trackViewStateChange(sessionId, true); } },
  ]);
  seg(bar, [
    { label: "全部类型", on: editsTypeFilter === "all", onClick: () => refilter(() => { editsTypeFilter = "all"; }) },
    { label: "修改", on: editsTypeFilter === "edit", onClick: () => refilter(() => { editsTypeFilter = "edit"; }) },
    { label: "新增", on: editsTypeFilter === "add", onClick: () => refilter(() => { editsTypeFilter = "add"; }) },
    { label: "其他", on: editsTypeFilter === "other", onClick: () => refilter(() => { editsTypeFilter = "other"; }) },
    { label: "删除", on: editsTypeFilter === "del", onClick: () => refilter(() => { editsTypeFilter = "del"; }) },
  ]);
  seg(bar, [
    { label: "全部时间", on: editsDateFilter === "all", onClick: () => refilter(() => { editsDateFilter = "all"; }) },
    { label: "今天", on: editsDateFilter === "today", onClick: () => refilter(() => { editsDateFilter = "today"; }) },
    { label: "昨天", on: editsDateFilter === "yesterday", onClick: () => refilter(() => { editsDateFilter = "yesterday"; }) },
    { label: "更早", on: editsDateFilter === "older", onClick: () => refilter(() => { editsDateFilter = "older"; }) },
  ]);
  seg(bar, [
    { label: "全部位置", on: editsScopeFilter === "all", onClick: () => refilter(() => { editsScopeFilter = "all"; }) },
    { label: "仅工程内", on: editsScopeFilter === "inproject", onClick: () => refilter(() => { editsScopeFilter = "inproject"; }) },
  ]);
  head.appendChild(bar);
  paintEditsBody();
}

// 搜索输入时只重绘列表主体：搜索框留在头部不重建，避免每次按键丢失输入焦点。
function paintEditsBody() {
  const body = editsLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  if (!body) { paintEditsLeft(); return; }
  const keep = takeBodyKeep(body);
  clear(body);
  const edits = editsEntries ?? [];
  const shown: number[] = [];
  edits.forEach((e, i) => { if (editMatchesFilters(e)) shown.push(i); });
  // 头部计数：有过滤条件时显示 已选/总数
  const filtered = editsFilter.trim() || editsTypeFilter !== "all" || editsDateFilter !== "all" || editsScopeFilter !== "all";
  const cnt = editsLeft.querySelector("[data-edits-count]") as HTMLElement | null;
  if (cnt) cnt.textContent = filtered ? `${shown.length}/${edits.length}` : String(edits.length);
  if (editsLoading) { body.appendChild(h("div", { class: "svc-note" }, "正在读取改动记录…")); return; }
  if (!sessionId) { body.appendChild(h("div", { class: "svc-empty" }, "没有会话上下文：在一个会话里打开此面板即可回放该会话的 AI 改动。")); return; }
  if (shown.length === 0) { body.appendChild(h("div", { class: "svc-empty" }, edits.length === 0 ? "本会话还没有 AI 文件改动" : "没有匹配的记录")); return; }
  const makeCard = (i: number): HTMLElement => {
    const e = edits[i];
    const files = Array.isArray(e.files) && e.files.length ? e.files.map(String) : [];
    const sp = files.length ? splitPath(relTo(files[0], dir)) : { name: "（未解析到文件路径）", parent: "" };
    const nameText = files.length > 1 ? `${sp.name}  +${files.length - 1}` : sp.name;
    const badge = e.deleted ? { letter: "D", cls: "D" } : e.tool === "write" ? { letter: "A", cls: "A" } : e.tool === "edit" ? { letter: "M", cls: "M" } : { letter: "R", cls: "R" };
    const st = entryStats(e, i);
    // 单行卡：徽标 + 文件名 + 子会话标记 + 统计 + 时间；工具名/目录退到悬停提示
    return h("button", { class: "svc-card" + (editsSelected === i ? " svc-on" : ""), type: "button", "data-i": String(i), title: `${e.tool} · ${fullTime(Number(e.ts))}${files.length > 1 ? ` · 共 ${files.length} 个文件` : ""}${sp.parent ? ` · ${sp.parent}` : ""}`, onClick: () => selectEdit(i) },
      h("div", { class: "svc-card-meta" },
        h("span", { class: "svc-act svc-act-" + badge.cls }, badge.letter),
        h("span", { class: "svc-card-path", title: files[0] ?? "" }, nameText),
        files.length && !e.deleted ? copyChipEl(() => filePathsText(files), "复制此条目的文件路径（工程内相对 / 工程外绝对，多文件换行分隔）") : null,
        childTagEl(e),
        (st.added || st.deleted) ? statSpan(st.added, st.deleted) : (e.deleted ? h("span", { class: "svc-note", style: "padding:0" }, "已删除") : null),
        h("span", { class: "svc-when", title: fullTime(Number(e.ts)) }, smartWhen(Number(e.ts)))));
  };
  if (editsGroupBy === "file") {
    // 按文件分组：一个文件一张卡片（跨轮次合并，显示轮数与累计统计），点击右侧按轮次回放
    const order: string[] = [];
    const byFile = new Map<string, number[]>();
    for (const i of shown) {
      const k = editFileKey(edits[i]);
      let arr = byFile.get(k);
      if (!arr) { arr = []; byFile.set(k, arr); order.push(k); }
      arr.push(i);
    }
    for (const key of order) {
      const idxs = byFile.get(key)!;
      let added = 0, deleted = 0;
      for (const i of idxs) {
        const s = entryStats(edits[i], i);
        added += s.added; deleted += s.deleted;
      }
      const sp = splitPath(key);
      const first = edits[idxs[0]];
      const kind0 = editKind(first);
      const act = kind0 === "add" ? { cls: "A", letter: "A" } : kind0 === "del" ? { cls: "D", letter: "D" } : { cls: "M", letter: "M" };
      const agents = Array.from(new Set(idxs.map((i) => childAgentName(edits[i])).filter((x) => !!x))) as string[];
      body.appendChild(h("button", { class: "svc-card" + (fileSelKey === key ? " svc-on" : ""), type: "button", "data-f": key, title: `${fullTime(Number(first.ts))} 起 · 共 ${idxs.length} 轮修改${sp.parent ? ` · ${sp.parent}` : ""}`, onClick: () => { fileSelKey = key; editsSelected = null; paintEditsBody(); paintEditsFileRight(); trackViewStateChange(sessionId, true); } },
        h("div", { class: "svc-card-meta" },
          h("span", { class: "svc-act svc-act-" + act.cls }, act.letter),
          h("span", { class: "svc-card-path", title: key }, sp.name),
          key.startsWith("(") ? null : copyChipEl(() => filePathsText([key]), "复制此文件的路径（工程内相对 / 工程外绝对）"),
          agents.length ? h("span", { class: "svc-childtag", title: "子会话参与：" + agents.join("、") }, agents.join("、")) : null,
          h("span", { class: "svc-pos" }, idxs.length + " 轮"),
          (added || deleted) ? statSpan(added, deleted) : null,
          h("span", { class: "svc-dir", title: sp.parent }, sp.parent))));
    }
  } else if (editsGroupBy === "type") {
    // 按修改类型分组：修改（edit）→ 新增（write）→ 其他
    const kindLabel: Record<string, string> = { edit: "修改", add: "新增", del: "删除", other: "其他" };
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const k of ["edit", "add", "del", "other"]) {
      const idx = shown.filter((i) => editKind(edits[i]) === k);
      if (idx.length === 0) continue;
      groups.push({ key: k, title: kindLabel[k], cards: idx.map(makeCard) });
    }
    groupedCards(body, "type", groups, paintEditsBody, !!editsFilter.trim());
  } else if (editsGroupBy === "turn") {
    // 按轮次分组：一个回合一张卡片（第N轮 + 条数 + 类型摘要 + 统计），点击右侧整体回放；
    // 回合按"天"归入折叠分组——长会话百余轮时历史天一击可达
    const turns = buildEditsTurns(edits, shown);
    const nums = buildTurnNumbers(edits);
    const dayGroups: Array<{ key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }> = [];
    const dayIndex = new Map<string, { key: string; title: string; cards: HTMLElement[]; badge?: HTMLElement | null }>();
    const dayAgentSets = new Map<string, Set<string>>();
    for (const t of turns) {
      const idxs = t.idxs;
      const first = edits[idxs[0]], last = edits[idxs[idxs.length - 1]];
      const num = nums.get(t.key) ?? 0;
      const files = idxs.flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []));
      const fileCount = new Set(files).size;
      const kinds = { edit: 0, add: 0, del: 0, other: 0 };
      for (const i of idxs) kinds[editKind(edits[i]) as "edit" | "add" | "del" | "other"] += 1;
      const kindText = [["修改", kinds.edit], ["新增", kinds.add], ["删除", kinds.del], ["其他", kinds.other]].filter((x) => x[1] as number > 0).map((x) => x[0] + " " + x[1]).join(" · ");
      let added = 0, deleted = 0;
      for (const i of idxs) { const s = entryStats(edits[i], i); added += s.added; deleted += s.deleted; }
      const timeRange = fullTime(Number(last.ts)).slice(11, 16) !== fullTime(Number(first.ts)).slice(11, 16)
        ? `${smartWhen(Number(last.ts))} – ${fullTime(Number(first.ts)).slice(11, 16)}`
        : smartWhen(Number(first.ts));
      const child = childSuffix(first); // 子代理回合带上派发描述与代理类型
      const card = h("button", { class: "svc-card" + (turnSelKey === t.key ? " svc-on" : ""), type: "button", "data-t": t.key, title: `第 ${num} 轮 · ${fullTime(Number(last.ts))} – ${fullTime(Number(first.ts))}${kindText ? ` · ${kindText}` : ""}${child}`, onClick: () => { turnSelKey = t.key; editsSelected = null; editsActiveFile = 0; paintEditsBody(); paintEditsTurnRight(); trackViewStateChange(sessionId, true); } },
        h("div", { class: "svc-card-meta" },
          h("span", { class: "svc-card-path", title: kindText }, `第 ${num} 轮 · ${idxs.length} 条 · ${fileCount} 文件`),
          copyChipEl(() => filePathsText(files), "复制此轮次的全部文件路径（工程内相对 / 工程外绝对，换行分隔）"),
          childTagEl(first),
          (added || deleted) ? statSpan(added, deleted) : null,
          h("span", { class: "svc-when", title: timeRange }, smartWhenSec(Number(first.ts)))));
      const d = new Date(Number(first.ts));
      const dk = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let g = dayIndex.get(dk);
      if (!g) { g = { key: dk, title: dayKey(Number(first.ts)), cards: [], badge: null }; dayIndex.set(dk, g); dayGroups.push(g); }
      g.cards.push(card);
      const ag = childAgentName(first);
      if (ag) { let set = dayAgentSets.get(dk); if (!set) { set = new Set(); dayAgentSets.set(dk, set); } set.add(ag); }
    }
    // 天级组头胶囊：聚合全天参与的子代理名称（逐轮覆写会丢较新的子代理且误导）
    for (const g of dayGroups) {
      const set = dayAgentSets.get(g.key);
      if (set && set.size > 0) { const list = Array.from(set); g.badge = h("span", { class: "svc-childtag", title: "含子会话回合：" + list.join("、") }, list.join("、")); }
    }
    groupedCards(body, "turn", dayGroups, paintEditsBody, !!editsFilter.trim());
  } else {
    // group by day, newest first (journal is already newest-first)；键用日历日（跨午夜折叠态不错位）
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const i of shown) {
      const d = new Date(Number(edits[i].ts));
      const dk = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      let g = groups.find((x) => x.key === dk);
      if (!g) { g = { key: dk, title: dayKey(Number(edits[i].ts)), cards: [] }; groups.push(g); }
      g.cards.push(makeCard(i));
    }
    groupedCards(body, "time", groups, paintEditsBody, !!editsFilter.trim());
  }
  if (pendingLeftScroll != null) {
    const t = pendingLeftScroll;
    pendingLeftScroll = null;
    requestAnimationFrame(() => { body.scrollTop = t; });
  } else {
    requestAnimationFrame(() => { body.scrollTop = keep; });
  }
}

// 按轮次分组：优先按 journal 的 turnId（= opencode messageID，一条助手消息即一个回合）；
// 旧记录无 turnId 时按时间间隙聚类（间隔 >180s 或跨会话即切分）。返回按时间倒序的回合列表。
function buildEditsTurns(edits: AnyRecord[], shown: number[]): Array<{ key: string; idxs: number[] }> {
  // 先对全会话条目聚类一次，再把筛选子集映射进去——在筛选后的子集上聚类会让簇键
  // 随筛选变化（簇首被筛掉 → 键变 → 编号表查不到 → 显示"第 0 轮"）
  const shownSet = new Set(shown);
  const out: Array<{ key: string; idxs: number[] }> = [];
  for (const t of clusterEditsTurns(edits, edits.map((_, i) => i))) {
    const idxs = t.idxs.filter((i) => shownSet.has(i));
    if (idxs.length > 0) out.push({ key: t.key, idxs });
  }
  return out;
}
// 全量聚类（编号表与列表共用同一口径）；簇键 = 簇内最旧条目的 callId/ts——
// 新记录只会加入簇头或开新簇，已有簇的键保持稳定（turnSelKey 选中不丢）
function clusterEditsTurns(edits: AnyRecord[], idxs: number[]): Array<{ key: string; idxs: number[] }> {
  const byId = new Map<string, number[]>();
  const noId: number[] = [];
  for (const i of idxs) {
    const t = edits[i].turnId;
    if (typeof t === "string" && t) {
      let a = byId.get(t);
      if (!a) { a = []; byId.set(t, a); }
      a.push(i);
    } else {
      noId.push(i);
    }
  }
  const turns: Array<{ key: string; idxs: number[] }> = [];
  for (const [t, a] of byId) turns.push({ key: "id:" + t, idxs: a });
  let cur: number[] | null = null;
  let curTs = 0;
  let curSid = "";
  for (const i of noId) {
    const ts = Number(edits[i].ts);
    const sid = String(edits[i].sessionId ?? "");
    if (!cur || curTs - ts > 180_000 || sid !== curSid) {
      cur = [];
      curTs = ts; curSid = sid;
      turns.push({ key: "", idxs: cur }); // 闭簇后补键
    }
    cur.push(i); curTs = ts;
  }
  for (const t of turns) {
    if (!t.key) {
      const oldest = t.idxs[t.idxs.length - 1];
      t.key = "gap:" + String(edits[oldest].callId ?? edits[oldest].ts) + ":" + String(edits[oldest].sessionId ?? "");
    }
  }
  turns.sort((a, b) => Number(edits[b.idxs[0]].ts) - Number(edits[a.idxs[0]].ts));
  return turns;
}
// 轮次编号：对全会话条目（含被筛掉的）按时间正序编第 N 轮——编号稳定，不随筛选变化
function buildTurnNumbers(edits: AnyRecord[]): Map<string, number> {
  const turns = clusterEditsTurns(edits, edits.map((_, i) => i)).slice().sort((a, b) => Number(edits[a.idxs[0]].ts) - Number(edits[b.idxs[0]].ts));
  const map = new Map<string, number>();
  turns.forEach((t, i) => map.set(t.key, i + 1));
  return map;
}
// 按轮次模式的右栏：选中回合的全部文件合并为一个 paintDetail（多文件自动主从/全文/全文定位全部复用）
function paintEditsTurnRight() {
  if (editsGroupBy !== "turn") return; // 全文 /read 异步回调可能晚于模式切换到达，过期回调不得覆写当前右栏
  const seq = ++editBodySeq;
  detailNav = null;
  const edits = editsEntries ?? [];
  const shown: number[] = [];
  edits.forEach((e, i) => { if (editMatchesFilters(e)) shown.push(i); });
  const turns = buildEditsTurns(edits, shown);
  const nums = buildTurnNumbers(edits);
  const t = turns.find((x) => x.key === turnSelKey);
  if (!t) {
    const { body } = rightPanel(editsRight);
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一个轮次，这里回放该次变更的全部文件与 diff"));
    return;
  }
  const idxs = t.idxs;
  const num = nums.get(t.key) ?? 0;
  const fileCount = new Set(idxs.flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []))).size;
  const kinds = { edit: 0, add: 0, del: 0, other: 0 };
  for (const i of idxs) kinds[editKind(edits[i]) as "edit" | "add" | "del" | "other"] += 1;
  const kindText = [["修改", kinds.edit], ["新增", kinds.add], ["删除", kinds.del], ["其他", kinds.other]].filter((x) => x[1] as number > 0).map((x) => x[0] + " " + x[1]).join(" · ");
  const first = edits[idxs[0]], last = edits[idxs[idxs.length - 1]];
  const titleText = `第 ${num} 轮 · ${idxs.length} 条改动 · ${fileCount} 文件`;
  const whenText = fullTime(Number(first.ts));
  const err = firstBodyError(idxs);
  const need = missingBodyKeys(idxs);
  if (idxs.length > EDIT_TURN_BODY_CAP && (need.length > 0 || err)) {
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    head.appendChild(line1);
    body.appendChild(h("div", { class: "svc-empty" },
      h("div", { class: "svc-empty-box" },
        emptyIcon(),
        h("div", { class: "svc-empty-title" }, `该轮改动过多（共 ${idxs.length} 条）`),
        h("div", { class: "svc-empty-note" }, "单轮条数超过按需展示上限，请切到「按文件」或「按时间」逐条查看。"))));
    return;
  }
  if (err || need.length > 0) {
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    let added = 0, deleted = 0;
    for (const i of idxs) { const s = entryStats(edits[i]); added += s.added; deleted += s.deleted; }
    if (added || deleted) line1.appendChild(statSpan(added, deleted));
    head.appendChild(line1);
    renderBodyPending(body, err, () => { editBodyErrors.clear(); paintEditsTurnRight(); });
    if (!err && need.length > 0) loadEditBodies(need, seq, () => paintEditsTurnRight(), idxs.length + 20);
    return;
  }
  const deletedFiles = Array.from(new Set(idxs.filter((i) => !!edits[i].deleted).flatMap((i) => (Array.isArray(edits[i].files) ? edits[i].files.map(String) : []))));
  const allDeleted = idxs.length > 0 && idxs.every((i) => !!edits[i].deleted);
  // 混合轮次（既有修改/新增又有删除）：按原序穿插 kind:"deleted" 占位条目，让下拉文件数与标题 "N 文件" 严格一致（四审 RISK-1）；
  // 纯删除轮次仍保持 files=[] 走空态全路径清单展示
  const files: File[] = [];
  for (const i of idxs) {
    if (edits[i].deleted) {
      if (!allDeleted && Array.isArray(edits[i].files)) {
        for (const p of edits[i].files) files.push({ path: String(p), kind: "deleted", hunks: [] });
      }
    } else {
      files.push(...filesOfEdit(i));
    }
  }
  const turnEmptyNote = allDeleted
    ? "该轮次为删除操作，文件已被删除，无 diff 可显示。"
    : deletedFiles.length > 0
      ? "该轮次包含文件删除操作，其余记录无结构化 diff 可显示。"
      : "该轮次没有结构化 diff（通常是新建文件或 shell 命令改的）。";
  paintDetail(editsRight, {
    title: titleText,
    when: whenText,
    tip: `${kindText} · ${fullTime(Number(last.ts))} – ${whenText}`,
    files, activeFile: editsActiveFile, split: prefs.split, wrap: prefs.wrap,
    absPathOf: (f) => resolvePath(f.path, dir),
    note: turnEmptyNote,
    emptyFiles: deletedFiles.length ? deletedFiles : undefined,
  }, () => paintEditsTurnRight(), (idx) => { editsActiveFile = idx; fullNav.idx = -1; fullNav.autoJumped = false; paintEditsTurnRight(); });
}

function paintEditsRight() {
  if (editsGroupBy === "file") { paintEditsFileRight(); return; }
  if (editsGroupBy === "turn") { paintEditsTurnRight(); return; }
  const seq = ++editBodySeq;
  if (editsSelected == null || !editsEntries || !editsEntries[editsSelected]) {
    detailNav = null;
    const { body } = rightPanel(editsRight);
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一条改动记录，这里显示它的 diff"));
    return;
  }
  const i = editsSelected;
  const e = editsEntries[i];
  const files0 = Array.isArray(e.files) && e.files.length ? e.files.map(String) : [];
  const isWriteOnly = e.hasDiff !== undefined ? (!e.hasDiff && !!e.hasContent) : (!e.diff && !!e.content);
  const titleText = `${e.tool}${e.deleted ? " · 删除" : isWriteOnly ? " · 新建/整体写入" : ""}${files0.length > 1 ? ` · 共 ${files0.length} 个文件` : ""}`;
  const whenText = fullTime(Number(e.ts));
  const err = firstBodyError([i]);
  const need = missingBodyKeys([i]);
  if (err || need.length > 0) {
    detailNav = null;
    const { head, body } = rightPanel(editsRight);
    body.classList.add("svc-fit");
    const line1 = h("div", { class: "svc-row", style: "min-width:0" });
    line1.appendChild(h("span", { class: "svc-head-path" }, `${titleText} · ${whenText}`));
    const st = entryStats(e);
    if (st.added || st.deleted) line1.appendChild(statSpan(st.added, st.deleted));
    head.appendChild(line1);
    if (files0[0]) head.appendChild(h("div", { class: "svc-head-sub", title: files0[0] }, files0[0]));
    renderBodyPending(body, err, () => { editBodyErrors.clear(); paintEditsRight(); });
    if (!err && need.length > 0) loadEditBodies(need, seq, () => paintEditsRight());
    return;
  }
  const files = filesOfEdit(i);
  paintDetail(editsRight, {
    // 行1 = 操作类型 · 时间（新建/整体写入附注）；行3 路径由 paintDetail 统一渲染当前文件全路径
    title: titleText,
    when: whenText,
    files, activeFile: editsActiveFile, split: prefs.split, wrap: prefs.wrap,
    absPathOf: (f) => resolvePath(f.path, dir),
    note: e.deleted ? "该条为删除操作，文件已被删除，无 diff 可显示。" : "这条改动没有结构化 diff（通常是新建文件或 shell 命令改的），去「工作副本」视图看该文件与 BASE 的差异。",
    emptyFiles: e.deleted && files0.length ? files0 : undefined,
  }, () => paintEditsRight(), (idx) => { editsActiveFile = idx; fullNav.idx = -1; fullNav.autoJumped = false; paintEditsRight(); });
}

// 按文件模式的右栏：选中文件的全部修改轮次逐段回放（最新一轮在最上，轮次序号按时间正序）
// 按文件回放：轮次以选择器挑看（只渲染选中轮次的 diff）——大多时候只看某一轮，
// 全量渲染上百轮不可接受；默认选中最新一轮，选中项按 callId 锚定
let fileRoundsFor: string | null = null;
let fileRoundCallId: string | null = null;
function paintEditsFileRight() {
  detailNav = null;
  if (editsGroupBy !== "file") return; // 过期回调守卫：已切到其他分组时不覆写右栏
  const seq = ++editBodySeq;
  const { head, body } = rightPanel(editsRight);
  body.classList.add("svc-fit"); // 与 paintDetail 一致：body 固定 flex 容器，内层 content.svc-detail 为唯一滚动容器
  if (!fileSelKey) {
    body.appendChild(h("div", { class: "svc-empty" }, (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "在上方" : "在左侧") + "选择一个文件，这里按修改轮次回放它的每次变更"));
    return;
  }
  const edits = editsEntries ?? [];
  const rounds: number[] = [];
  edits.forEach((e, i) => { if (editMatchesFilters(e) && editFileKey(e) === fileSelKey) rounds.push(i); });
  if (rounds.length === 0) {
    body.appendChild(h("div", { class: "svc-empty" }, "没有匹配的修改轮次（当前过滤条件下该文件无记录）"));
    return;
  }
  const sp = splitPath(fileSelKey);
  // 切换文件时重置轮次选择（默认选中最新一轮）；选中轮次按 callId 锚定——
  // 轮询插入新轮次时下标会漂移，用位置下标会让右栏静默跳到别的轮次
  if (fileRoundsFor !== fileSelKey) { fileRoundsFor = fileSelKey; fileRoundCallId = null; }
  let added = 0, deleted = 0;
  const roundStats = rounds.map((i) => {
    const s = entryStats(edits[i], i);
    added += s.added; deleted += s.deleted;
    return s;
  });
  // 头部（与 paintDetail 同构，原型方案 A）：行1 文件名+轮数+累计统计 / 行2 工具栏（轮次选择器+视图控件+跳转+打开）/ 行3 路径
  const line1 = h("div", { class: "svc-row", style: "min-width:0" });
  line1.appendChild(h("span", { class: "svc-head-path", title: fileSelKey }, `${sp.name} · ${rounds.length} 轮 · ${fullTime(Number(edits[rounds[0]].ts))}`));
  if (added || deleted) line1.appendChild(h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + added), h("span", { class: "svc-stat-del" }, "−" + deleted)));
  head.appendChild(line1);
  const total = rounds.length;
  // 轮次选择器：只渲染选中轮次的 diff——大多时候只看某一轮，全量渲染上百轮不可接受
  let selPos = fileRoundCallId ? rounds.findIndex((i) => String(edits[i].callId ?? "") === fileRoundCallId) : 0;
  if (selPos < 0) selPos = 0; // 锚定的轮次已不在清单（轮转/筛选）→ 回到最新一轮
  const curIdx = rounds[selPos];
  const curEntry = edits[curIdx];
  const canFull = !!fileSelKey && !fileSelKey.startsWith("(");
  const inFull = prefs.full && canFull;
  const navKey = `file:${fileSelKey}|${entryKeyOf(curEntry)}|${inFull ? 1 : 0}|${prefs.mdPreview ? 1 : 0}`;
  if (fullNavKey !== navKey) { fullNavKey = navKey; fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1; fullNav.autoJumped = false; }
  const labels = rounds.map((i, p) => {
    const ee = edits[i]; const s2 = roundStats[p];
    return { value: p, label: `第 ${total - p} 轮 · ${ee.tool}${childSuffix(ee)} · ${fullTime(Number(ee.ts))}`, stats: (s2.added || s2.deleted) ? `+${s2.added} −${s2.deleted}` : "" };
  });
  const curLabel = labels[selPos] ?? { value: selPos, label: "", stats: "" };
  const pickRound = (pos: number) => { fileRoundCallId = String(edits[rounds[pos]].callId ?? ""); paintEditsFileRight(); trackViewStateChange(sessionId); };
  const bar = h("div", { class: "svc-toolbar" });
  bar.appendChild(makeSearchSelect({ ...curLabel, title: curLabel.label }, labels, pickRound));
  seg(bar, [
    { label: "并排", on: prefs.split && !inFull, onClick: () => { prefs.split = true; prefs.full = false; paintEditsFileRight(); } },
    { label: "统一", on: !prefs.split && !inFull, onClick: () => { prefs.split = false; prefs.full = false; paintEditsFileRight(); } },
    ...(canFull ? [{ label: "全文", on: prefs.full, onClick: () => { prefs.full = !prefs.full; paintEditsFileRight(); } }] : []),
  ]);
  const isMdFile = /\.(md|markdown)$/i.test(fileSelKey);
  const inMdPreview = prefs.mdPreview && isMdFile;
  bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.wrap && !inMdPreview ? " svc-on" : ""), type: "button", disabled: inMdPreview, title: inMdPreview ? "Markdown 渲染预览下自动换行" : undefined, "aria-pressed": prefs.wrap ? "true" : "false", onClick: () => { const sc = editsRight.querySelector(".svc-detail") as HTMLElement | null; if (sc && sc.scrollTop > 0) pendingRightScroll = sc.scrollTop; prefs.wrap = !prefs.wrap; paintEditsFileRight(); } }, "换行"));
  if (isMdFile) {
    bar.appendChild(h("button", { class: "svc-btn svc-chiptgl" + (prefs.mdPreview ? " svc-on" : ""), type: "button", title: "Markdown 以渲染预览显示（差异态展示变更片段，全文态渲染整篇文档）", "aria-pressed": prefs.mdPreview ? "true" : "false", onClick: () => { prefs.mdPreview = !prefs.mdPreview; paintEditsFileRight(); } }, "预览"));
  }
  const navSlot = h("span", { class: "svc-navslot" });
  bar.appendChild(navSlot);
  if (canFull) for (const b of openButtonsFor(fileSelKey)) bar.appendChild(b);
  head.appendChild(bar);
  head.appendChild(h("div", { class: "svc-head-sub", title: fileSelKey }, fileSelKey));
  // 内容区：唯一滚动容器（不套不可滚的外壳，保证 ".svc-detail" 查找命中的是真正在滚的元素）
  const content = h("div", { class: "svc-detail", style: "flex:1;min-height:0" });
  body.appendChild(content);
  // 键盘 ↑↓ 在轮次间切换（与文件选择器一致，加载中也可连续切换）
  if (total > 1) {
    detailNav = (delta) => { const next = Math.max(0, Math.min(total - 1, selPos + delta)); if (next !== selPos) pickRound(next); };
  }
  // 仅更新内容区（不重建头部与下拉弹层），避免正文或全文 /read 异步到达时把用户打开中的轮次下拉强行关掉（三审 RISK-5）
  const paintRoundBody = () => {
    if (!content.isConnected || editsGroupBy !== "file") return;
    clear(content);
    const curKey = entryKeyOf(curEntry);
    const liveIdx = curKey ? (editsEntries ?? []).findIndex((x) => entryKeyOf(x) === curKey) : curIdx;
    if (liveIdx < 0 || !editsEntries?.[liveIdx]) { content.appendChild(h("div", { class: "svc-file-note" }, "该轮记录已更新，请重新选择。")); return; }
    const err = firstBodyError([liveIdx]);
    const need = missingBodyKeys([liveIdx]);
    if (err || need.length > 0) {
      renderBodyPending(content, err, () => { editBodyErrors.clear(); paintRoundBody(); });
      if (!err && need.length > 0) loadEditBodies(need, seq, paintRoundBody);
      return;
    }
    const f = filesOfEdit(liveIdx)[0];
    if (!f) {
      fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1;
      if (curEntry.deleted) {
        content.appendChild(h("div", { class: "svc-empty" },
          h("div", { class: "svc-empty-box" },
            emptyIcon(),
            h("div", { class: "svc-empty-title" }, "文件已删除"),
            h("div", { class: "svc-empty-note" }, "该轮为删除操作，文件已被删除，无 diff 可显示。"))));
      } else {
        content.appendChild(h("div", { class: "svc-file-note" }, "该轮没有结构化 diff（通常是新建/整体写入以外的 shell 修改）。"));
      }
      mountFullNav(navSlot);
      return;
    }
    let contentReady = true;
    if (inFull) {
      contentReady = renderFullFileInto(content, f, fileSelKey!, { wrap: prefs.wrap, repaint: paintRoundBody, bare: true, split: prefs.split, mdPreview: prefs.mdPreview });
    } else {
      renderFileDiff(content, f, { split: prefs.split, wrap: prefs.wrap, bare: true, mdPreview: prefs.mdPreview });
    }
    if (contentReady && pendingRightScroll != null) {
      const t = pendingRightScroll;
      pendingRightScroll = null;
      fullNav.autoJumped = true;
      requestAnimationFrame(() => { content.scrollTop = t; });
    }
    mountFullNav(navSlot);
  };
  paintRoundBody();
}

// ---------- wc view ----------
function resetWcData() { wcState = "idle"; wcEntries = null; wcError = null; wcSelected = null; wcDiffPending = null; wcScanSeq++; wcDiffSeq++; wcParsed.clear(); wcErrors.clear(); wcDiffLoading = false; }

// 会话改动模式：只扫描本会话（含子代理）改过且位于工程内的文件——
// 目标清单来自 journal，svn status --targets 定点查询，免全树扫描。
// wc 清单内文件的全文缓存失效：工作副本页签的全文模式走 /read 缓存（fileContentCache），
// 外部/AI 编辑文件后若不清，刷新只会更新 svn diff 而全文仍是旧文本（2026-12-15 实测踩中）
function invalidateWcFullFileCaches() {
  for (const en of wcEntries ?? []) {
    const abs = resolvePath(en.path, wcDir);
    if (!abs) continue;
    fileContentCache.delete(abs);
    fullFileErrors.delete(abs);
  }
}

async function scanWcSession() {
  if (!wcDir || wcState === "loading") return;
  dbg("wc-scan-session", { dir: wcDir });
  const seq = ++wcScanSeq; // 扫描与单文件 diff 各用独立序号（共用会让 diff 请求把扫描判过期，左栏卡在"扫描中…"）
  wcState = "loading";
  const want = wcSelected; // 会话恢复的选中文件；扫描开始即挂起（保留在快照里，扫描完成后重新拉取）
  // 注意：这里不能把 wcSelected 清成 null——扫描期间任何一次快照追踪（切走/滚动）都会把 null 写进
  // 会话视图状态并持久化，覆盖掉恢复值，导致"列表恢复了但选中的 diff 没了"（2026-12-15 实测复发）。
  // 扫描期间右栏由 wcDiffPending 驱动显示"扫描后选择"占位，不依赖 wcSelected===null。
  wcDiffPending = want;
  paintWcLeft(); paintWcRight();
  const edits = await fetchEdits();
  if (seq !== wcScanSeq) return;
  const base = dir ? dir.replace(/[\\/]+$/, "").toLowerCase() + "\\" : "";
  const targets: string[] = [];
  const seenT = new Set<string>();
  for (const e of edits) {
    const files = Array.isArray(e.files) ? e.files : [];
    for (const f of files) {
      const abs = resolvePath(String(f), dir);
      if (!abs) continue;
      const norm = abs.replace(/\//g, "\\");
      if (base && !norm.toLowerCase().startsWith(base)) continue;
      const k = norm.toLowerCase();
      if (seenT.has(k)) continue;
      seenT.add(k);
      targets.push(norm);
    }
  }
  if (targets.length === 0) {
    wcState = "ready"; wcError = null; wcEntries = []; wcTruncated = false; wcDiffPending = null;
    // 清空选中与相关缓存：本会话已无任何改动，右栏不得残留上一个选中文件的错误/详情卡片
    wcSelected = null; wcActiveFile = 0; wcParsed.clear(); wcErrors.clear(); wcDiffPending = null;
    paintWcLeft(); paintWcRight();
    return;
  }
  void svc<{ entries?: Array<{ path: string; item: string }>; truncated?: boolean; error?: string }>("/svn-status", { directory: wcDir, targets }).then((r) => {
    if (seq !== wcScanSeq) return;
    wcState = "ready";
    wcDiffPending = null; // 扫描结束，挂起选中清掉（后续由 wcSelected / reopen 链路接管）
    if (r.error) { wcError = r.error; dbg("wc-scan-error", { error: r.error }); wcEntries = null; paintWcLeft(); }
    else {
      wcError = null; wcEntries = r.entries ?? []; wcTruncated = !!r.truncated;
      invalidateWcFullFileCaches(); // 扫描即失效清单内文件的全文缓存：外部/AI 编辑后全文模式不读旧文本
      // 选中调和：最新扫描清单里已不存在（被还原/删除/接管状态消失）的选中文件立即让出，
      // 右栏回到空态——否则残留上一轮的错误/详情卡片，而本会话实际已无改动（2026-12-15 实测）
      if (wcSelected && !wcEntries.some((en) => en.path === wcSelected)) {
        wcParsed.delete(wcSelected); wcErrors.delete(wcSelected);
        wcSelected = null; wcActiveFile = 0;
        paintWcRight(); // 扫描开始时右栏已按当时的 wcSelected 画过一帧，清完必须补绘空态
      }
      paintWcLeft();
      // 恢复会话或动作入口在扫描期间选中的文件：扫描拿到真实 svn 状态后补拉 diff（支持 unversioned 直出）。
      // 文件若已被用户/恢复链路选中则跳过；恢复的选中仍在 wcSelected 里（扫描期间不再清空，见上方注释）
      const reopen = wcSelected;
      if (reopen && !wcParsed.has(reopen)) openWcFileDiff(reopen);
    }
  }, (e) => {
    if (seq !== wcScanSeq) return;
    wcState = "ready"; wcError = String((e as Error)?.message ?? e); wcDiffPending = null; dbg("wc-scan-error", { error: wcError });
    paintWcLeft();
  });
}

const WC_KIND_LABEL: Record<string, string> = { modified: "修改", added: "新增", deleted: "删除", replaced: "替换", conflicted: "冲突", unversioned: "未受控" };
// unversioned（? 未接管）单独定性：A 在 SVN 语义里是"已调度纳管"，与 ? 混用会误导提交决策（2026-12-15 定案）；
// 定性为独立的 "unversioned" 视图类型，徽标走 statusBadge 的 ?（Q 灰色），筛选 chip 在存在时动态补齐
function normWcKind(item: string): "modified" | "added" | "deleted" | "replaced" | "conflicted" | "unversioned" {
  if (item === "unversioned") return "unversioned";
  if (item === "missing") return "deleted";
  if (item === "modified" || item === "added" || item === "deleted" || item === "replaced" || item === "conflicted") return item;
  return "modified";
}
function wcFilteredEntries(): Array<{ path: string; item: string }> {
  const all = wcEntries ?? [];
  const q = wcFilter.trim().replace(/\\/g, "/").toLowerCase();
  return all.filter((en) => {
    if (wcTypeFilter !== "all" && normWcKind(en.item) !== wcTypeFilter) return false;
    if (q) {
      const rel = relTo(en.path, wcDir).replace(/\\/g, "/").toLowerCase();
      const full = en.path.replace(/\\/g, "/").toLowerCase();
      if (!rel.includes(q) && !full.includes(q)) return false;
    }
    return true;
  });
}

function paintWcLeft() {
  const { head, body } = leftPanel(wcLeft);
  if (wcState === "loading") {
    head.appendChild(h("span", { class: "svc-pos" }, "扫描中…"));
    body.appendChild(h("div", { class: "svc-empty" }, "svn status（仅本会话改动的工程内文件）…"));
    return;
  }
  if (wcError) { body.appendChild(h("div", { class: "svc-error", style: "margin:6px" }, "svn status 失败：" + wcError)); return; }
  if (wcState !== "ready" || !wcEntries) {
    body.appendChild(h("div", { class: "svc-empty" }, h("div", null, h("div", { style: "font-weight:600;margin-bottom:6px" }, wcDir ? "正在准备会话改动扫描…" : "没有可用的工作副本目录"), wcDir ? "进入此页签会自动扫描本会话 AI 改过且位于工作区内的文件。" : "请从项目会话打开此面板。")));
    return;
  }
  head.appendChild(searchBox(wcFilter, "搜索文件…", (v) => { wcFilter = v; paintWcBody(); }));
  head.appendChild(h("span", { class: "svc-pos", title: "改动数", "data-wc-count": "1" }, String(wcEntries.length)));
  // 一键复制当前筛选清单的相对路径（每行一条，方便贴进 svn targets 或任务单）
  const copyBtn = h("button", { class: "svc-btn svc-openbtn svc-actbtn", type: "button", "data-wc-copy": "1", title: "复制当前列表的相对路径清单", onClick: () => {
    const list = wcFilteredEntries();
    if (list.length === 0) return;
    const text = list.map((en) => relTo(en.path, wcDir).replace(/\\/g, "/")).join("\n");
    void copyTextToClipboard(text).then((ok) => {
      if (ok) {
        copyBtn.textContent = "✓";
        setTimeout(() => { clear(copyBtn); copyBtn.appendChild(copyIcon()); }, 1200);
        void host.toast({ kind: "success", message: `已复制 ${list.length} 条文件路径` });
      } else {
        void host.toast({ kind: "error", message: "复制失败（剪贴板不可用）" });
      }
    });
  } }, copyIcon());
  head.appendChild(copyBtn);
  // 分组维度（按类型 / 按目录 / 目录树）+ 状态筛选 chip
  const bar = h("div", { style: "flex:1 1 100%;display:flex;gap:4px;flex-wrap:wrap;align-items:center;min-width:0" });
  const refilter = (apply: () => void) => { apply(); paintWcLeft(); trackViewStateChange(sessionId, true); };
  seg(bar, [
    { label: "按类型", on: wcGroupBy === "type", onClick: () => refilter(() => { wcGroupBy = "type"; }) },
    { label: "按目录", on: wcGroupBy === "dir", onClick: () => refilter(() => { wcGroupBy = "dir"; }) },
    { label: "目录树", on: wcGroupBy === "tree", onClick: () => refilter(() => { wcGroupBy = "tree"; }) },
  ]);
  // 目录树专用：折叠/展开全部一键切换（两态；单目录手动折叠仍各自记忆）。
  // 搜索态不隐藏只禁用——搜索框回调只重绘列表主体，若按搜索条件增删按钮会残留旧状态
  // （点击后 paintWcLeft 按新条件重绘，按钮“直接消失”，2026-12-18 实测）；禁用态由 paintWcBody 按 forceExpand 同步
  if (wcGroupBy === "tree") {
    const allCollapsed = wcTreeDirKeys.length > 0 && wcTreeDirKeys.every((k) => wcTreeCollapsed.get(k) === true);
    bar.appendChild(h("button", { class: "svc-btn svc-chiptgl", type: "button", "data-tree-toggle": "1", disabled: !!wcFilter.trim(), title: wcFilter.trim() ? "搜索态下目录树强制展开，清空搜索后可折叠" : (allCollapsed ? "展开全部目录" : "折叠全部目录"), onClick: () => {
      if (allCollapsed) wcTreeCollapsed.clear(); // 展开全部 = 清空折叠记忆（默认即全展开）
      else for (const k of wcTreeDirKeys) wcTreeCollapsed.set(k, true);
      paintWcLeft();
    } }, allCollapsed ? "展开全部" : "折叠全部"));
  }
  const presentKinds = new Set(wcEntries.map((en) => normWcKind(en.item)));
  const filterItems: Array<{ label: string; on: boolean; onClick: () => void }> = [
    { label: "全部", on: wcTypeFilter === "all", onClick: () => refilter(() => { wcTypeFilter = "all"; }) },
    { label: "修改", on: wcTypeFilter === "modified", onClick: () => refilter(() => { wcTypeFilter = "modified"; }) },
    { label: "新增", on: wcTypeFilter === "added", onClick: () => refilter(() => { wcTypeFilter = "added"; }) },
    { label: "删除", on: wcTypeFilter === "deleted", onClick: () => refilter(() => { wcTypeFilter = "deleted"; }) },
  ];
  if (presentKinds.has("unversioned") || wcTypeFilter === "unversioned") {
    filterItems.push({ label: "未受控", on: wcTypeFilter === "unversioned", onClick: () => refilter(() => { wcTypeFilter = "unversioned"; }) });
  }
  if (presentKinds.has("replaced") || wcTypeFilter === "replaced") {
    filterItems.push({ label: "替换", on: wcTypeFilter === "replaced", onClick: () => refilter(() => { wcTypeFilter = "replaced"; }) });
  }
  if (presentKinds.has("conflicted") || wcTypeFilter === "conflicted") {
    filterItems.push({ label: "冲突", on: wcTypeFilter === "conflicted", onClick: () => refilter(() => { wcTypeFilter = "conflicted"; }) });
  }
  seg(bar, filterItems);
  head.appendChild(bar);
  paintWcBody();
}

type WcTreeNode = {
  name: string;
  fullPath: string;
  dirs: Map<string, WcTreeNode>;
  files: Array<{ en: { path: string; item: string }; name: string; kind: string }>;
  count: number;
};

// 构造紧凑目录树：单链空目录自动压缩为一行（如 src/main/java），贴合 IDEA / TortoiseSVN 变更树习惯
// 目录键全量收集：由**未筛选**的 wcEntries 建树（与折叠状态无关）——折叠全部/展开全部/按钮标签都以全树为准；
// 顺带清理筛选或单链合并后已不存在的死键（筛选树只是全树子集，不能拿它当“全量”清理，七审 BUG-1）
// 建树与 renderWcTree 同口径（含单链压缩：仅当目录下无文件且只有一个子目录时并入子目录）
function refreshWcTreeDirKeys() {
  wcTreeDirKeys = [];
  if (!wcEntries || !wcDir) return;
  const rootNode: WcTreeNode = { name: "", fullPath: "", dirs: new Map(), files: [], count: 0 };
  for (const en of wcEntries) {
    const rel = relTo(en.path, wcDir).replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = rel.split("/").filter(Boolean);
    const fileName = parts.pop() || rel;
    let cur = rootNode;
    let acc = "";
    for (const segName of parts) {
      acc = acc ? `${acc}/${segName}` : segName;
      let next = cur.dirs.get(segName);
      if (!next) { next = { name: segName, fullPath: acc, dirs: new Map(), files: [], count: 0 }; cur.dirs.set(segName, next); }
      cur = next;
    }
    cur.files.push({ en, name: fileName, kind: normWcKind(en.item) }); // 占位：压缩条件依赖“有无文件”
  }
  const compact = (node: WcTreeNode, isRoot: boolean) => {
    if (!isRoot) {
      while (node.files.length === 0 && node.dirs.size === 1) {
        const only = node.dirs.values().next().value as WcTreeNode;
        node.name = `${node.name}/${only.name}`;
        node.fullPath = only.fullPath;
        node.dirs = only.dirs;
        node.files = only.files;
      }
    }
    for (const child of node.dirs.values()) compact(child, false);
  };
  compact(rootNode, true);
  const collect = (node: WcTreeNode, isRoot: boolean) => {
    if (!isRoot) wcTreeDirKeys.push(node.fullPath);
    for (const child of node.dirs.values()) collect(child, false);
  };
  collect(rootNode, true);
  const live = new Set(wcTreeDirKeys);
  for (const k of Array.from(wcTreeCollapsed.keys())) {
    if (!live.has(k)) wcTreeCollapsed.delete(k);
  }
}

function renderWcTree(body: HTMLElement, shown: Array<{ path: string; item: string }>, forceExpand: boolean) {
  const rootNode: WcTreeNode = { name: "", fullPath: "", dirs: new Map(), files: [], count: 0 };
  for (const en of shown) {
    const rel = relTo(en.path, wcDir).replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = rel.split("/").filter(Boolean);
    const fileName = parts.pop() || rel;
    let cur = rootNode;
    let acc = "";
    for (const segName of parts) {
      acc = acc ? `${acc}/${segName}` : segName;
      let next = cur.dirs.get(segName);
      if (!next) { next = { name: segName, fullPath: acc, dirs: new Map(), files: [], count: 0 }; cur.dirs.set(segName, next); }
      cur = next;
    }
    cur.files.push({ en, name: fileName, kind: normWcKind(en.item) });
  }
  // 单链空目录压缩 + 递归统计各节点文件总数
  const compactAndCount = (node: WcTreeNode, isRoot: boolean): number => {
    if (!isRoot) {
      while (node.files.length === 0 && node.dirs.size === 1) {
        const only = node.dirs.values().next().value as WcTreeNode;
        node.name = `${node.name}/${only.name}`;
        node.fullPath = only.fullPath;
        node.dirs = only.dirs;
        node.files = only.files;
      }
    }
    let total = node.files.length;
    for (const child of node.dirs.values()) total += compactAndCount(child, false);
    node.count = total;
    return total;
  };
  compactAndCount(rootNode, true);
  // 注：目录键收集已移至 refreshWcTreeDirKeys（由未筛选的 wcEntries 全量建树，供折叠/展开全部与按钮标签使用）

  const renderFileRow = (item: { en: { path: string; item: string }; name: string; kind: string }, depth: number) => {
    const b = statusBadge(item.kind);
    const k = wcEntries!.indexOf(item.en);
    const pad = 9 + depth * 14;
    const label = WC_KIND_LABEL[item.kind] ?? item.kind;
    const tip = item.en.item === "unversioned" ? `${item.en.path} · 未受控新增` : `${item.en.path} · ${label}`;
    body.appendChild(h("button", { class: "svc-card" + (wcSelected === item.en.path ? " svc-on" : ""), type: "button", style: `padding-left:${pad}px`, "data-k": String(k), title: tip, onClick: () => openWcFileDiff(item.en.path) },
      h("div", { class: "svc-card-meta" },
        h("span", { class: "svc-act svc-act-" + b.cls }, b.letter),
        h("span", { class: "svc-card-path" }, item.name))));
  };

  const walk = (node: WcTreeNode, depth: number) => {
    const sortedDirs = Array.from(node.dirs.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const d of sortedDirs) {
      // 默认全部展开（2026-12-15 用户定案）；手动折叠记忆优先，搜索态强制全展
      const collapsed = forceExpand ? false : (wcTreeCollapsed.get(d.fullPath) ?? false);
      const pad = 6 + depth * 14;
      body.appendChild(h("button", { class: "svc-tree-dir", type: "button", style: `padding-left:${pad}px`, title: `${d.fullPath}（${d.count} 个文件）`, onClick: () => { if (forceExpand) return; wcTreeCollapsed.set(d.fullPath, !collapsed); paintWcBody(); } },
        h("span", { class: "svc-chev" + (collapsed ? " svc-chev-off" : "") }, "▾"),
        folderIcon(),
        h("span", { class: "svc-tree-name" }, d.name),
        h("span", { class: "svc-dayhead-cnt" }, String(d.count))));
      if (!collapsed) walk(d, depth + 1);
    }
    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    for (const f of sortedFiles) renderFileRow(f, depth);
  };
  walk(rootNode, 0);
}

// 搜索输入时只重绘列表主体：搜索框留在头部不重建，避免每次按键丢失输入焦点。
function paintWcBody() {
  const body = wcLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  if (!body) { paintWcLeft(); return; }
  const keep = takeBodyKeep(body);
  clear(body);
  // 与 BASE 对比的状态呈现：不在 BASE 里=新增（unversioned 归并），BASE 有但本地没有=删除（missing 归并）
  const all = wcEntries!;
  const shown = wcFilteredEntries();
  const filtered = !!wcFilter.trim() || wcTypeFilter !== "all";
  const cnt = wcLeft.querySelector("[data-wc-count]") as HTMLElement | null;
  if (cnt) cnt.textContent = filtered ? `${shown.length}/${all.length}` : String(all.length);
  const copyBtn = wcLeft.querySelector("[data-wc-copy]") as HTMLButtonElement | null;
  if (copyBtn) copyBtn.disabled = shown.length === 0;
  if (shown.length === 0) { body.appendChild(h("div", { class: "svc-empty" }, all.length === 0 ? "本会话没有待关注的改动（文件与 BASE 一致）" : "没有匹配的文件")); return; }
  if (wcTruncated) body.appendChild(h("div", { class: "svc-note" }, "改动过多，仅显示前 500 条。"));
  const forceExpand = !!wcFilter.trim();
  const defaultExpandAll = shown.length <= 30;
  if (wcGroupBy === "tree") {
    refreshWcTreeDirKeys();
    renderWcTree(body, shown, forceExpand);
    // 同步折叠/展开全部按钮的禁用态与标签（搜索框回调只重绘 body，按钮状态在此跟随）
    const tgl = wcLeft.querySelector("[data-tree-toggle]") as HTMLButtonElement | null;
    if (tgl) {
      const allCollapsed = wcTreeDirKeys.length > 0 && wcTreeDirKeys.every((k) => wcTreeCollapsed.get(k) === true);
      tgl.disabled = forceExpand;
      tgl.textContent = allCollapsed ? "展开全部" : "折叠全部";
      tgl.title = forceExpand ? "搜索态下目录树强制展开，清空搜索后可折叠" : (allCollapsed ? "展开全部目录" : "折叠全部目录");
    }
  } else if (wcGroupBy === "dir") {
    const byDir = new Map<string, Array<{ path: string; item: string }>>();
    for (const en of shown) {
      const rel = relTo(en.path, wcDir).replace(/\\/g, "/");
      const slash = rel.lastIndexOf("/");
      const dk = slash >= 0 ? rel.slice(0, slash) : "(根目录)";
      let arr = byDir.get(dk);
      if (!arr) { arr = []; byDir.set(dk, arr); }
      arr.push(en);
    }
    const dirKeys = Array.from(byDir.keys()).sort((a, b) => (a === "(根目录)" ? -1 : b === "(根目录)" ? 1 : a.localeCompare(b, undefined, { sensitivity: "base" })));
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const dk of dirKeys) {
      const list = byDir.get(dk)!.slice().sort((a, b) => splitPath(a.path).name.localeCompare(splitPath(b.path).name, undefined, { sensitivity: "base" }));
      const cards = list.map((en) => {
        const kind = normWcKind(en.item);
        const b = statusBadge(kind);
        const sp = splitPath(relTo(en.path, wcDir));
        const k = wcEntries!.indexOf(en);
        const tip = en.item === "unversioned" ? `${en.path} · 未受控新增` : `${en.path} · ${WC_KIND_LABEL[kind] ?? kind}`;
        return h("button", { class: "svc-card" + (wcSelected === en.path ? " svc-on" : ""), type: "button", "data-k": String(k), title: tip, onClick: () => openWcFileDiff(en.path) },
          h("div", { class: "svc-card-meta" }, h("span", { class: "svc-act svc-act-" + b.cls }, b.letter), h("span", { class: "svc-card-path" }, sp.name)));
      });
      groups.push({ key: dk, title: dk, cards });
    }
    groupedCards(body, "wc-dir", groups, paintWcBody, forceExpand, defaultExpandAll);
  } else {
    const order = ["modified", "added", "unversioned", "deleted", "replaced", "conflicted"];
    const groups: Array<{ key: string; title: string; cards: HTMLElement[] }> = [];
    for (const item of order) {
      const cards: HTMLElement[] = [];
      for (const en of shown) {
        const kind = normWcKind(en.item);
        if (kind !== item) continue;
        const b = statusBadge(kind);
        const sp = splitPath(relTo(en.path, wcDir));
        const k = wcEntries!.indexOf(en);
        const tip = en.item === "unversioned" ? `${en.path} · 未受控新增` : `${en.path} · ${WC_KIND_LABEL[item] ?? kind}`;
        cards.push(h("button", { class: "svc-card" + (wcSelected === en.path ? " svc-on" : ""), type: "button", "data-k": String(k), title: tip, onClick: () => openWcFileDiff(en.path) },
          h("div", { class: "svc-card-meta" }, h("span", { class: "svc-act svc-act-" + b.cls }, b.letter), h("span", { class: "svc-card-path" }, sp.name), h("span", { class: "svc-dir", title: sp.parent }, sp.parent))));
      }
      if (cards.length) groups.push({ key: item, title: WC_KIND_LABEL[item], cards });
    }
    groupedCards(body, "wc", groups, paintWcBody, forceExpand, defaultExpandAll);
  }
  if (pendingWcLeftScroll != null) {
    const t = pendingWcLeftScroll;
    pendingWcLeftScroll = null;
    requestAnimationFrame(() => { body.scrollTop = t; });
  } else {
    requestAnimationFrame(() => { body.scrollTop = keep; });
  }
}

// 用磁盘文件原文拼成全新增 diff（供 unversioned 未受控新增文件或空 diff 新增文件展示）
function loadWcAddedAsDiff(path: string, seq: number, label: string) {
  const abs = resolvePath(path, wcDir);
  if (!abs) {
    wcDiffLoading = false;
    wcErrors.delete(path);
    wcParsed.set(path, [{ path, kind: "raw", hunks: [], raw: ["（无法解析该新增文件的本地路径）"] }]);
    paintWcRight();
    return;
  }
  void svc<{ text?: string; binary?: boolean; truncated?: boolean; error?: string }>("/read", { path: abs }).then((r) => {
    if (seq !== wcDiffSeq || wcSelected !== path) return;
    wcDiffLoading = false;
    if (r.error) { wcParsed.delete(path); wcErrors.set(path, String(r.error)); }
    else if (r.binary) { wcErrors.delete(path); wcParsed.set(path, [{ path, kind: "binary", hunks: [] }]); }
    else {
      wcErrors.delete(path);
      const text = r.text ?? "";
      const allLines = text.replace(/\r\n/g, "\n").split("\n");
      // 与 parseUnifiedDiff 保持同等的 3000 行上限，防大文件逐行高亮阻塞界面
      const LINE_CAP = 3000;
      const lines = allLines.length > LINE_CAP ? allLines.slice(0, LINE_CAP) : allLines;
      const clipped = r.truncated || allLines.length > LINE_CAP;
      const suffix = clipped ? `${label}，仅展示前 ${lines.length} 行` : label;
      wcParsed.set(path, [{
        path, kind: "text",
        hunks: [{ header: `@@ -0,0 +1,${lines.length} @@ (${suffix})`, oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines: lines.map((s) => ({ t: "+", s })) }],
      }]);
    }
    paintWcRight();
  }, (e) => {
    if (seq !== wcDiffSeq || wcSelected !== path) return;
    wcDiffLoading = false; wcParsed.delete(path); wcErrors.set(path, String((e as Error)?.message ?? e));
    paintWcRight();
  });
}

function openWcFileDiff(path: string) {
  if (!wcDir) return;
  selectWc(path);
  // 先递增序号并复位 loading：防未缓存文件 A 请求在途时切到已缓存文件 B，导致 wcDiffLoading 永久卡 true（五审 BUG-1）
  const seq = ++wcDiffSeq;
  const cached = wcParsed.get(path);
  if (cached) { wcDiffLoading = false; paintWcRight(); return; }
  wcDiffLoading = true;
  paintWcRight();
  const entry = wcEntries?.find((en) => en.path === path);
  // 未受控新增（unversioned）文件 svn diff 恒为空，直接走 /read 按全新增 diff 展示
  if (entry?.item === "unversioned") {
    loadWcAddedAsDiff(path, seq, "未受控新增文件");
    return;
  }
  void svc<{ diff?: string; truncated?: boolean; error?: string }>("/svn-diff", { directory: wcDir, path }).then((r) => {
    if (seq !== wcDiffSeq || wcSelected !== path) return;
    if (r.error) {
      wcDiffLoading = false; wcParsed.delete(path);
      // 文件节点已不存在（被删除/还原）时翻译成人话，不裸抛 svn 错误码
      const raw = String(r.error);
      wcErrors.set(path, /E155010|E720002|was not found|找不到指定的/i.test(raw) ? "文件已不存在（可能已被删除或 svn revert 还原）" : raw);
      paintWcRight(); return;
    }
    wcErrors.delete(path);
    const text = (r.diff ?? "").length ? (r.diff as string) : "";
    const files = text ? parseUnifiedDiff(text) : [];
    if (files.length === 0 && entry?.item === "added") {
      loadWcAddedAsDiff(path, seq, "新增文件");
      return;
    }
    wcDiffLoading = false;
    // 动作入口在 wcEntries 尚未就绪前触发的空 diff 不写入永久缓存，待扫描完成按真实状态自动补拉（五审 RISK-1）
    if (files.length === 0 && !entry && wcState !== "ready") {
      paintWcRight();
      return;
    }
    if (files.length === 0) files.push({ path, kind: "raw", hunks: [], raw: ["（该文件相对 BASE 无文本差异——可能只改了属性或尚未保存）"] });
    wcParsed.set(path, files);
    paintWcRight();
  }, (e) => {
    if (seq !== wcDiffSeq || wcSelected !== path) return;
    wcDiffLoading = false; wcParsed.delete(path); wcErrors.set(path, String((e as Error)?.message ?? e));
    paintWcRight();
  });
}

function paintWcRight() {
  if ((!wcSelected && !wcDiffPending) || wcDiffLoading) {
    detailNav = null;
    const { body } = rightPanel(wcRight);
    body.appendChild(h("div", { class: "svc-empty" }, (wcSelected || wcDiffPending) ? "svn diff…" : (editsLayout === "bottom" || document.body.classList.contains("svc-narrow") ? "扫描后在上方选择一个文件，这里显示它工作副本 vs BASE 的 diff" : "扫描后在左侧选择一个文件，这里显示它工作副本 vs BASE 的 diff")));
    return;
  }
  const files = wcParsed.get(wcSelected) ?? [];
  const err = wcErrors.get(wcSelected);
  // paintDetail 内部消费 pendingRightScroll：临时换成 wc 自己的恢复值，避免误用 edits 的偏移（六审 R6）
  const swap = pendingRightScroll;
  pendingRightScroll = pendingWcRightScroll;
  pendingWcRightScroll = null;
  paintDetail(wcRight, {
    title: `${relTo(wcSelected, wcDir)} · 工作副本 vs BASE`, files, activeFile: wcActiveFile,
    split: prefs.split, wrap: prefs.wrap,
    absPathOf: (f) => resolvePath(f.path, wcDir),
    note: err ? ("读取差异失败：" + err) : "该文件没有可显示的文本差异。",
  }, () => paintWcRight(), (idx) => { wcActiveFile = idx; fullNav.idx = -1; fullNav.autoJumped = false; paintWcRight(); });
  pendingWcRightScroll = pendingRightScroll; // paintDetail 未消费的剩余值放回 wc 自己的槽位
  pendingRightScroll = swap;
}

// ---------- layout & lifecycle ----------
// ---------- layout & lifecycle ----------
const SCOPE_TEXT = "「AI 每次改动」仅显示当前会话（含其子代理）的记录，与其他会话完全隔离；「工作副本」是整个项目的 svn 视角，天然包含所有会话与人工改动，需手动触发。";
let headerDirEl: HTMLElement | null = null;
function syncHeaderDir() {
  if (!headerDirEl) return;
  const val = headerDirEl.querySelector(".svc-header-dir-val") as HTMLElement | null;
  if (val) val.textContent = dir ?? "（无工程目录）";
  headerDirEl.title = dir ?? "";
}
// 设置图标（sliders）
function gearIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor"); svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  for (const d of [["4", "21", "4", "14"], ["4", "10", "4", "3"], ["12", "21", "12", "12"], ["12", "8", "12", "3"], ["20", "21", "20", "16"], ["20", "12", "20", "3"], ["1", "14", "7", "14"], ["9", "8", "15", "8"], ["17", "16", "23", "16"]]) {
    const l = document.createElementNS(ns, "line");
    l.setAttribute("x1", d[0]); l.setAttribute("y1", d[1]); l.setAttribute("x2", d[2]); l.setAttribute("y2", d[3]);
    svg.appendChild(l);
  }
  return svg;
}
function toggleSettings() {
  if (activeView === "settings") showView(preSettingsView || "edits");
  else {
    if (activeView !== "settings") preSettingsView = activeView as "edits" | "wc" | "file";
    showView("settings");
  }
}
// —— 设置页（字体/缩放/默认偏好；全部 /pref 持久化，改动即时生效） ——
function saveSettingsPref(key: string, value: unknown) { void svc("/pref", { key, value }).catch(() => {}); }
// 字体安装检测：量宽法（未安装族名会回退到后续字体，宽度必然一致）
function fontInstallHint(stack: string): string {
  const first = stack.split(",")[0]?.trim().replace(/^["']|["']$/g, "") ?? "";
  if (!first) return "";
  try {
    const probe = (ff: string) => {
      const el = h("span", { style: "position:absolute;visibility:hidden;white-space:pre;font-size:32px;font-family:" + ff }, "MmWw漢字ii");
      document.body.appendChild(el);
      const w = el.getBoundingClientRect().width;
      el.remove();
      return w;
    };
    const base = probe("monospace");
    const test = probe("'" + first.replace(/'/g, "") + "', monospace");
    return Math.abs(base - test) > 0.5 ? "✓ 已安装「" + first + "」" : "⚠ 未安装「" + first + "」——显示将回退到后续字体（检查拼写，如 Maple 不是 Mapple）";
  } catch { return ""; }
}
function buildSettingsInto(host: HTMLElement) {
  clear(host);
  const wrap = h("div", { style: "max-width:760px" });
  host.appendChild(wrap);
  wrap.appendChild(h("div", { class: "svc-set-title" }, "设置"));
  const inputStyle = "flex:1;min-width:0;box-sizing:border-box;border:1px solid var(--svc-line);background:transparent;color:inherit;border-radius:7px;padding:6px 9px;font:inherit;font-size:12px;font-family:var(--svc-mono)";
  const block = (label: string) => {
    const b = h("div", { class: "svc-set-block" });
    b.appendChild(h("div", { class: "svc-set-label" }, label));
    wrap.appendChild(b);
    return b;
  };
  const segRow = (b: HTMLElement, items: Array<{ label: string; on: boolean; onClick: () => void }>) => {
    const row = h("div", { class: "svc-set-row" });
    seg(row, items);
    b.appendChild(row);
    return row;
  };
  const rebuild = () => buildSettingsInto(host);
  // 手输/点选字体后同步上方"跟随 Chamber / 自定义"高亮（不 rebuild 以免丢输入焦点）
  const syncFontSeg = (row: HTMLElement, isCustom: boolean) => {
    const segEl = row.querySelector(".svc-seg");
    if (!segEl) return;
    const btns = Array.from(segEl.children) as HTMLElement[];
    btns.forEach((b, i) => { const on = (i === 1) === isCustom; b.classList.toggle("svc-on", on); b.setAttribute("aria-pressed", on ? "true" : "false"); });
  };

  // —— 界面字体 ——
  const uiBlock = block("界面字体");
  segRow(uiBlock, [
    { label: "跟随 Chamber", on: uiFontOverride === "", onClick: () => { uiFontOverride = ""; saveSettingsPref("uiFontOverride", ""); applyFonts(); rebuild(); } },
    { label: "自定义", on: uiFontOverride !== "", onClick: () => { if (uiFontOverride === "") uiFontOverride = "Segoe UI"; saveSettingsPref("uiFontOverride", uiFontOverride); applyFonts(); rebuild(); } },
  ]);
  const uiRow = h("div", { class: "svc-set-row" });
  const uiInput = h("input", { style: inputStyle, maxLength: 100, placeholder: "输入字体名可搜索本机字体（如：YaHei），或直接输入字体栈", value: uiFontOverride, onInput: (e: Event) => { uiFontOverride = (e.target as HTMLInputElement).value; saveSettingsPref("uiFontOverride", uiFontOverride); applyFonts(); uiHintEl.textContent = fontInstallHint(uiFontOverride); syncFontSeg(uiRow, uiFontOverride !== ""); } });
  attachFontDatalist(uiInput, "svc-fonts-ui");
  const uiHintEl = h("div", { class: "svc-set-hint" }, fontInstallHint(uiFontOverride));
  uiRow.appendChild(uiInput);
  uiBlock.appendChild(uiRow);
  uiBlock.appendChild(uiHintEl);
  uiBlock.appendChild(h("div", { class: "svc-set-hint" }, "输入即过滤本机已安装字体（点选填入）；也可手输逗号分隔的备用字体栈（整体最多 100 字符）。中文字体会自动补入回退链，无需手写。"));

  // —— 代码字体 ——
  const codeBlock = block("代码字体");
  segRow(codeBlock, [
    { label: "跟随 Chamber", on: codeFontOverride === "", onClick: () => { codeFontOverride = ""; saveSettingsPref("codeFontOverride", ""); applyFonts(); rebuild(); } },
    { label: "自定义", on: codeFontOverride !== "", onClick: () => { if (codeFontOverride === "") codeFontOverride = "Consolas"; saveSettingsPref("codeFontOverride", codeFontOverride); applyFonts(); rebuild(); } },
  ]);
  const codeRow = h("div", { class: "svc-set-row" });
  const codeInput = h("input", { style: inputStyle, maxLength: 100, placeholder: "输入字体名可搜索本机字体（如：Maple），或直接输入字体栈", value: codeFontOverride, onInput: (e: Event) => { codeFontOverride = (e.target as HTMLInputElement).value; saveSettingsPref("codeFontOverride", codeFontOverride); applyFonts(); codeHintEl.textContent = fontInstallHint(codeFontOverride); syncFontSeg(codeRow, codeFontOverride !== ""); } });
  attachFontDatalist(codeInput, "svc-fonts-code");
  const codeHintEl = h("div", { class: "svc-set-hint" }, fontInstallHint(codeFontOverride));
  codeRow.appendChild(codeInput);
  codeBlock.appendChild(codeRow);
  codeBlock.appendChild(codeHintEl);
  codeBlock.appendChild(h("div", { class: "svc-set-hint" }, "作用于 diff 代码、文件预览、路径与版本号。"));

  // —— 界面缩放 ——
  const zoomBlock = block("界面缩放");
  const zoomRow = h("div", { class: "svc-set-row" });
  const zoomVal = h("span", { class: "svc-set-hint", style: "min-width:44px;text-align:right" }, uiZoom + "%");
  const range = h("input", { type: "range", min: 80, max: 150, step: 5, value: String(uiZoom), style: "flex:1;accent-color:var(--svc-accent)", onInput: (e: Event) => { uiZoom = Number((e.target as HTMLInputElement).value); zoomVal.textContent = uiZoom + "%"; saveSettingsPref("uiZoom", uiZoom); applyZoom(); } });
  zoomRow.appendChild(range); zoomRow.appendChild(zoomVal);
  zoomBlock.appendChild(zoomRow);

  // —— diff 默认视图 ——
  const diffBlock = block("diff 默认视图");
  segRow(diffBlock, [
    { label: "并排", on: prefs.split && !prefs.full, onClick: () => { prefs.split = true; prefs.full = false; saveSettingsPref("defaultDiffView", "side"); rebuild(); } },
    { label: "统一", on: !prefs.split && !prefs.full, onClick: () => { prefs.split = false; prefs.full = false; saveSettingsPref("defaultDiffView", "unified"); rebuild(); } },
    { label: "全文", on: prefs.full, onClick: () => { prefs.full = true; saveSettingsPref("defaultDiffView", "full"); rebuild(); } },
  ]);
  segRow(diffBlock, [
    { label: "换行：" + (prefs.wrap ? "开" : "关"), on: false, onClick: () => { prefs.wrap = !prefs.wrap; saveSettingsPref("defaultWrap", prefs.wrap); rebuild(); } },
    { label: "Markdown 预览：" + (prefs.mdPreview ? "开" : "关"), on: false, onClick: () => { prefs.mdPreview = !prefs.mdPreview; saveSettingsPref("defaultMdPreview", prefs.mdPreview); rebuild(); } },
  ]);
  diffBlock.appendChild(h("div", { class: "svc-set-hint" }, "默认值对新打开的详情生效；详情页里的切换按钮只影响当次。"));

  // —— 布局 ——
  const layoutBlock = block("分栏布局（AI 每次改动 / 工作副本）");
  segRow(layoutBlock, [
    { label: "详情在右", on: editsLayout === "side", onClick: () => { editsLayout = "side"; saveEditsLayoutPref(); applyWidths(); rebuild(); } },
    { label: "详情在下", on: editsLayout === "bottom", onClick: () => { editsLayout = "bottom"; saveEditsLayoutPref(); applyWidths(); rebuild(); } },
  ]);

  // —— 恢复默认 ——
  wrap.appendChild(h("button", { class: "svc-btn", type: "button", style: "margin-top:14px", onClick: () => {
    uiFontOverride = ""; codeFontOverride = ""; uiZoom = 100;
    prefs.split = true; prefs.full = false; prefs.wrap = true; prefs.mdPreview = false;
    saveSettingsPref("uiFontOverride", ""); saveSettingsPref("codeFontOverride", "");
    saveSettingsPref("uiZoom", 100); saveSettingsPref("defaultDiffView", "side");
    saveSettingsPref("defaultWrap", true); saveSettingsPref("defaultMdPreview", false);
    applyFonts(); applyZoom(); rebuild();
  } }, "恢复默认"));
}
let refreshBtnEl: HTMLButtonElement | null = null;
let refreshLabelEl: HTMLElement | null = null;
let refreshRestoreTimer: ReturnType<typeof setTimeout> | null = null;
function refreshActiveView() {
  const btn = refreshBtnEl;
  const label = refreshLabelEl;
  if (!btn || !label) { doRefreshActiveView(); return; }
  if (btn.disabled) return;
  btn.disabled = true;
  label.textContent = "刷新中…";
  doRefreshActiveView().then(() => {
    label.textContent = "✓ 已刷新";
    if (refreshRestoreTimer) clearTimeout(refreshRestoreTimer);
    refreshRestoreTimer = setTimeout(() => { label.textContent = "刷新"; btn.disabled = false; }, 1200);
  }, () => {
    label.textContent = "刷新失败";
    btn.disabled = false;
  });
}
async function doRefreshActiveView() {
  if (activeView === "edits") {
    const hadBodyErr = editBodyErrors.size > 0;
    editsSeq++; editsLoading = false; fullFileErrors.clear(); fileContentCache.clear(); editBodyErrors.clear();
    await loadEdits();
    if (hadBodyErr) paintEditsRight();
  }
  else if (activeView === "wc") { if (wcDir && sessionId) { wcParsed.clear(); wcErrors.clear(); invalidateWcFullFileCaches(); await scanWcSession(); } }
  else if (activeView === "file" && fileSelPath) { fileContentCache.delete(fileSelPath); selectFileView(fileSelPath); await Promise.resolve(); }
}
// 缓存上限：超出时淘汰最旧的键（Map 迭代按插入序）
function capMapSize(m: Map<unknown, unknown>, max: number, keepKey?: unknown) {
  while (m.size > max) {
    let oldestKey: unknown;
    let found = false;
    for (const k of m.keys()) { if (k !== keepKey) { oldestKey = k; found = true; break; } }
    if (!found) break;
    m.delete(oldestKey);
  }
}
// ---------- 文件查看视图（工程外文件：Everything 检索 + 全文渲染；全局工具，不随会话隔离） ----------
let fileWrap!: HTMLElement;
let fileLeft!: HTMLElement, fileRight!: HTMLElement;
let fileQuery = "";
let fileState: "idle" | "searching" | "ready" = "idle";
let fileResults: Array<{ path: string; size: number; mtime: number }> | null = null;
let fileError: string | null = null;       // 检索错误
let fileReadError: string | null = null;   // 读取错误
let fileEverythingDown = false;
let fileSelPath: string | null = null;
let fileText: string | null = null;
let fileBinary = false;
let fileTruncated = false;
let fileLoading = false;
let fileSeq = 0; // 文件读取专用序号
let fileSearchSeq = 0; // 检索专用序号（与读取分离：检索在途点文件不打断检索、反之亦然）
let fileSearchTimer: ReturnType<typeof setTimeout> | null = null;
const fileContentCache = new Map<string, { text: string; truncated: boolean; binary: boolean }>();
let fullFilePending = new Set<string>();
const fullFileErrors = new Map<string, string>(); // 全文读取失败缓存（避免不存在的文件每次重绘反复请求）
// 全文模式变更定位导航的状态（由 renderFullFileInto 填充，paintDetail 挂载导航控件）
const fullNav: { els: HTMLElement[]; scroller: HTMLElement | null; idx: number; autoJumped: boolean } = { els: [], scroller: null, idx: -1, autoJumped: false };
function scrollParentOf(el: HTMLElement): HTMLElement | null {
  // 优先取"真正在滚"的祖先（scrollHeight > clientHeight），避免抓到 overflow:auto
  // 但高度随内容增长、实际不滚的中间容器
  let cur: HTMLElement | null = el;
  let firstAuto: HTMLElement | null = null;
  for (let i = 0; cur && i < 8; i++, cur = cur.parentElement) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") {
      if (cur.scrollHeight > cur.clientHeight + 2) return cur;
      if (!firstAuto) firstAuto = cur;
    }
  }
  return firstAuto;
}
// 界面缩放下 rect 是视觉坐标、scrollTop 是内容坐标：换算需除以 zoom
function contentTopDelta(sc: HTMLElement, el: HTMLElement): number {
  const sr = sc.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const zoom = parseFloat(getComputedStyle(document.body).zoom || "1") || 1;
  return ((er.top - sr.top) - sr.height * 0.35) / zoom;
}
function mountFullNav(bar: HTMLElement) {
  const old = bar.querySelector(".svc-fullnav-inline");
  if (old) old.remove();
  if (!prefs.full || fullNav.els.length === 0) return;
  const fresh = fullNav.idx === -1 && !fullNav.autoJumped; // 必须在哨兵被覆写前判定
  let idx = Math.max(0, Math.min(fullNav.idx, fullNav.els.length - 1));
  fullNav.idx = idx;
  const pos = h("span", { style: "font-size:11px;color:var(--svc-mut);font-variant-numeric:tabular-nums;padding:0 4px;min-width:40px;text-align:center" }, (idx + 1) + " / " + fullNav.els.length);
  const jump = (delta: number) => {
    if (fullNav.els.length === 0) return; // 空数组时取模成 NaN 会把 idx 写坏
    idx = (idx + delta + fullNav.els.length) % fullNav.els.length;
    fullNav.idx = idx;
    const el = fullNav.els[idx];
    const sc = fullNav.scroller;
    if (sc) {
      // 直接滚对应滚动容器（scrollIntoView 可能连带滚外层）；目标停在容器上 1/3 处
      sc.scrollTo({ top: sc.scrollTop + contentTopDelta(sc, el), behavior: "smooth" });
    } else {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    el.classList.remove("svc-fulljump");
    void el.offsetWidth; // 重启闪烁动画
    el.classList.add("svc-fulljump");
    window.setTimeout(() => el.classList.remove("svc-fulljump"), 900);
    pos.textContent = (idx + 1) + " / " + fullNav.els.length;
  };
  // 首次渲染自动定位到首个变更块：就绪后模拟点一次导航（复用 jump 的滚动/缩放/闪烁全链路，不再维护第二套滚动逻辑）
  if (fresh) {
    fullNav.autoJumped = true;
    fullNav.idx = 0; idx = 0;
    pos.textContent = "1 / " + fullNav.els.length;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!fullNav.scroller) return;
      jump(0);
    }));
  }
  const btn = (label: string, delta: number, title: string) => h("button", { class: "svc-btn", type: "button", title, style: "padding:1px 8px;line-height:1.2;border:none", onClick: () => jump(delta) }, label);
  const pill = h("span", { class: "svc-fullnav-inline", style: "display:inline-flex;align-items:center;gap:2px;margin:0 6px;background:var(--svc-raised);border:1px solid var(--svc-line);border-radius:999px;padding:1px 4px" },
    btn("‹", -1, "上一处变更"),
    pos,
    btn("›", 1, "下一处变更"));
  // 插在变更统计数字左侧（与截图标注的位置一致）；无统计时追加到行尾
  const stats = bar.querySelector(".svc-stats");
  bar.insertBefore(pill, stats ?? null);
}
// 全文 diff 视图：diff 片段只当「变更定位」，全文从磁盘 /read 取（缓存复用文件查看页的 fileContentCache）
function buildFullFileRows(file: File, text: string): Array<{ kind: "plain" | "ctx" | "add" | "del"; no: number | null; s: string }> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const rows: Array<{ kind: "plain" | "ctx" | "add" | "del"; no: number | null; s: string }> = [];
  let newNo = 1;
  const emitPlainTo = (target: number) => {
    while (newNo < target && newNo <= lines.length) { rows.push({ kind: "plain", no: newNo, s: lines[newNo - 1] ?? "" }); newNo++; }
  };
  for (const hunk of file.hunks) {
    emitPlainTo(hunk.newStart);
    for (const line of hunk.lines) {
      if (line.t === "-") rows.push({ kind: "del", no: null, s: line.s });
      else {
        // 内容以磁盘全文为准（hunk 行只是定位）；全文行号越界（diff 之后文件又变过）回退 hunk 文本
        rows.push({ kind: line.t === "+" ? "add" : "ctx", no: newNo, s: lines[newNo - 1] ?? line.s });
        newNo++;
      }
    }
  }
  while (newNo <= lines.length) { rows.push({ kind: "plain", no: newNo, s: lines[newNo - 1] ?? "" }); newNo++; }
  return rows;
}
// 返回 true 表示正文已就绪渲染；false 表示仍在异步加载占位，外层不消费 pendingRightScroll（四审 RISK-3）
function renderFullFileInto(host: HTMLElement, file: File, abs: string, opts: { wrap: boolean; repaint: () => void; bare?: boolean; split?: boolean; mdPreview?: boolean }): boolean {
  const cached = fileContentCache.get(abs);
  // 读取失败（文件不存在等）：缓存失败结果不再重试，回退差异视图 + 说明
  if (!cached && fullFileErrors.has(abs)) {
    fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1;
    host.appendChild(h("div", { class: "svc-file-note", style: "color:var(--svc-warn)" }, "⚠ 全文不可用：" + fullFileErrors.get(abs) + "。已回退为差异视图。"));
    renderFileDiff(host, file, { split: opts.split !== false, wrap: opts.wrap, bare: opts.bare, mdPreview: opts.mdPreview });
    return true;
  }
  if (!cached) {
    fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1;
    if (!fullFilePending.has(abs)) {
      fullFilePending.add(abs);
      void svc<{ text?: string; binary?: boolean; truncated?: boolean; error?: string }>("/read", { path: abs }).then((r) => {
        fullFilePending.delete(abs);
        if (!r.error && typeof r.text === "string") { fileContentCache.set(abs, { text: r.text ?? "", truncated: !!r.truncated, binary: !!r.binary }); capMapSize(fileContentCache, 40, abs); }
        else fullFileErrors.set(abs, String(r.error ?? "读取失败"));
        opts.repaint();
      }, (e) => {
        fullFilePending.delete(abs);
        fullFileErrors.set(abs, String((e as Error)?.message ?? e));
        opts.repaint();
      });
    }
    host.appendChild(h("div", { class: "svc-file-note" }, "正在读取全文…（首次查看后进缓存）"));
    return false;
  }
  if (cached.binary) {
    fullNav.els = []; fullNav.scroller = null; fullNav.idx = -1;
    host.appendChild(h("div", { class: "svc-file-note" }, "二进制文件，无法全文对照。"));
    return true;
  }
  // 全文 + 预览：渲染磁盘完整 Markdown 并叠加红绿块级 diff 高亮，同时接回变更块跳转导航
  if (opts.mdPreview && /\.(md|markdown)$/i.test(file.path || abs)) {
    const holder = h("div", { class: "svc-md" });
    if (cached.truncated) holder.appendChild(h("div", { class: "svc-file-note" }, "文件较大，仅渲染前 400KB。"));
    const block = h("div", { class: "svc-md-block" });
    const rows = buildFullFileRows(file, cached.text);
    const newLines: string[] = [];
    const addedLines = new Set<number>();
    const deletions: MdDeletion[] = [];
    let pendingDel: MdDeletion | null = null;
    for (const row of rows) {
      if (row.kind === "del") {
        if (!pendingDel) { pendingDel = { beforeLine: newLines.length, lines: [] }; deletions.push(pendingDel); }
        pendingDel.lines.push(row.s);
      } else {
        pendingDel = null;
        if (row.kind === "add") addedLines.add(newLines.length);
        newLines.push(row.s);
      }
    }
    const changeEls = renderMarkdownDiff(block, newLines, addedLines, deletions);
    holder.appendChild(block);
    host.appendChild(holder);
    fullNav.els = changeEls;
    fullNav.idx = Math.min(fullNav.idx, Math.max(0, changeEls.length - 1));
    fullNav.scroller = scrollParentOf(changeEls[0] ?? holder);
    return true;
  }
  const lang = langOf(file.path);
  const stats = countChanges(file);
  // 专用容器：按 opts.wrap 控制折行；不换行时由 .svc-fullbody:not(.svc-wrap) 撑宽，横/纵滚动条均落在外层 .svc-detail 边缘
  const body = h("div", { class: "svc-fullbody" + (opts.wrap ? " svc-wrap" : "") });
  if (cached.truncated) body.appendChild(h("div", { class: "svc-file-note" }, "文件较大仅读取前 400KB，超出部分按未变更展示。"));
  const rows = buildFullFileRows(file, cached.text);
  // 变更定位：连续的 add/del 行归为一个变更块；导航由 paintDetail 挂在详情面板上（不随内容滚动）
  const changeEls: HTMLElement[] = [];
  let prevChanged = false;
  for (const row of rows) {
    const changed = row.kind === "add" || row.kind === "del";
    const div = h("div", { class: "svc-urow" },
      h("span", { class: "svc-no" + (row.kind === "add" ? " svc-no-add" : row.kind === "del" ? " svc-no-del" : (row.kind === "plain" || row.kind === "ctx") ? " svc-no-plain" : "") }, row.no != null ? String(row.no) : ""),
      h("span", { class: "svc-code svc-u-code" + (row.kind === "add" ? " svc-code-add" : row.kind === "del" ? " svc-code-del" : "") },
        h("span", { class: "svc-mark svc-mark-" + (row.kind === "add" ? "add" : row.kind === "del" ? "del" : "ctx") }, row.kind === "add" ? "+" : row.kind === "del" ? "-" : ""),
        codeText(row.s, lang)));
    if (changed && !prevChanged) changeEls.push(div);
    prevChanged = changed;
    body.appendChild(div);
  }
  fullNav.els = changeEls;
  fullNav.idx = Math.min(fullNav.idx, Math.max(0, changeEls.length - 1));
  if (opts.bare) {
    host.appendChild(body); // 统一结构：路径/统计/打开按钮已在右栏头部，这里只填内容
  } else {
    // 卡片壳模式（svc-file 头 + 内容）；flex:none 防止作为 flex 子项时被压扁
    // （overflow:hidden 的子项自动最小高度=0，会被压到容器高并裁掉内容）
    const head = h("div", { class: "svc-file-head" },
      h("span", { class: "svc-path", title: file.path }, file.path),
      stats.added || stats.deleted
        ? h("span", { class: "svc-stats" }, h("span", { class: "svc-stat-add" }, "+" + stats.added), h("span", { class: "svc-stat-del" }, "−" + stats.deleted))
        : null,
      ...openButtonsFor(abs));
    const section = h("section", { class: "svc-file svc-full-sec" });
    section.appendChild(head);
    section.appendChild(body);
    host.appendChild(section);
  }
  // 滚动容器必须在内容挂载后判定：挂载前内容为空，"真正在滚"（scrollHeight>clientHeight）不成立会抓错祖先
  fullNav.scroller = scrollParentOf(changeEls[0] ?? body);
  return true;
}
// 最近查看的文件清单（新→旧，持久化为 /pref 的 JSON 串，按会话隔离——key 带 sessionId）：
// 与检索结果合并渲染，免去重复找文件
let fileRecents: Array<{ path: string; ts: number }> = [];
const FILE_RECENTS_MAX = 30;
function fileRecentsKey(): string {
  return "fileRecents:" + (sessionId ?? "global");
}
function parseRecents(value: unknown): Array<{ path: string; ts: number }> {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e) => e && typeof (e as AnyRecord).path === "string" && typeof (e as AnyRecord).ts === "number")
      .map((e) => ({ path: (e as AnyRecord).path as string, ts: (e as AnyRecord).ts as number }))
      .slice(0, FILE_RECENTS_MAX);
  } catch { return []; }
}
function recordFileRecent(path: string) {
  fileRecents = [{ path, ts: Date.now() }, ...fileRecents.filter((r) => r.path !== path)].slice(0, FILE_RECENTS_MAX);
  void svc("/pref", { key: fileRecentsKey(), value: JSON.stringify(fileRecents) }).catch(() => {});
}
let fileRecentsSeq = 0;
async function loadFileRecents() {
  const seq = ++fileRecentsSeq; // 并发守卫：启动链与切会话并发时只认最新一次的结果
  fileRecents = [];
  try {
    const r = await svc<{ value?: unknown }>("/pref", { key: fileRecentsKey() });
    if (seq !== fileRecentsSeq) return;
    fileRecents = parseRecents(r.value);
    if (fileRecents.length === 0) {
      // 迁移：旧版全局清单只认领一次到当前会话（各会话首载互不影响）
      const legacy = await svc<{ value?: unknown }>("/pref", { key: "fileRecents" });
      if (seq !== fileRecentsSeq) return;
      const migrated = parseRecents(legacy.value);
      if (migrated.length > 0) {
        fileRecents = migrated;
        void svc("/pref", { key: fileRecentsKey(), value: JSON.stringify(fileRecents) }).catch(() => {});
        // legacy 立即置空：保证旧全局清单只被第一个会话认领，新会话从空清单开始
        void svc("/pref", { key: "fileRecents", value: null }).catch(() => {});
      }
    }
  } catch { /* 读取失败按空清单处理 */ }
}
function fmtSize(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
function openFileView(path: string) {
  showView("file");
  selectFileView(path);
}
// 搜索输入防抖 400ms 自动检索；Enter 立即检索
function queueFileSearch() {
  if (fileSearchTimer) clearTimeout(fileSearchTimer);
  fileSearchTimer = setTimeout(() => void runFileSearch(), 400);
}
async function runFileSearch() {
  if (fileSearchTimer) { clearTimeout(fileSearchTimer); fileSearchTimer = null; }
  const seq = ++fileSearchSeq;
  const q = fileQuery.trim();
  if (!q) {
    fileState = "idle"; fileResults = null; fileError = null; fileEverythingDown = false;
    paintFileResults();
    return;
  }
  fileState = "searching";
  paintFileResults();
  const r = await svc<{ ok?: boolean; state?: string; direct?: { path: string; size: number; mtime: number }; results?: Array<{ path: string; size: number; mtime: number }>; error?: string }>("/find", { query: q, limit: 50 })
    .catch((e) => ({ error: String((e as Error)?.message ?? e) }));
  if (seq !== fileSearchSeq) return;
  if (r.state === "everything-down") { fileEverythingDown = true; fileState = "ready"; fileResults = null; paintFileResults(); return; }
  if ((r as any).error) { fileError = (r as any).error; fileState = "ready"; fileResults = null; paintFileResults(); return; }
  fileError = null; fileEverythingDown = false; fileState = "ready";
  const anyR = r as AnyRecord;
  fileResults = anyR.direct ? [anyR.direct as any] : (anyR.results ?? []);
  paintFileResults();
  if (anyR.direct && (anyR.direct as any).path) selectFileView(String((anyR.direct as any).path));
}
function selectFileView(path: string, force = false) {
  fileSelPath = path;
  recordFileRecent(path);
  const cached = !force ? fileContentCache.get(path) : undefined;
  if (cached) {
    fileText = cached.text; fileBinary = cached.binary; fileTruncated = cached.truncated; fileLoading = false;
    fileReadError = null;
    paintFileResults(); paintFileRight();
    return;
  }
  fileText = null; fileBinary = false; fileTruncated = false; fileLoading = true; fileReadError = null;
  paintFileResults(); paintFileRight();
  const seq = ++fileSeq;
  void svc<{ path?: string; text?: string; binary?: boolean; truncated?: boolean; size?: number; error?: string }>("/read", { path }).then((r) => {
    if (seq !== fileSeq || fileSelPath !== path) return;
    fileLoading = false;
    if (r.error) { fileReadError = r.error; paintFileRight(); return; }
    fileText = r.text ?? ""; fileBinary = !!r.binary; fileTruncated = !!r.truncated;
    fileContentCache.set(path, { text: fileText, truncated: fileTruncated, binary: fileBinary });
    capMapSize(fileContentCache, 40, path);
    paintFileRight();
  }, (e) => {
    if (seq !== fileSeq || fileSelPath !== path) return;
    fileLoading = false; fileReadError = String((e as Error)?.message ?? e);
    paintFileRight();
  });
}
function paintFileLeft() {
  const { head } = leftPanel(fileLeft);
  const wrap = h("div", { class: "svc-search-wrap" }, searchIcon());
  const input = h("input", {
    placeholder: "输入文件名或路径…", value: fileQuery,
    onInput: (e: Event) => { fileQuery = (e.target as HTMLInputElement).value; queueFileSearch(); paintFileResults(); },
    onKeydown: (e: KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); void runFileSearch(); } },
  });
  wrap.appendChild(input);
  head.appendChild(wrap);
  head.appendChild(h("span", { class: "svc-pos", "data-file-count": "1" }, fileState === "ready" && fileResults ? String(fileResults.length) : ""));
  paintFileResults();
}
// 检索结果只重绘列表主体：输入框留在头部不重建，避免每次按键丢失输入焦点
function paintFileResults() {
  const body = fileLeft.querySelector(".svc-panel-body") as HTMLElement | null;
  if (!body) { paintFileLeft(); return; }
  const keep = takeBodyKeep(body);
  clear(body);
  const q = fileQuery.trim();
  const ql = q.toLowerCase();
  // 合并渲染：最近查看（按关键词过滤）在前，检索结果在后（已在最近区出现的不再重复列）
  const recents = fileRecents.filter((r) => !ql || r.path.toLowerCase().includes(ql));
  const readyResults = fileState === "ready" && fileResults ? fileResults.filter((r) => !recents.some((rc) => rc.path === r.path)) : null;
  const cnt = fileLeft.querySelector("[data-file-count]") as HTMLElement | null;
  if (cnt) cnt.textContent = fileState === "ready" && (fileResults || recents.length) ? String(recents.length + (readyResults?.length ?? 0)) : "";
  if (fileEverythingDown) {
    body.appendChild(h("div", { class: "svc-empty" }, h("div", null, h("div", { style: "font-weight:600;margin-bottom:6px" }, "Everything 未运行"), "文件检索依赖 Everything 的客户端 IPC：请启动 Everything 后重试。")));
    paintRecentsInto(body, recents, q);
    return;
  }
  if (fileError) { body.appendChild(h("div", { class: "svc-error", style: "margin:6px" }, fileError)); return; }
  if (fileState === "searching") { body.appendChild(h("div", { class: "svc-note" }, "检索中…")); paintRecentsInto(body, recents, q); return; }
  if (fileState !== "ready" || !fileResults) {
    if (recents.length === 0) {
      body.appendChild(h("div", { class: "svc-empty" }, "输入文件名或路径检索（Everything 全盘）；输入完整绝对路径可直接打开。查看过的文件会留在下方清单里。"));
      return;
    }
    paintRecentsInto(body, recents, q);
    return;
  }
  if (recents.length === 0 && readyResults.length === 0) { body.appendChild(h("div", { class: "svc-empty" }, "没有匹配的文件")); return; }
  paintRecentsInto(body, recents, q);
  if (readyResults.length > 0) {
    body.appendChild(h("div", { class: "svc-dayhead" }, q ? `检索结果（${readyResults.length}）` : "检索结果"));
    for (const r of readyResults) body.appendChild(fileResultRow(r.path, r.size, r.mtime));
  }
  requestAnimationFrame(() => { body.scrollTop = keep; });
}
function fileResultRow(path: string, size: number, mtime: number): HTMLElement {
  const sp = splitPath(path);
  return h("button", { class: "svc-card" + (fileSelPath === path ? " svc-on" : ""), type: "button", title: `${path} · ${fullTime(mtime)}`, onClick: () => selectFileView(path) },
    h("div", { class: "svc-card-meta" },
      h("span", { class: "svc-card-path", title: path }, sp.name),
      h("span", { class: "svc-pos" }, fmtSize(size)),
      h("span", { class: "svc-when", title: fullTime(mtime) }, smartWhen(mtime)),
      h("span", { class: "svc-dir", title: sp.parent }, sp.parent)));
}
function paintRecentsInto(body: HTMLElement, recents: Array<{ path: string; ts: number }>, q: string) {
  if (recents.length === 0) return;
  const head = h("div", { class: "svc-dayhead" }, q ? `最近匹配（${recents.length}）` : `最近查看（${recents.length}）`);
  const clearBtn = h("button", { class: "svc-btn", type: "button", style: "flex:none;padding:1px 8px;font-size:10.5px", title: "清空本会话的最近查看清单", onClick: () => {
    fileRecents = [];
    void svc("/pref", { key: fileRecentsKey(), value: JSON.stringify(fileRecents) }).catch(() => {});
    paintFileResults();
  } }, "清空");
  head.appendChild(clearBtn);
  body.appendChild(head);
  for (const r of recents) {
    const sp = splitPath(r.path);
    body.appendChild(h("button", { class: "svc-card" + (fileSelPath === r.path ? " svc-on" : ""), type: "button", title: `${r.path} · 上次查看：${fullTime(r.ts)}`, onClick: () => selectFileView(r.path) },
      h("div", { class: "svc-card-meta" },
        h("span", { class: "svc-card-path", title: r.path }, sp.name),
        h("span", { class: "svc-when", title: "上次查看：" + fullTime(r.ts) }, smartWhen(r.ts)),
        h("span", { class: "svc-dir", title: sp.parent }, sp.parent))));
  }
}
function paintFileRight() {
  const { head, body } = rightPanel(fileRight);
  body.classList.add("svc-fit"); // body 不滚动，由内层 .svc-detail 滚动（与详情视图同款滚动结构）
  if (!fileSelPath) {
    body.appendChild(h("div", { class: "svc-empty" }, "检索并选择文件后，这里显示完整内容（Markdown 渲染 / 代码高亮）"));
    return;
  }
  const sp = splitPath(fileSelPath);
  const line1 = h("div", { class: "svc-row", style: "min-width:0" });
  line1.appendChild(h("span", { class: "svc-head-path", title: fileSelPath }, sp.name));
  line1.appendChild(h("button", { class: "svc-btn svc-openbtn", type: "button", title: "用系统默认应用打开", onClick: () => openExternally(fileSelPath) }, extIcon()));
  head.appendChild(line1);
  head.appendChild(h("div", { class: "svc-head-sub", title: fileSelPath }, fileSelPath));
  const detail = h("div", { class: "svc-detail" });
  body.appendChild(detail);
  if (fileLoading) { detail.appendChild(h("div", { class: "svc-note" }, "读取文件中…")); return; }
  if (fileReadError) { detail.appendChild(h("div", { class: "svc-error", style: "margin:6px" }, fileReadError)); return; }
  if (fileBinary) { detail.appendChild(h("div", { class: "svc-file-note" }, "二进制文件，无法预览内容。可用 ↗ 用系统默认程序打开。")); return; }
  const text = fileText ?? "";
  const isMd = /\.(md|markdown)$/i.test(fileSelPath);
  if (isMd) {
    const holder = h("div", { class: "svc-md" });
    renderMarkdown(holder, text);
    detail.appendChild(holder);
  } else {
    const pre = h("pre", { class: "svc-md-pre" });
    const code = h("code", { class: "svc-md-pre-code" });
    highlightInto(code, text, langOf(fileSelPath));
    pre.appendChild(code);
    detail.appendChild(pre);
  }
  if (fileTruncated) detail.appendChild(h("div", { class: "svc-file-note" }, "文件较大，仅显示前 400KB。"));
}

function buildChrome() {
  root.innerHTML = "";
  // 顶部一行：页签 + ⓘ 范围说明（悬停） + 路径芯片 + 刷新
  const header = h("div", { class: "svc-header" });
  syncResponsiveClass();
  window.addEventListener("resize", syncResponsiveClass);
  const tabsEl = h("div", { class: "svc-header-tabs" });
  header.appendChild(tabsEl);
  header.appendChild(h("span", { class: "svc-header-info", title: SCOPE_TEXT }, infoIcon()));
  // 变更详情布局切换（左右分栏 / 上下分栏），在「AI 每次改动」与「工作副本」页签可见
  editsLayoutSeg = h("div", { class: "svc-seg svc-layoutseg", style: "display:none", role: "group", title: "变更详情显示位置" });
  for (const m of [{ id: "side", label: "详情在右" }, { id: "bottom", label: "详情在下" }] as const) {
    editsLayoutSeg.appendChild(h("button", {
      class: "svc-btn" + (editsLayout === m.id ? " svc-on" : ""), type: "button", "data-mode": m.id,
      "aria-pressed": editsLayout === m.id ? "true" : "false",
      onClick: () => { editsLayout = m.id; saveEditsLayoutPref(); applyWidths(); },
    }, m.label));
  }
  header.appendChild(editsLayoutSeg);
  header.appendChild(h("div", { class: "svc-hspace", style: "flex:1" }));
  headerDirEl = h("span", { class: "svc-header-dir", title: dir ?? "" });
  headerDirEl.appendChild(h("span", { class: "svc-header-dir-label" }, "工作区"));
  headerDirEl.appendChild(h("span", { class: "svc-header-dir-val" }, dir ?? "（无工程目录）"));
  header.appendChild(headerDirEl);
  header.appendChild(h("button", { class: "svc-btn svc-actbtn", type: "button", title: "设置（字体/缩放/默认偏好）", style: "display:inline-flex;align-items:center;gap:5px;padding:4px 10px", onClick: toggleSettings }, gearIcon(), h("span", null, "设置")));
  refreshBtnEl = h("button", { class: "svc-btn svc-actbtn", type: "button", title: "刷新当前视图", style: "display:inline-flex;align-items:center;gap:5px;padding:4px 10px", onClick: () => refreshActiveView() }, refreshIcon(), (refreshLabelEl = h("span", null, "刷新")));
  header.appendChild(refreshBtnEl);
  root.appendChild(header);

  // edits page: left card | splitter | right card（路径与刷新已上移到共享头部）
  // splitter 传布局模式 getter：bottom 模式下分隔条变横向、拖动调左列表高度
  editsWrap = h("div", { class: "svc-page" });
  const eBody = h("div", { class: "svc-body" });
  editsLeft = h("div", { class: "svc-left" }); editsRight = h("div", { class: "svc-right" });
  editsSplitterEl = makeSplitter(eBody, () => editsLayout);
  eBody.appendChild(editsLeft); eBody.appendChild(editsSplitterEl); eBody.appendChild(editsRight);
  editsWrap.appendChild(eBody);

  // wc page: left card | splitter | right card（会话改动自动扫描，与首签共用左右/上下分栏切换）
  wcWrap = h("div", { class: "svc-page", style: "display:none" });
  const wBody = h("div", { class: "svc-body" });
  wcLeft = h("div", { class: "svc-left" }); wcRight = h("div", { class: "svc-right" });
  wcSplitterEl = makeSplitter(wBody, () => editsLayout);
  wBody.appendChild(wcLeft); wBody.appendChild(wcSplitterEl); wBody.appendChild(wcRight);
  wcWrap.appendChild(wBody);

  // file view page: left (search + results) | splitter | right (content)
  fileWrap = h("div", { class: "svc-page", style: "display:none" });
  const fBody = h("div", { class: "svc-body" });
  fileLeft = h("div", { class: "svc-left" }); fileRight = h("div", { class: "svc-right" });
  fBody.appendChild(fileLeft); fBody.appendChild(makeSplitter(fBody)); fBody.appendChild(fileRight);
  fileWrap.appendChild(fBody);

  // settings page: full-width pane（字体/缩放/默认偏好）
  settingsWrap = h("div", { class: "svc-page", style: "display:none" });
  settingsBody = h("div", { class: "svc-settings", style: "flex:1;min-height:0;overflow:auto;padding:4px 2px" });
  settingsWrap.appendChild(settingsBody);

  root.appendChild(editsWrap); root.appendChild(wcWrap); root.appendChild(fileWrap); root.appendChild(settingsWrap);
  hookViewStateTracking(); // 滚动持续追踪（过滤/选中/页签在各变更点显式调用 trackViewStateChange）
  applyWidths();
  void loadPrefs();
  if (!editsPollTimer) editsPollTimer = setInterval(pollEdits, 5000);

  tabs = mountTabs(tabsEl, {
    items: [{ id: "edits", label: "AI 每次改动" }, { id: "wc", label: "工作副本 (SVN·全项目)" }, { id: "file", label: "文件查看" }],
    activeId: "edits",
    onChange: (next: string) => { const v = (next === "wc" || next === "file") ? next : "edits"; dbg("tab-change", { view: v }); showView(v); trackViewStateChange(sessionId, true); },
  });
}

function showView(view: "edits" | "wc" | "file" | "settings") {
  activeView = view;
  trackViewStateChange(sessionId, true); // 页签切换立即落盘（view 字段随 activeView 更新）
  if (view !== "settings") tabs?.update({ activeId: view });
  editsWrap.style.display = view === "edits" ? "" : "none";
  wcWrap.style.display = view === "wc" ? "" : "none";
  fileWrap.style.display = view === "file" ? "" : "none";
  settingsWrap.style.display = view === "settings" ? "" : "none";
  if (editsLayoutSeg) editsLayoutSeg.style.display = (view === "edits" || view === "wc") ? "" : "none";
  if (view === "settings") buildSettingsInto(settingsBody);
  else if (view === "edits") {
    paintEditsLeft(); paintEditsRight();
    // 会话恢复到工作副本页签时 edits 数据未加载：切回来时补拉
    if (editsEntries === null && !editsLoading && sessionId) loadEdits();
  }
  else if (view === "wc") {
    paintWcLeft(); paintWcRight();
    // 进入页签自动扫描（空闲且具备条件时）
    if (wcState === "idle" && wcDir && sessionId) void scanWcSession();
  }
  else {
    paintFileLeft(); paintFileRight();
  }
}

// ---------- 字体/缩放设置：默认跟随宿主主题，可在设置页覆盖（/pref 持久化） ----------
// 已安装字体 → datalist 组合框：挂在手输框上，输入即过滤（Chromium 原生子串匹配），
// 点选建议填入或继续手输自定义字体栈；服务端枚举注册表，面板生命周期内缓存。
// datalist 节点与请求缓存放模块级：设置页每次重建若重建 datalist 会泄漏同 id 节点且缓存失效
let installedFontsPromise: Promise<string[]> | null = null;
function ensureInstalledFonts(): Promise<string[]> {
  if (!installedFontsPromise) installedFontsPromise = svc<{ fonts?: string[] }>("/fonts", {}).then((r) => (Array.isArray(r.fonts) ? r.fonts : [])).catch(() => []);
  return installedFontsPromise;
}
const fontDatalists = new Map<string, HTMLDataListElement>();
function attachFontDatalist(input: HTMLInputElement, id: string): void {
  input.setAttribute("list", id);
  input.setAttribute("autocomplete", "off");
  input.setAttribute("spellcheck", "false");
  let dl = fontDatalists.get(id);
  if (!dl) {
    dl = h("datalist", { id }) as HTMLDataListElement;
    document.body.appendChild(dl);
    fontDatalists.set(id, dl);
    const list = dl;
    void ensureInstalledFonts().then((fonts) => {
      for (const f of fonts) list.appendChild(h("option", { value: f }));
    });
  }
}
let themeSans = "";
let themeMono = "";
let uiFontOverride = "";
let codeFontOverride = "";
let uiZoom = 100;
const CJK_FONT = '"Microsoft YaHei"';

// 字体栈规范化：补泛型族尾 + 在泛型前插入中文字体（栈里已有中文字形字体则不插）
function normalizeFontStack(stack: string, generic: "sans-serif" | "monospace"): string {
  let s = stack.trim().replace(/,\s*$/, "");
  if (!s) return generic;
  if (!/(sans-serif|monospace|system-ui)\s*$/i.test(s)) s += ", " + generic;
  const hasCjk = /YaHei|雅黑|SimHei|SimSun|KaiTi|FangSong|黑体|宋体|楷体|仿宋|Noto Sans SC|Noto Serif SC|Source Han|思源|WenQuanYi|PingFang/i.test(s);
  if (!hasCjk) {
    const m = s.match(/,\s*[^,]*(?:sans-serif|monospace|system-ui)\s*$/i);
    if (m) s = s.slice(0, m.index) + ", " + CJK_FONT + s.slice(m.index);
    else s += ", " + CJK_FONT;
  }
  return s;
}
function applyFonts() {
  const el = document.documentElement;
  const sansBase = uiFontOverride || themeSans || "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui";
  // Chamber 的等宽栈对非 mac 机器缺少西文回退（JetBrains Mono 未装即漏到泛型），跟随模式补 Cascadia/Consolas
  const monoBase = codeFontOverride || (themeMono ? themeMono.replace(/,\s*monospace\s*$/i, ', "Cascadia Mono", Consolas, monospace') : "Consolas, Menlo");
  const sans = normalizeFontStack(sansBase, "sans-serif");
  el.style.fontFamily = sans;
  // 宿主基础样式表直接给 body 设 font-family（继承链到不了正文），界面字体必须也落在 body 上才生效
  document.body.style.fontFamily = sans;
  const mono = normalizeFontStack(monoBase, "monospace");
  el.style.setProperty("--svc-mono", mono);
  dbg("apply-fonts", { ui: uiFontOverride, code: codeFontOverride, mono: mono.slice(0, 120) });
}
function applyZoom() { document.body.style.zoom = String(uiZoom / 100); syncResponsiveClass(); }
// 窄栏判定：body.clientWidth 是 zoom 折算后的有效排版宽度（缩放 150% 时 930px 面板 ≈620px），
// 媒体查询量的是 iframe 像素宽、与 zoom 无关——两者脱节导致中间宽度按钮被压成一字一行，故断点走 JS 类
function syncResponsiveClass() {
  const w = document.body.clientWidth;
  document.body.classList.toggle("svc-narrow", w > 0 && w < 640);
}
function applyCjkFontFallback(ctx: AnyRecord) {
  try {
    const t = (ctx.theme as AnyRecord | null)?.tokens as AnyRecord | null;
    themeSans = typeof t?.font === "string" && t.font.trim() ? t.font.trim() : themeSans;
    themeMono = typeof t?.mono === "string" && t.mono.trim() ? t.mono.trim() : themeMono;
    applyFonts();
    applyZoom();
  } catch {}
}

host.onReady((ctx: AnyRecord) => {
  applyHostReady(ctx as any, document.documentElement);
  applyCjkFontFallback(ctx);
  const newDir = (ctx.directory as string | null) ?? dir;
  // 无活动会话（如刚新建、尚未发消息）时必须清成 null：回落旧值会让面板停留在上一个会话的回放
  const newSid = ((ctx.session as AnyRecord | null)?.id as string | undefined) ?? null;
  const contextChanged = mounted && (newDir !== dir || newSid !== sessionId);
  const prevSid = sessionId; // 切走前保存视图状态用
  dir = newDir; sessionId = newSid;
  syncHeaderDir();
  if (mounted && !contextChanged) return;
  const t = (ctx.theme as AnyRecord | null)?.tokens as AnyRecord | null;
  dbg("onReady", { contextChanged, dir, sessionId, themeFont: typeof t?.font === "string" ? t.font.slice(0, 120) : null, themeMono: typeof t?.mono === "string" ? t.mono.slice(0, 120) : null });

  const item = ctx.item as AnyRecord | null;
  if (item && (item.kind === "file" || item.kind === "diff") && typeof item.path === "string") {
    if (!mounted) {
      buildChrome(); mounted = true;
      // 动作入口首开：iframe 重建场景同样从 /pref 恢复该会话状态，再跳转目标文件
      void restoreViewStateFromPref(sessionId).then(() => {
        let p2 = item.path as string;
        if (!/^[A-Za-z]:[\\/]/.test(p2) && dir) p2 = dir!.replace(/[\\/]+$/, "") + "\\" + p2.replace(/\//g, "\\").replace(/^[\\/]+/, "");
        if (dir) { wcDir = dir; }
        showView("wc");
        void openWcFileDiff(p2);
      });
      return;
    }
    void switchSessionContext(prevSid).then(() => { // 动作入口切会话同样要走公共清理（否则旧会话数据串进新会话缓存）
      let p2 = item.path as string;
      if (!/^[A-Za-z]:[\\/]/.test(p2) && dir) p2 = dir!.replace(/[\\/]+$/, "") + "\\" + p2.replace(/\//g, "\\").replace(/^[\\/]+/, "");
      if (dir) { wcDir = dir; }
      showView("wc");
      void openWcFileDiff(p2);
    });
    return;
  }
  if (!mounted) {
    buildChrome(); mounted = true;
    if (dir) wcDir = dir;
    // 面板 iframe 可能被宿主回收重建：内存 Map 为空时从 /pref 读回该会话的持久化视图状态
    void restoreViewStateFromPref(sessionId).then((restoredView) => {
      showView(restoredView);
      if (restoredView === "edits") loadEdits();
      else if (restoredView === "wc" && wcState === "idle" && wcDir && sessionId) void scanWcSession();
    });
    return;
  }
  void switchSessionContext(prevSid).then((restoredView) => {
    showView(restoredView);            // 恢复该会话离开时所在的页签（内存或持久化快照）
    if (restoredView === "edits") loadEdits();
    else if (restoredView === "wc" && wcState === "idle" && wcDir && sessionId) void scanWcSession();
  });
});

// 切会话的公共清理（普通切换与动作入口共用）：保存旧会话视图状态 → 恢复新会话视图状态 →
// 失效在途请求 → 上缓存/清数据 → 重载最近清单。缺任何一步都会跨会话串台
// （在途 loadEdits 落地写错缓存、wcEntries 残留、最近清单写错会话键）
function switchSessionContext(prevSid: string | null): Promise<"edits" | "wc" | "file"> {
  saveEditsViewState(prevSid);       // 切走前保存本会话的视图状态（页签/选中/滚动/过滤）
  resetWcData(); // 先清工作副本数据再恢复快照：applyEditsViewState 会写 wcSelected，顺序颠倒会被这里清成 null（六审 B2）
  const restored = restoreViewStateFromPref(sessionId); // 切回时恢复目标会话的视图状态（内存优先，未命中读 /pref 持久化）
  editsSeq++; // 使旧会话的在途请求失效，防止其落地污染新会话视图
  editBodySeq++; // 同上：旧会话在途的 /edit-bodies 回调只写缓存、不重绘新会话右栏
  const cachedEdits = sessionId ? sessionEditsCache.get(sessionId) : undefined;
  editsEntries = cachedEdits ? cachedEdits.edits : null;
  editsParsed = cachedEdits ? cachedEdits.parsed : new Map();
  editsLoading = false;
  wcDir = dir;
  // 轮次选择按会话隔离，但选中轮次本身随快照走：fileRoundCallId 已入 EditViewState 持久化，
  // 这里只重置"快照归属的文件清单"锚（fileRoundsFor），不再清 fileRoundCallId（六审 R3）
  fileRoundsFor = null;
  void loadFileRecents().then(() => { if (activeView === "file") paintFileResults(); }); // 最近清单按会话隔离：切会话重载
  return restored;
}
