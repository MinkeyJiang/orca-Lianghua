/**
 * board-fe-3 任务B §3-⑤：全站配色审计脚本（主管复核会跑）。
 *
 * 规则：src/public/*.html 全部硬编码色值（#hex / rgb() / rgba() / 具名色关键字）
 * 应为 0 —— 色彩只允许经 tokens.css 变量（var(--xxx)）引用；tokens.css 是变量定义
 * 本体，豁免审计（任务书：tokens.css 86 处 hex 是变量定义本体，合法）。
 *
 * 扫描面（逐文件行扫描，剥注释后匹配）：
 *  - #rgb/#rrggba 十六进制字面量（svg data-uri favicon 与 模板插值 rgba(${r},…) 豁免：
 *    前者非样式色、后者无硬编码分量）
 *  - rgb()/rgba() 带数字分量字面量（仅当含具体数字，含 ${ 的模板串不算硬编码）
 *  - CSS 具名色关键字（red/blue/white 等，作为声明值时；var(--x) 内不算）
 *  - hsl()/hsla() 字面量
 *
 *   node --experimental-strip-types scripts/audit-colors.ts        # 审计全部
 *   node --experimental-strip-types scripts/audit-colors.ts -v     # 列出命中明细
 *
 * 退出码：0=违规 0（清零达标）；1=仍有违规（附明细）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.resolve(__dirname, "..", "src", "public");
const VERBOSE = process.argv.includes("-v") || process.argv.includes("--verbose");

/** CSS 具名色关键字（CSS Color Level 4 常用集；不收 transparent/currentColor——语义色非硬编码） */
const NAMED_COLORS = new Set([
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
  "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue",
  "darkcyan", "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki",
  "darkmagenta", "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon",
  "darkseagreen", "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise",
  "darkviolet", "deeppink", "deepskyblue", "dimgray", "dimgrey", "dodgerblue",
  "firebrick", "floralwhite", "forestgreen", "fuchsia", "gainsboro", "ghostwhite",
  "gold", "goldenrod", "gray", "grey", "green", "greenyellow", "honeydew", "hotpink",
  "indianred", "indigo", "ivory", "khaki", "lavender", "lavenderblush", "lawngreen",
  "lemonchiffon", "lightblue", "lightcoral", "lightcyan", "lightgoldenrodyellow",
  "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon", "lightseagreen",
  "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue", "lightyellow",
  "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine",
  "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue",
  "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue",
  "mintcream", "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive",
  "olivedrab", "orange", "orangered", "orchid", "palegoldenrod", "palegreen",
  "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru", "pink", "plum",
  "powderblue", "purple", "rebeccapurple", "rosybrown", "royalblue", "saddlebrown",
  "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue",
  "slateblue", "slategray", "slategrey", "snow", "springgreen", "steelblue", "tan",
  "teal", "thistle", "tomato", "turquoise", "violet", "wheat", "white", "whitesmoke",
  "yellow", "yellowgreen",
]);

/** 剥掉一行中的 CSS 注释与 JS 行注释（简单启发：/*…*​/ 与 //…） */
function stripComment(line: string): string {
  let s = line;
  const c = s.indexOf("/*");
  if (c >= 0) {
    const e = s.indexOf("*/", c);
    s = e >= 0 ? s.slice(0, c) + s.slice(e + 2) : s.slice(0, c);
  }
  // HTML 内联 <script> 里的 // 注释（无协议 // 形态不会出现在样式行首前面有色值的场景里，保守剥）
  return s;
}

interface Violation {
  file: string;
  line: number;
  text: string;
  kind: string;
}

function auditFile(file: string): Violation[] {
  const out: Violation[] = [];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = stripComment(lines[i]);
    // svg data-uri favicon / 背景图内嵌 svg：非页面样式，豁免
    if (/data:image\/svg\+xml/i.test(raw)) continue;
    // 模板插值形态（rgba(${r},…)）：分量非硬编码，豁免
    if (/\$\{/.test(raw)) {
      // 但 ${ 之外仍有字面量 hex 时仍要报（先剥 ${...} 段再继续）
      var cleaned = raw.replace(/\$\{[^}]*\}/g, "0");
    } else {
      var cleaned = raw;
    }
    // 1) 十六进制色（#abc/#aabbcc/#aabbccdd；0x 非 css 不收）
    const hex = cleaned.match(/#[0-9a-fA-F]{3,8}\b/g);
    if (hex) {
      for (const h of hex) {
        // 排除 id 选择器/锚点（#heat-grid 这类出现在 { 前 or selector 上下文）：要求前面是空白、(:,;+" 或行首
        const idx = cleaned.indexOf(h);
        const before = idx > 0 ? cleaned[idx - 1] : " ";
        if (/[\s(:,"'+~>]/.test(before) || idx === 0) {
          out.push({ file, line: i + 1, text: lines[i].trim().slice(0, 140), kind: `hex ${h}` });
          break; // 一行报一条足够定位
        }
      }
    }
    // 2) rgb()/rgba() 带数字分量（rgba(248,81,73,.5)）
    //    模板插值 rgba(${r},${g},${b},α) 不算硬编码（分量运行时来）：从未替换的原始行剥
    //    ${...} 段，剥完不再含 rgba(\s*\d 即豁免；真字面量 rgba(210,…) 剥后仍在，照报。
    if (/rgba?\(\s*\d/.test(raw.replace(/\$\{[^}]*\}/g, ""))) {
      out.push({ file, line: i + 1, text: lines[i].trim().slice(0, 140), kind: "rgb()/rgba() literal" });
    }
    // 3) hsl()
    if (/hsla?\(\s*\d/.test(cleaned)) {
      out.push({ file, line: i + 1, text: lines[i].trim().slice(0, 140), kind: "hsl()/hsla() literal" });
    }
    // 4) 具名色关键字作为声明值（color: red / background: white …；var() 内不算）
    const named = cleaned.match(/(?:color|background|border(?:-color)?|fill|stroke|outline(?:-color)?|box-shadow|text-decoration-color)\s*:\s*[^;]*?\b([a-z]+)\b/gi);
    if (named) {
      for (const decl of named) {
        const m = decl.match(/:\s*([^;]+)$/);
        const val = m ? m[1] : "";
        // 值里出现 var( 就跳过（含变量的声明不判具名色）
        if (/var\(/.test(val)) continue;
        for (const w of val.toLowerCase().split(/[^a-z]+/)) {
          if (NAMED_COLORS.has(w)) {
            out.push({ file, line: i + 1, text: lines[i].trim().slice(0, 140), kind: `named color '${w}'` });
            break;
          }
        }
      }
    }
  }
  return out;
}

function main() {
  const files = fs
    .readdirSync(PUB)
    .filter((f) => f.endsWith(".html"))
    .sort();
  const violations: Violation[] = [];
  for (const f of files) violations.push(...auditFile(path.join(PUB, f)));

  const total = violations.length;
  console.log(`[audit-colors] 扫描 ${files.length} 个页面（src/public/*.html；tokens.css 为变量本体，豁免）`);
  if (VERBOSE) {
    for (const v of violations) console.log(`  ✗ ${path.relative(process.cwd(), v.file)}:${v.line} [${v.kind}] ${v.text}`);
  }
  if (total > 0) {
    console.error(`\n[audit-colors] FAILED：硬编码色值 ${total} 处（应清零——全部改走 tokens.css 变量）`);
    process.exit(1);
  }
  console.log(`[audit-colors] PASSED ✓ 硬编码色值 0 处（清零达标）`);
}

main();
