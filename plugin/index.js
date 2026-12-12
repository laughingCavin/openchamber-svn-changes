// plugin/index.js — OpenCode plugin carried by the svn-changes extension.
// Records every structured edit/write tool call (with its unified diff) to
// ~/.openchamber-svn-changes/edits/<sessionId>.jsonl so the extension panel
// can replay AI changes per session — no VCS involved, works on SVN working
// copies exactly like on git ones.
//
// Hook contract (opencode 2.4.x): tool.execute.after events carry the diff in
// result.content[].metadata.files[] (fields: file/patch/status/additions/
// deletions). There is no event.output field. Session isolation: entries are
// keyed by sessionID; parentId folds subagent edits into the conversation
// that spawned them.
// Mirrors the radar-opencode.js plugin contract: V2 setup() with
// ctx.tool.hook("execute.after"). No third-party imports.
import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EDIT_TOOLS = new Set([
  "edit", "write", "batchWrite", "apply_patch", "patch", "create", "update",
  "write_file", "replace",
]);
const STORE = join(homedir(), ".openchamber-svn-changes", "edits");
const MAX_FILE = 8 * 1024 * 1024; // rotate a session journal past 8 MB
const MAX_DIFF = 200_000; // cap one entry's diff

// Pull files + unified diff out of the tool result. Depending on tool and
// version the metadata sits at result.metadata, inside result.content[]
// items, or on the event itself — check all three.
function extractFromEvent(event) {
  const files = [];
  let diff = "";
  const collect = (meta) => {
    const fs = meta?.files;
    if (!Array.isArray(fs)) return;
    for (const f of fs) {
      if (!f) continue;
      if (typeof f.file === "string" && f.file) files.push(f.file);
      if (typeof f.patch === "string" && f.patch) diff += (diff ? "\n\n" : "") + f.patch;
    }
  };
  const contents = event?.result?.content;
  if (Array.isArray(contents)) {
    for (const c of contents) collect(c?.metadata);
  }
  collect(event?.result?.metadata);
  collect(event?.metadata);
  if (diff.length > MAX_DIFF) diff = diff.slice(0, MAX_DIFF) + "\n… [diff truncated]";
  return { files, diff: diff ? diff : null };
}

// Fallback: tool input paths when the result carried no metadata (rare).
function inputPaths(input) {
  const out = [];
  if (!input || typeof input !== "object") return out;
  for (const k of ["filePath", "file_path", "path"]) {
    if (typeof input[k] === "string" && input[k]) out.push(input[k]);
  }
  if (Array.isArray(input.operations)) {
    for (const op of input.operations) {
      if (!op || typeof op !== "object") continue;
      for (const k of ["filePath", "file_path", "path"]) {
        if (typeof op[k] === "string" && op[k]) out.push(op[k]);
      }
    }
  }
  return out.slice(0, 12);
}

