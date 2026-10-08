#!/usr/bin/env node
/**
 * SDK 符号存在性检查（**多版本**）。
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 目的
 * ─────────────────────────────────────────────────────────────────────────────
 * 本插件的部分文件依赖 `openclaw/plugin-sdk/*`，而 openclaw 本体没有装进本仓库
 * （体积太大）。在没有 `node_modules/openclaw` 的情况下，`tsc` 无法类型检查这些文件，
 * **但最容易犯的错其实只有两类**：
 *   ① 子路径写错（`openclaw/plugin-sdk/xxx` 不存在）
 *   ② 符号名写错（SDK 里没有这个导出）
 * 本脚本对着本地 openclaw 的**源码或产物**逐条核对这两件事，不需要安装任何依赖。
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 为什么必须多版本（2026-10-08 补）
 * ─────────────────────────────────────────────────────────────────────────────
 * 本脚本原来只对着 `../openclaw` 一套核对，而那是 **9.4 的源码仓库** ⇒
 * "符号全绿"从来只说明 *9.4 没问题*。插件就这么在 7.1 上带着两个**不存在的具名导入**
 * 发了出去，而门禁一路绿灯（那两个符号在 7.1 上缺失，是**链接期**直接让插件加载失败的那种错）。
 * 现在默认把本机能找到的版本各跑一遍，结论按版本分行显示。
 *
 * ⚠️ 顺带修掉的第二个盲区：**命名空间导入**。
 * 跨版本兼容层用的是 `import * as sdk from "…"` + 运行时探测（具名导入在缺名时是硬失败，
 * 探测写法才安全），而原来的正则只认 `import { A } from` ⇒ 那些 import 会从门禁里
 * **静默消失**（不报错，只是不再被检查了）。现在两种写法都覆盖：
 *   - `import { A } from`             → A **必须**存在
 *   - `ns.member`（属性访问）          → member **必须**存在
 *   - `probe(ns, "member")`（探测）    → member **允许缺席**（这正是探测的语义），只做提示
 *   - 源码里 `// sdk-required: X, Y`   → 把 X/Y 从"允许缺席"升回"必须存在"
 *
 * ❌ 仍未覆盖（已知盲区，别以为这个脚本绿了就万事大吉）：
 *    **运行时对象上的成员**，例如 `channelRuntime.inbound.dispatch` —— 它不是 import，
 *    是宿主注入对象上的属性，静态分析看不到。这类差异只能靠**真实例测试**兜
 *    （见 src/sdk-compat.ts 顶部那张三版差异表）。
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 用法
 * ─────────────────────────────────────────────────────────────────────────────
 *   node scripts/verify-sdk-symbols.mjs
 *   node scripts/verify-sdk-symbols.mjs --openclaw=../openclaw --openclaw=<另一个 openclaw 路径>
 *
 * `--openclaw=` 可重复。语义：每个路径都要通过"必须存在"的检查；
 * "允许缺席"的项只按版本打印命中情况（用来一眼看出哪些回退分支会生效）。
 * 路径既可以是**源码仓库**（`<root>/src/plugin-sdk/*.ts`），也可以是**npm 产物包**
 * （走 `exports` 映射指向的 `dist/plugin-sdk/*.d.ts`）。
 *
 * 退出码：0 = 全部通过，1 = 有找不到的子路径或"必须存在"的符号。
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "..");

const argRoots = process.argv
  .filter((a) => a.startsWith("--openclaw="))
  .map((a) => resolve(a.slice("--openclaw=".length)));
const openclawRoots = argRoots.length > 0 ? argRoots : [resolve(pluginRoot, "..", "openclaw")];

/**
 * 注意：SDK 有两个 package.json，别查错：
 *   - `<openclaw>/package.json`            ← 根包，`openclaw/plugin-sdk/*` 的真正解析目标（外部插件用这个）
 *   - `<openclaw>/packages/plugin-sdk/package.json` ← 独立的 SDK 包，**不含** channel-* 子路径
 * 早期版本的本脚本查了后者，导致 10 个合法子路径被误报为不存在。
 */

/** 递归收集插件自身的 .ts 文件 */
function collectSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "dist-pure") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 去掉"整行注释"再匹配。
 *
 * 为什么需要：正则是跑在**原始文本**上的，注释里出现的 `import { X } from "…"` 会被当成
 * 真导入 ⇒ 假阳性。（2026-10-08 实测：`src/gateway.ts` 里一句"千万别改成 import {…}"的
 * 警示注释，就把 `channelReadyPatch` 误判成"必须存在"，在 7.1 上报红。）
 *
 * 这里按**行首**判断（`//`、`*`、`/*`），比写一个正经的词法过滤器保守得多，
 * 但不会误伤字符串里的 `https://…`（那类行的行首不是注释符）。
 */
function stripCommentLines(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart();
      return !(trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*"));
    })
    .join("\n");
}

