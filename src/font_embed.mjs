// font_embed.mjs —— 嵌入字体提取（@font-face）+ 字体族映射
// 背景：浏览器渲染 HTML 时用 fallback 字体，字宽与 PDF 嵌入字体不同 → 文本向右"膨胀"溢出，
// 加粗（font-weight:800）更明显 → 粗字盖住相邻非粗字（"加粗覆盖非加粗"）。
// 解法（pdf2htmlEX 同款）：提取 PDF 嵌入字体（TrueType/OpenType）→ base64 @font-face 嵌入，
// 字宽与 PDF 完全一致。Type3 字体（PD4MLSimHei）无法嵌入 → 字体族映射近似（SimHei 黑体）。
import * as mupdf from "mupdf";

function resolve(x) {
  try { return x && !x.isNull() ? x.resolve() : null; } catch { return x; }
}
function toBytes(data) {
  try { return new Uint8Array(data); } catch { return null; }
}

/** 遍历文档全部页面的嵌入字体，提取 FontFile2/3 流 */
export function extractEmbeddedFonts(buf) {
  const fonts = new Map(); // baseFont → {name, data, type}
  try {
    const doc = mupdf.Document.openDocument(buf, "application/pdf");
    const pdfDoc = doc.asPDF();
    const seen = new Set();

    function collectFont(font) {
      if (!font || font.isNull()) return;
      try {
        const key = font.toString(true);
        if (seen.has(key)) return;
        seen.add(key);
        const f = resolve(font);
        const bf = f.get("BaseFont")?.resolve();
        const baseFont = bf && !bf.isNull() ? bf.asName() : null;
        const descs = f.get("DescendantFonts");
        if (descs && !descs.isNull()) descs.forEach((d) => collectFont(d));
        const fd = f.get("FontDescriptor")?.resolve();
        if (fd && !fd.isNull() && baseFont && !fonts.has(baseFont)) {
          for (const ffKey of ["FontFile2", "FontFile3", "FontFile"]) {
            const ff = f.get("FontDescriptor", ffKey);
            if (ff && !ff.isNull() && ff.isStream()) {
              const data = toBytes(ff.readStream());
              if (data && data.length > 100) {
                fonts.set(baseFont, { name: baseFont, data, type: ffKey });
              }
              break;
            }
          }
        }
      } catch { /* 跳过解析失败的字体 */ }
    }

    for (let p = 0; p < doc.countPages(); p++) {
      try {
        const page = pdfDoc.loadPage(p);
        const obj = resolve(page.getObject());
        const res = resolve(obj?.get("Resources"));
        const fDict = res ? resolve(res.get("Font")) : null;
        if (fDict) fDict.forEach((f) => collectFont(f));
        page.drop?.();
      } catch { /* 单页失败跳过 */ }
    }
    doc.drop?.();
  } catch { /* 提取失败返回空 */ }
  return fonts;
}

/** 字体名 → CSS 字体族映射（Type3/不可嵌入字体的近似 + 嵌入字体原名）
 *  ⚠️ 返回值最终进入 HTML style 属性（双引号包裹），字体名必须用单引号，
 *     双引号会提前关闭 style 属性 → 非法 HTML（曾踩坑：font-family:"SimSun" 截断样式） */
export function fontFamilyFor(fontName, embedded) {
  if (!fontName) return "";
  if (embedded && embedded.has(fontName)) return `'${fontName}'`;
  const n = fontName.toLowerCase();
  if (n.includes("pd4mlsimhei") || n.includes("simhei") || n.includes("heiti")) return "SimHei, 'Heiti SC', 'Microsoft YaHei', sans-serif";
  if (n.includes("simsun") || n.includes("songti") || n.includes("stsong")) return "SimSun, 'Songti SC', serif";
  if (n.includes("yahei") || n.includes("microsoft")) return "'Microsoft YaHei', sans-serif";
  if (n.includes("kaiti")) return "KaiTi, 'Kaiti SC', serif";
  return "";
}

/** 生成 @font-face CSS
 * basePath 为空 → base64 内联（浏览器版直出单文件；⚠️ 大字体可能超 Chrome CSS token 上限）
 * basePath 非空 → url(basePath + name) 引用外部字体文件（CLI 默认，规避 token too long）
 * fontsOut（可选数组）→ 收集字体数据供调用方落盘
 * maxInlineBytes → 内联模式下，单字体超过该字节数则跳过（Chrome data: URL token 过长会报 css syntax error） */
export function buildFontFaceCss(fonts, basePath = "", fontsOut = null, maxInlineBytes = 512 * 1024) {
  let css = "";
  const toB64 = (data) => {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < data.length; i += CHUNK) {
      bin += String.fromCharCode(...data.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  };
  for (const f of fonts.values()) {
    try {
      const mime = f.type === "FontFile3" ? "font/opentype" : "font/ttf";
      if (basePath) {
        const fname = encodeURIComponent(f.name.replace(/[^A-Za-z0-9+_\-. ]/g, "_")) + ".woff";
        if (fontsOut) fontsOut.push({ name: fname, data: f.data, mime });
        css += `@font-face{font-family:"${f.name}";src:url(${basePath}${fname}) format("truetype");font-display:swap;}\n`;
      } else {
        if (f.data.length > maxInlineBytes) continue; // 超限字体跳过内联（fallback 字体族接管）
        const b64 = toB64(f.data);
        css += `@font-face{font-family:"${f.name}";src:url(data:${mime};base64,${b64}) format("truetype");font-display:swap;}\n`;
      }
    } catch { /* 单个字体失败跳过 */ }
  }
  return css;
}
