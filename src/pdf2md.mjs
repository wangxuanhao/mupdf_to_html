// CLI：PDF → HTML（默认，双层：SVG 背景 + 绝对定位文本层，V2 主版本）
//      PDF → Markdown（-o xxx.md，V2 主版本）
// usage: node pdf2md.mjs <input.pdf> [-o output.html|output.md] [--pages 1-5] [--scale N] [--no-bg]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, extname, dirname, join } from "node:path";
import { renderHtmlPositionedV2, renderMarkdownV2 } from "./mdrender_v2.mjs";

const args = process.argv.slice(2);
const pdfPath = args.find((a) => !a.startsWith("-"));
if (!pdfPath) {
  console.error("usage: node pdf2md.mjs <input.pdf> [-o output.html|output.md] [--pages 1-5] [--scale N] [--no-bg]");
  console.error("      可选参数(均可不带，用默认): --scale N(缩放,默认1) --no-bg(不要背景层) --space-ratio N --line-eps N --block-gap N --title-ratio N");
  process.exit(1);
}

let outPath = args[args.indexOf("-o") + 1];
let pages = null;
const pi = args.indexOf("--pages");
if (pi >= 0) {
  const r = args[pi + 1].split("-").map(Number);
  pages = { from: r[0] || 1, to: r[1] || 1e9 };
}

// 可配置参数
const opts = {};
const numOpts = ["scale", "space-ratio", "line-eps", "block-gap", "title-ratio"];
for (const k of numOpts) {
  const i = args.indexOf(`--${k}`);
  if (i >= 0 && args[i + 1]) opts[k.replace("-", "")] = parseFloat(args[i + 1]);
}
if (args.includes("--no-bg")) opts.bg = false;

const buf = new Uint8Array(readFileSync(pdfPath));
const t0 = Date.now();

const wantMd = outPath ? extname(outPath).toLowerCase() === ".md" : false;
if (!outPath) outPath = pdfPath.replace(/\.pdf$/i, "") + ".html";

if (wantMd) {
  let out = renderMarkdownV2(buf, { ...opts });
  if (pages) {
    const parts = out.split("\n\n---\n\n");
    out = parts.slice(pages.from - 1, pages.to).join("\n\n---\n\n");
  }
  writeFileSync(outPath, out, "utf8");
  console.log(`✅ Markdown(V2): ${basename(outPath)}（ST 主数据源，加粗/颜色/标题保留）`);
} else {
  // 字体默认外置文件：<output 同名>_fonts/*.woff（规避 Chrome CSS token too long）
  // --font-inline 才 base64 内联（小字体可用；大字体浏览器会报 css syntax error）
  const outName = basename(outPath).replace(/\.(html|htm)$/i, "");
  const res = renderHtmlPositionedV2(buf, { title: basename(pdfPath), outName, ...opts });
  const html = typeof res === "string" ? res : res.html;
  writeFileSync(outPath, html, "utf8");
  if (typeof res === "object" && res.fonts?.length) {
    const fontDir = join(dirname(outPath), `${outName}_fonts`);
    mkdirSync(fontDir, { recursive: true });
    for (const f of res.fonts) writeFileSync(join(fontDir, f.name), f.data);
    console.log(`✅ HTML(V2): ${basename(outPath)} + 字体目录 ${outName}_fonts/（${res.fonts.length} 个字体文件）`);
  } else {
    console.log(`✅ HTML(V2): ${basename(outPath)}（ST 主数据源 + Tr2 标注 + SVG 背景层）`);
  }
}

console.log(`   输出: ${basename(outPath)} | 缩放: ${opts.scale || 1} | ${Date.now() - t0}ms`);