/** 抽取一个文件里的全部 SDK 用法 */
function extractSdkUsage(filePath) {
  const raw = readFileSync(filePath, "utf8");
  // ⚠️ 导入/属性/探测都跑在"去掉整行注释"的文本上（否则注释里的示例导入会假阳性）；
  //    但 `// sdk-required:` 标记本身就在注释里 ⇒ 必须在**原始文本**上扫。
  const source = stripCommentLines(raw);

  /** subpath -> Set<symbol>（必须存在） */
  const required = new Map();
  /** subpath -> Set<symbol>（允许缺席：运行时探测点） */
  const optional = new Map();
  const add = (map, subpath, symbol) => {
    const set = map.get(subpath) ?? new Set();
    set.add(symbol);
    map.set(subpath, set);
  };

  // ① `import {A, B} from "openclaw/plugin-sdk/x"`（同时覆盖 `export {…} from` 的纯导出面）
  const reNamed =
    /(?:import|export)\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["'](openclaw\/plugin-sdk\/[^"']+)["']/g;
  for (const match of source.matchAll(reNamed)) {
    const subpath = match[2];
    match[1]
      .split(",")
      .map((piece) => piece.trim())
      .filter(Boolean)
      // 处理 `X as Y`：X 是 SDK 侧真名
      .map((piece) => piece.split(/\s+as\s+/)[0].trim())
      .filter(Boolean)
      .forEach((symbol) => add(required, subpath, symbol));
  }

  // ② `import * as ns from "openclaw/plugin-sdk/x"`
  const reNamespace =
    /import\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+["'](openclaw\/plugin-sdk\/[^"']+)["']/g;
  for (const match of source.matchAll(reNamespace)) {
    const alias = match[1];
    const subpath = match[2];
    // 子路径本身是硬性要求：命名空间导入只放宽"成员"，不放宽"模块"
    add(required, subpath, "__subpath__");

    // 属性访问 ⇒ 成员必须存在
    const reMember = new RegExp(`\\b${alias}\\.([A-Za-z_$][A-Za-z0-9_$]*)`, "g");
    for (const memberMatch of source.matchAll(reMember)) {
      add(required, subpath, memberMatch[1]);
    }

    // `probe(ns, "member")` ⇒ 允许缺席（这就是能力探测的语义）
    const reProbe = new RegExp(`\\w+\\(\\s*${alias}\\s*,\\s*["']([^"']+)["']`, "g");
    for (const probeMatch of source.matchAll(reProbe)) {
      add(optional, subpath, probeMatch[1]);
    }
  }

  // ③ `// sdk-required: A, B` —— 把探测点升回"必须存在"
  //    （用于"探测了但实际没有下一级回退"的符号：缺了就真的没法工作）
  //    注意：在 raw 上扫（标记本身是注释，会被 stripCommentLines 去掉）。
  for (const match of raw.matchAll(/\/\/\s*sdk-required:\s*([^\n]+)/g)) {
    for (const name of match[1]
      .split(",")
      .map((piece) => piece.trim())
      .filter(Boolean)) {
      for (const [subpath, symbols] of optional) {
        if (symbols.has(name)) {
          add(required, subpath, name);
          symbols.delete(name);
        }
      }
    }
  }

  const label = filePath.replace(pluginRoot, ".").replaceAll("\\", "/");
  return { required, optional, label };
}

/** 从根 openclaw 包的 exports 映射里解析子路径 → 可读文件（优先源码，其次产物） */
function resolveSubpath(subpath, exportMap, openclawRoot) {
  const short = subpath.replace("openclaw/plugin-sdk/", "");
  const key = `./plugin-sdk/${short}`;
  const entry = exportMap[key];
  if (!entry) {
    return undefined;
  }

  // 源码仓库（9.x 的 openclaw 主仓）优先：本机可能未构建
  const source = join(openclawRoot, "src/plugin-sdk", `${short}.ts`);
  if (existsSync(source)) {
    return source;
  }

  // npm 产物包（7.1 / 8.2 这类）：用 exports 映射里的 types / default
  const target = typeof entry === "string" ? entry : (entry.types ?? entry.default);
  if (typeof target === "string") {
    const candidate = resolve(openclawRoot, target);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/** 收集"该文件直接或间接 re-export 出来的文件"，用于跨文件查找符号 */
function reExportTargets(filePath, depth = 0, seen = new Set()) {
  const files = [filePath];
  if (depth > 2 || seen.has(filePath)) {
    return files;
  }
  seen.add(filePath);
  const source = stripCommentLines(readFileSync(filePath, "utf8"));
  const re = /export\s+(?:type\s+)?\{[^}]*\}\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(re)) {
    const spec = match[1];
    if (!spec.startsWith(".")) {
      continue;
    }
    const base = resolve(dirname(filePath), spec);
    for (const candidate of [base, `${base}.ts`, join(base, "index.ts")]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        files.push(...reExportTargets(candidate, depth + 1, seen));
        break;
      }
    }
  }
  return files;
}