// 删除捕获：opencode 无独立删除工具，AI 删文件走 bash rm/del 系命令——
// 从命令行启发式抽取路径参数（覆盖常规形态：多路径、引号、旗标跳过），记录为删除条目
function extractDeletedPaths(command) {
  const out = [];
  // 多行命令（node a.js\nrm b.txt）按行拆开参与分段
  for (const seg of command.split(/&&|\|\||;|\||\n/)) {
    const m = seg.match(/^\s*(?:sudo\s+)?(rm|rmdir|del|erase|Remove-Item|ri|unlink)\s/i);
    if (!m) continue;
    const rest = seg.slice(m.index + m[0].length);
    const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let t;
    while ((t = tokenRe.exec(rest)) !== null) {
      const tok = t[1] ?? t[2] ?? t[3];
      if (!tok) continue;
      if (tok.startsWith("-")) continue; // unix 旗标（-f -rf）
      if (/^\/\w{1,2}$/i.test(tok)) continue; // windows 式旗标（/f /q）
      // 重定向起（2>/dev/null、>log、&>x），其后不再是路径——本机 shell 纪律强制 2>/dev/null，不拦几乎每条带重定向的 rm 都会出假路径
      if (/^\d*[<>]/.test(tok) || tok.startsWith("&>")) break;
      if (/^(\/dev\/null|nul)$/i.test(tok)) continue;
      out.push(tok);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

// opencode 会话模型是 PascalCase 的 parentID（camelCase 的 parentId 不存在）；
// 嵌套 build 会话 parentID 为空，父链在 metadata.openchamber.parentID 里（实测：agent 委托的
// build 会话 parent_id 列为 NULL——三级链 主会话→thinker→build 的 build 记录靠该兜底归并）。
// 空串不短路：上游对嵌套会话可能返回 parentID: ""，须落到 metadata 兜底
function pickParent(s) {
  for (const v of [s?.parentID, s?.parentId, s?.metadata?.openchamber?.parentID]) {
    if (typeof v === "string" && v) return v;
  }
  return null;
}
function record(entry) {
  try {
    mkdirSync(STORE, { recursive: true });
    const safe = String(entry.sessionId).replace(/[^A-Za-z0-9._-]/g, "_");
    const file = join(STORE, `${safe}.jsonl`);
    try {
      if (statSync(file).size > MAX_FILE) writeFileSync(file, "");
    } catch {}
    appendFileSync(file, JSON.stringify(entry) + "\n");
  } catch {}
}

export default {
  id: "svn-changes-recorder",
  async setup(ctx) {
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        if (!event || event.status !== "completed") return;
        if (!event.sessionID) return;
        // 删除捕获：bash 删除命令 → 记删除条目（无 diff，deleted 标记）。
        // 工具名双认：本机 opencode 环境的 shell 工具叫 "shell"（radar payload 实证），
        // opencode 原生 CLI 叫 "bash"——只认一个就漏（2026-12-11 rm 实测漏记的根因）
        const toolName = String(event.tool ?? "").toLowerCase();
        if ((toolName === "bash" || toolName === "shell") && typeof event.input?.command === "string") {
          const delPaths = extractDeletedPaths(event.input.command);
          if (delPaths.length === 0) return;
          let pid = null, st = null, ag = null;
          try {
            const s = await ctx.session.get({ sessionID: event.sessionID });
            pid = pickParent(s);
            if (typeof s?.title === "string" && s.title) st = s.title;
            if (typeof s?.agent === "string" && s.agent) ag = s.agent;
          } catch {}
          record({
            ts: Date.now(),
            sessionId: event.sessionID,
            parentId: pid,
            sessionTitle: st,
            agent: ag,
            turnId: typeof event.messageID === "string" && event.messageID ? event.messageID : null,
            callId: event.id ?? event.toolUseID ?? null,
            tool: toolName,
            deleted: true,
            files: delPaths,
            diff: null,
            content: null,
          });
          return;
        }
        if (!EDIT_TOOLS.has(event.tool)) return;
        const { files, diff } = extractFromEvent(event);
        if (files.length === 0) files.push(...inputPaths(event.input));
        // `write` carries no patch (new file has no old side): keep the written
        // content so the panel can show it as an all-additions diff.
        let content = null;
        if ((event.tool === "write" || event.tool === "batchWrite") && typeof event.input?.content === "string") {
          content = event.input.content.length > MAX_DIFF ? event.input.content.slice(0, MAX_DIFF) + "\n… [content truncated]" : event.input.content;
        }
        if (!diff && files.length === 0) return;
        // Subagent sessions carry their own sessionID; remember the parent so
        // the panel can fold their edits into the conversation that spawned
        // them (session isolation stays intact otherwise).
        let parentId = null;
        let sessionTitle = null; // 子代理会话标题 = 派发时的 description，供面板区分显示
        let agent = null; // 子代理类型（general/coder/fixer…），主会话为 null/默认值
        try {
          const s = await ctx.session.get({ sessionID: event.sessionID });
          parentId = pickParent(s);
          if (typeof s?.title === "string" && s.title) sessionTitle = s.title;
          if (typeof s?.agent === "string" && s.agent) agent = s.agent;
        } catch {}
        record({
          ts: Date.now(),
          sessionId: event.sessionID,
          parentId,
          sessionTitle,
          agent,
          turnId: typeof event.messageID === "string" && event.messageID ? event.messageID : null,
          callId: event.id ?? null,
          tool: event.tool,
          version: "final-2",
          title: typeof event.result?.output === "string" ? event.result.output : null,
          files,
          diff,
          content,
        });
      } catch {}
    });
  },
};