/** 判断 symbol 是否真的被导出（启发式：在 export 语句里出现） */
function isExported(symbol, files) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    // export function X / export const X / export class X / export interface X / export type X / export enum X
    new RegExp(
      `export\\s+(?:declare\\s+)?(?:type\\s+)?(?:async\\s+)?(?:function|const|let|var|class|interface|type|enum)\\s+${escaped}\\b`,
    ),
    // export { X } / export { X, Y } / export type { X } / export { A as X }
    new RegExp(`export\\s+(?:type\\s+)?\\{[^}]*\\b${escaped}\\b[^}]*\\}`, "s"),
  ];
  return files.some((file) => {
    const source = stripCommentLines(readFileSync(file, "utf8"));
    return patterns.some((pattern) => pattern.test(source));
  });
}

/** 汇总全插件的 SDK 用法 */
function collectUsage() {
  /** subpath -> { required:Set, optional:Set, files:Set } */
  const usage = new Map();
  const merge = (subpath) => {
    const entry = usage.get(subpath) ?? {
      required: new Set(),
      optional: new Set(),
      files: new Set(),
    };
    usage.set(subpath, entry);
    return entry;
  };

  for (const file of collectSourceFiles(pluginRoot)) {
    const { required, optional, label } = extractSdkUsage(file);
    for (const [subpath, symbols] of required) {
      const entry = merge(subpath);
      entry.files.add(label);
      for (const symbol of symbols) {
        if (symbol !== "__subpath__") {
          entry.required.add(symbol);
        }
      }
    }
    for (const [subpath, symbols] of optional) {
      const entry = merge(subpath);
      entry.files.add(label);
      for (const symbol of symbols) {
        entry.optional.add(symbol);
      }
    }
  }
  return usage;
}

/** 对单个 openclaw 版本跑一遍全部检查 */
function checkVersion(openclawRoot, usage) {
  const pkgPath = join(openclawRoot, "package.json");
  if (!existsSync(pkgPath)) {
    console.log(`\n✗ 找不到 openclaw: ${openclawRoot}\n  用 --openclaw=<path> 指定（可重复）。`);
    return 1;
  }
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const exportMap = pkg.exports ?? {};

  console.log(`\n══════ openclaw ${pkg.version ?? "?"} ══════`);
  console.log(`  ${openclawRoot}\n`);

  let failures = 0;

  for (const [subpath, entry] of [...usage].sort()) {
    const resolved = resolveSubpath(subpath, exportMap, openclawRoot);
    if (!resolved) {
      failures += 1;
      console.log(`  ✗ ${subpath}\n      该子路径在根 package.json 的 exports 里不存在`);
      continue;
    }
    const searchFiles = reExportTargets(resolved);

    const missingRequired = [...entry.required]
      .filter((symbol) => !isExported(symbol, searchFiles))
      .sort();
    if (missingRequired.length > 0) {
      failures += missingRequired.length;
      console.log(`  ✗ ${subpath}`);
      console.log(`      找不到导出: ${missingRequired.join(", ")}`);
      console.log(`      引用位置: ${[...entry.files].join(", ")}`);
      continue;
    }

    console.log(`  ✓ ${subpath} — ${[...entry.required].sort().join(", ") || "（无具名符号）"}`);
    if (entry.optional.size > 0) {
      // 缺席的探测点 = 会走回退分支，属于预期，只做提示
      const present = [...entry.optional].filter((s) => isExported(s, searchFiles)).sort();
      const absent = [...entry.optional].filter((s) => !isExported(s, searchFiles)).sort();
      const parts = [];
      if (present.length > 0) {
        parts.push(`生效=${present.join(", ")}`);
      }
      if (absent.length > 0) {
        parts.push(`缺席(走回退)=${absent.join(", ")}`);
      }
      console.log(`      探测点: ${parts.join(" | ")}`);
    }
  }

  return failures;
}

function main() {
  const usage = collectUsage();
  console.log(`检查 ${usage.size} 个 SDK 子路径，覆盖 ${openclawRoots.length} 个 openclaw 版本`);

  let totalFailures = 0;
  for (const root of openclawRoots) {
    totalFailures += checkVersion(root, usage);
  }

  if (totalFailures === 0) {
    console.log(
      "\n结论: 全部通过 ✅（所有子路径与「必须存在」的符号都能在各版本里找到）",
    );
    console.log(
      "提醒: 本脚本不覆盖**运行时对象上的成员**（如 channelRuntime.inbound.dispatch），" +
        "那类差异只能靠真实例测试兜。",
    );
  } else {
    console.log(`\n结论: ${totalFailures} 处不匹配 ❌`);
  }
  process.exit(totalFailures === 0 ? 0 : 1);
}

main();
