// mdrender_v2.mjs —— V2 渲染管线（ST 主数据源，唯一主版本）
// 架构：StructuredText onChar = 位置/字号/颜色/内容的渲染层权威源；
//       Device Tr2 = 加粗标注；quad = 水印识别；svg_layer = 背景层。
// 无 V1 依赖（V1 已整体集约删除）。
import * as mupdf from "mupdf";
import { collectStChars, collectTr2Spans, collectDoubleDrawChars } from "./analyzer_st.mjs";
import { collectSvg, renderPageToPng } from "./svg_layer.mjs";
import { extractEmbeddedFonts, fontFamilyFor, buildFontFaceCss } from "./font_embed.mjs";

const DEFAULTS = {
  lineEps: 0.55,        // 行聚类容差（×字号）
  blockGap: 1.35,       // 块间距阈值（×字号）
  titleRatio: 1.15,     // 标题判定（×正文基准字号）
  spaceRatio: 0.35,     // 段内插空格阈值（em）
  blackThreshold: 12,   // 黑色判定（RGB 通道值）
  scale: 1,             // 输出缩放
  bg: true,             // SVG 背景层
  embedFonts: true,     // 嵌入 PDF 字体（@font-face）：浏览器 fallback 字宽 ≠ PDF 嵌入字体 → 溢出
};

function mergeOpts(opts = {}) {
  return { ...DEFAULTS, ...opts };
}

const DEFAULTS_V2 = { visibleInkRatio: 0.03 }; // 兼容占位（无实际用途）

function rgbToHex(rgb, blackThreshold) {
  if (!rgb || rgb.length < 3) return null;
  const [r, g, b] = rgb.map((v) => Math.round(v * 255));
  if (r <= blackThreshold && g <= blackThreshold && b <= blackThreshold) return null; // 黑 → 不加色
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 页面排版 CSS：每页独立块（居中 + 间距 + 阴影）；页码标签在 page 内左下角 */
const PAGE_CSS = `body{background:#eceef0;margin:0;padding:16px 0}
.page{margin:0 auto 24px;box-shadow:0 2px 8px rgba(0,0,0,.18)}
.pageno-tag{position:absolute;bottom:4px;left:8px;font-size:10px;color:#9aa0a6;user-select:none;z-index:2}`;

/** 水印识别（复用 V1 方案）：quad 上边斜率 ≠0 = 旋转字；同内容旋转字重复 ≥3 = 水印字集 */
function detectWatermark(chars) {
  const rotCount = new Map(); // 内容 → 出现次数（旋转字）
  const rotSamples = new Map(); // 内容 → 样本（size/color）
  for (const ch of chars) {
    if (!ch.quad) continue;
    const [p0x, p0y, p1x, p1y] = ch.quad;
    const dx = Math.abs(p1x - p0x);
    const dy = Math.abs(p1y - p0y);
    if (dx < 0.1) continue;
    const slope = dy / dx;
    if (slope > 0.15) {
      rotCount.set(ch.c, (rotCount.get(ch.c) || 0) + 1);
      if (!rotSamples.has(ch.c)) rotSamples.set(ch.c, { size: ch.size, color: ch.color });
    }
  }
  const wmChars = new Set([...rotCount.entries()].filter(([, n]) => n >= 3).map(([c]) => c));
  return { wmChars, rotSamples };
}

/**
 * V2 渲染：ST 字符 → 行聚类 → Tr2 加粗标注 → 段合并 → 绝对定位 span。
 * 返回完整 HTML（含 SVG 背景层 + 页码标注）。
 */
export function renderHtmlPositionedV2(buf, opts = {}) {
  const cfg = mergeOpts(opts);
  const { scale = 1, bgMode = "svg" } = opts;
  // 分页渲染：opts.pages={from,to}（0-based, 含端点）仅渲染指定页范围，
  // 用于大 PDF 分批绕过 mupdf WASM 堆内存上限；默认全量（向后兼容）。
  const { from = 0, to = Infinity } = opts.pages || {};
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const pageCount = doc.countPages();
  const pagesHtml = [];
  const lastPage = Math.min(to, pageCount - 1); // 真实末页（标签用）

  // 嵌入字体提取（@font-face）：解决浏览器 fallback 字宽与 PDF 嵌入字体不同导致的溢出
  // 默认外置字体文件（<output>_fonts/*.woff）——base64 内联会超 Chrome CSS token 上限（token too long）
  let fontFaceCss = "";
  let embeddedFonts = new Map();
  const fontsOut = [];
  const fontRel = cfg.fontRelPath || `${cfg.outName || "out"}_fonts/`;
  if (cfg.embedFonts) {
    try {
      embeddedFonts = extractEmbeddedFonts(buf);
      fontFaceCss = cfg.fontInline ? buildFontFaceCss(embeddedFonts) : buildFontFaceCss(embeddedFonts, fontRel, fontsOut);
    } catch { fontFaceCss = ""; }
  }

  for (let p = from; p <= lastPage; p++) {
    const { chars, W, H, bounds } = collectStChars(buf, p);
    const [bx0, by0] = bounds;
    if (W <= 0 || H <= 0) continue;

    // 1) 水印识别（旋转字 + 重复）
    const { wmChars, rotSamples } = detectWatermark(chars);
    const isRot = (ch) => {
      if (!ch.quad) return false;
      const dx = Math.abs(ch.quad[2] - ch.quad[0]);
      const dy = Math.abs(ch.quad[3] - ch.quad[1]);
      return dx > 0.1 && dy / dx > 0.15;
    };
    // 过滤水印字：旋转且内容在水印字集（≥3 次重复）→ 不渲染（保留真实内容）
    const kept = chars.filter((ch) => !(isRot(ch) && wmChars.has(ch.c)));

    // 加粗标注: 1) Tr2 描边伪粗体 (fill+stroke)  2) 画两遍加粗 (同位置重复绘制)
    let tr2Spans = [];
    let ddChars = new Set();
    try {
      tr2Spans = collectTr2Spans(buf, p);
    } catch { /* 标注失败不影响渲染 */ }
    try {
      ddChars = collectDoubleDrawChars(buf, p);
    } catch { /* 标注失败不影响渲染 */ }
    const boldChars = new Map(); // char → lineWidth
    if (tr2Spans.length || ddChars.size) {
      // 行聚类（用于文本匹配）
      const lines = [];
      for (const ch of kept) {
        let l = null;
        for (const L of lines) if (Math.abs(L.y - ch.y) < 2) { l = L; break; }
        if (!l) { l = { y: ch.y, chars: [] }; lines.push(l); }
        l.chars.push(ch);
      }
      for (const l of lines) l.chars.sort((a, b) => a.x - b.x);
      // 1) Tr2 span 级匹配 -> 标字符
      if (tr2Spans.length) {
        const lineIdx = lines.map((line) => {
          const nz = line.chars.filter((c) => c.c !== " " && c.c !== "\u3000");
          return { nz, text: nz.map((c) => c.c).join("") };
        });
        for (const sp of tr2Spans) {
          const t = (sp.text || "").replace(/[\s\u3000]/g, "");
          if (t.length < 2) continue;
          let best = null, bestDist = Infinity;
          for (const li of lineIdx) {
            let idx = li.text.indexOf(t);
            while (idx >= 0) {
              const firstCh = li.nz[idx];
              const dx = firstCh ? Math.abs(firstCh.x - sp.start[0]) : Infinity;
              const dist = dx / (sp.size || 10);
              if (dist < bestDist) {
                bestDist = dist;
                best = { li, idx };
              }
              idx = li.text.indexOf(t, idx + 1);
            }
          }
          if (!best) continue;
          const lw = sp.lineWidth || 0.36;
          for (let k = best.idx; k < best.idx + t.length; k++) {
            if (best.li.nz[k]) {
              const existing = boldChars.get(best.li.nz[k]) || 0;
              boldChars.set(best.li.nz[k], Math.max(existing, lw));
            }
          }
        }
      }
      // 2) 画两遍加粗: 字符级 (同字形 + 近似位置 = 重叠绘制) -> 标字符
      //    判定: x 和 y 距离都 < 0.5×字号 (字体重叠度 > 50%)
      //    线宽取 0.3pt (典型画两遍偏移量模拟描边效果)
      if (ddChars.size > 0) {
        for (const ch of kept) {
          if (!ch.c || ch.c === " " || ch.c === "\u3000") continue;
          const key = `${ch.c}|${ch.y.toFixed(1)}|${ch.size.toFixed(1)}`;
          const ddxs = ddChars.get(key);
          if (!ddxs || !ddxs.length) continue;
          // 找最近的命中 x, 距离 < 0.15×字号 才算
          const tol = ch.size * 0.15;
          let minDx = Infinity;
          for (const dx of ddxs) {
            const d = Math.abs(dx - ch.x);
            if (d < minDx) minDx = d;
          }
          if (minDx < tol) {
            const existing = boldChars.get(ch) || 0;
            boldChars.set(ch, Math.max(existing, 0.3));
          }
        }
      }
      }

      // 3) 行聚类 + 行内排序（保留空白字符）
    const lines = [];
    for (const ch of kept) {
      let l = null;
      for (const L of lines) if (Math.abs(L.y - ch.y) < 2) { l = L; break; }
      if (!l) { l = { y: ch.y, chars: [] }; lines.push(l); }
      l.chars.push(ch);
    }
    for (const l of lines) l.chars.sort((a, b) => a.x - b.x);

    // 4) 段合并（同 bold/color/字号/字体 + 相邻），输出 span
    const spansHtml = [];
    for (const line of lines) {
      let seg = null;
      const flush = () => {
        if (!seg || !seg.text) return;
        const left = (seg.x - bx0) * scale;
        if (left < -10 || left > W * scale + 10) return;
        const top = (seg.y - seg.size * 0.85) * scale; // 基线补偿（与 V1 一致）
        if (top < -10 || top > H * scale + 10) return;
        const style = [
          "position:absolute",
          `left:${left.toFixed(2)}px`,
          `top:${top.toFixed(2)}px`,
          `font-size:${(seg.size * scale).toFixed(2)}px`,
          `line-height:${(seg.size * scale * 1.18).toFixed(2)}px`,
          "white-space:pre",
        ];
        // 字体族：嵌入字体用原名（@font-face），Type3/未嵌入用系统近似
        const ff = fontFamilyFor(seg.font, embeddedFonts);
        if (ff) style.push(`font-family:${ff}`);
        // ⚠️ 加粗不能用 font-weight:800：浏览器合成粗体会让字形变宽膨胀 ~13%
        // （实测 "199元" 常规 25.95px → 加粗 29.4px 溢出压住 "，包含"）。
        // PDF 原文加粗是 Tr2 描边（0.36pt 线宽，视觉加粗仅 ~0.7pt）→ 用 -webkit-text-stroke 模拟：
        // 描边不参与布局宽度（不压字），宽度膨胀 = 线宽×2 ≈ PDF 的 Tr2 效果。
        if (seg.bold && seg.lw) {
          style.push(`-webkit-text-stroke:${(seg.lw * scale).toFixed(2)}px`);
          style.push("font-weight:500"); // 轻量加粗辅助（不显著改变字宽）
        }
        const color = rgbToHex(seg.color, cfg.blackThreshold);
        if (color) style.push(`color:${color}`);
        spansHtml.push(`<span style="${style.join(";")}">${escapeHtml(seg.text)}</span>`);
        seg = null;
      };
      for (const ch of line.chars) {
        // 跳过空白字符：ST 空格 origin x 与相邻字符相同（不占 advance），独立输出会与正文重叠
        // （V1 clusterLines 过滤纯空白 span；V2 用 x 间隙插空格代替，空白不建 seg）
        if (ch.c === " " || ch.c === "\u3000") continue;
        // 画两遍字符合并去重：同一行内相邻两个相同字符、x 距离 < 0.15×字号
        // → 说明是"画两遍加粗" mupdf ST 没去重的重复字符，跳过第二个
        //   （正常汉字间距 ≈ 1×字号，数字间距 ≈ 0.5×字号，画两遍偏移 ≈ 0.03×字号）
        const prevX = seg ? (seg.lastX ?? seg.x) : null;
        if (seg && seg.text && ch.c === seg.text[seg.text.length - 1] && prevX !== null) {
          const gap = ch.x - prevX;
          if (gap > 0 && gap < ch.size * 0.15) continue;
        }
        const lw = boldChars.get(ch);
        const bold = !!lw;
        const color = ch.color;
        const key = `${bold}|${color ? color.map((v) => v.toFixed(2)).join(",") : ""}|${ch.size.toFixed(2)}|${ch.font}|${lw || ""}`;
        if (!seg) {
          seg = { text: ch.c, x: ch.x, y: ch.y, size: ch.size, color, bold, font: ch.font, lw, key };
        } else if (seg.key === key && Math.abs(ch.y - seg.y) < 1) {
          // 同样式连续字符合并；间隙处理（字符级，汉字正常间距≈1.0×字号）：
          //   >2×字号 → 切新段(跨文本对象/跨列)（跨列/跨文本对象，对应 V1 splitLineToBlocks 的 em 切块）
          //   >1.15×字号 → 插空格（真实空白，对应 V1 的 spaceRatio）
          const prevX = seg.lastX ?? seg.x;
          const gap = ch.x - prevX;
          if (gap > ch.size * 2) {
            flush();
            seg = { text: ch.c, x: ch.x, y: ch.y, size: ch.size, color, bold, font: ch.font, lw, key, lastX: ch.x };
            continue;
          }
          if (gap > ch.size * 1.15) seg.text += " ";
          seg.text += ch.c;
          seg.lastX = ch.x;
        } else {
          flush();
          seg = { text: ch.c, x: ch.x, y: ch.y, size: ch.size, color, bold, font: ch.font, lw, key, lastX: ch.x };
        }
      }
      flush();
    }

    // 5) 背景层（SVG：表格线/印章/图片；与 V1 相同）
    let bgHtml = "";
    if (cfg.bg && bgMode === "svg") {
      try {
        const svgParts = collectSvg(buf, p, W, H);
        bgHtml = `<svg width="${(W * scale).toFixed(2)}" height="${(H * scale).toFixed(2)}" viewBox="0 0 ${W} ${H}" style="position:absolute;left:0;top:0;width:100%;height:100%">${svgParts.paths}${svgParts.images}</svg>`;
      } catch { bgHtml = ""; }
    } else if (cfg.bg && bgMode === "png") {
      try {
        const bg = renderPageToPng(buf, p, scale);
        bgHtml = `<img src="${bg.dataUrl}" alt="" style="position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none">`;
      } catch { bgHtml = ""; }
    }

    pagesHtml.push(
      `<div class="page" data-pageno="${p + 1}" style="position:relative;width:${(W * scale).toFixed(2)}px;height:${(H * scale).toFixed(2)}px;background:#fff">` +
        `<span class="pageno-tag">第 ${p + 1} 页 / 共 ${pageCount} 页</span>` +
        bgHtml + spansHtml.join("") + `</div>`
    );
  }
  doc.drop?.();
  const styleTag = fontFaceCss ? `<style>${fontFaceCss}</style>` : "";
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>PDF</title><style>${PAGE_CSS}</style>${styleTag}</head><body>${pagesHtml.join("\n")}</body></html>`;
  // 固定返回 { html, fonts } 对象（无嵌入字体时 fonts=[]），统一契约。
  // 字体提取逻辑见上方 extractEmbeddedFonts(buf)，此处仅包装，不影响字体/坐标/位置推理。
  return { html, fonts: fontsOut };
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ================= V2 Markdown 生成（ST 主数据源） =================

/** 收集页面 ST 字符 + 水印过滤 + Tr2 加粗标注（HTML/MD 共用） */
function collectPageSegs(buf, p) {
  const { chars } = collectStChars(buf, p);
  const { wmChars } = detectWatermark(chars);
  const isRot = (ch) => {
    if (!ch.quad) return false;
    const dx = Math.abs(ch.quad[2] - ch.quad[0]);
    const dy = Math.abs(ch.quad[3] - ch.quad[1]);
    return dx > 0.1 && dy / dx > 0.15;
  };
  const kept = chars.filter((ch) => !(isRot(ch) && wmChars.has(ch.c)));

  // Tr2 加粗标注（fill+stroke 描边伪粗体）+ 画两遍加粗（同位置重复绘制模拟粗体）
  const boldChars = new Map();
  try {
    const tr2Spans = collectTr2Spans(buf, p);
    const ddChars = collectDoubleDrawChars(buf, p);
    if (tr2Spans.length || ddChars.size) {
      const lines = [];
      for (const ch of kept) {
        let l = null;
        for (const L of lines) if (Math.abs(L.y - ch.y) < 2) { l = L; break; }
        if (!l) { l = { y: ch.y, chars: [] }; lines.push(l); }
        l.chars.push(ch);
      }
      for (const l of lines) l.chars.sort((a, b) => a.x - b.x);
      const lineIdx = lines.map((line) => {
        const nz = line.chars.filter((c) => c.c !== " " && c.c !== "\u3000");
        return { nz, text: nz.map((c) => c.c).join("") };
      });
      // 1) Tr2 span 级匹配 -> 标字符
      for (const sp of tr2Spans) {
        const t = (sp.text || "").replace(/[\s\u3000]/g, "");
        if (t.length < 2) continue;
        let best = null, bestDist = Infinity;
        for (const li of lineIdx) {
          let idx = li.text.indexOf(t);
          while (idx >= 0) {
            const firstCh = li.nz[idx];
            const dx = firstCh ? Math.abs(firstCh.x - sp.start[0]) : Infinity;
            const dist = dx / (sp.size || 10);
            if (dist < bestDist) { bestDist = dist; best = { li, idx }; }
            idx = li.text.indexOf(t, idx + 1);
          }
        }
        if (!best) continue;
        const lw = sp.lineWidth || 0.36;
        for (let k = best.idx; k < best.idx + t.length; k++) {
          if (best.li.nz[k]) {
            const existing = boldChars.get(best.li.nz[k]) || 0;
            boldChars.set(best.li.nz[k], Math.max(existing, lw));
          }
        }
      }
      // 2) 画两遍加粗: 字符级匹配 (同字形 + 近似位置 = 重叠绘制) -> 标字符
      //    判定: x 和 y 距离都 < 0.5×字号 (字体重叠度 > 50%)
      //    线宽取 0.3pt (典型画两遍偏移量模拟描边效果)
      if (ddChars.size > 0) {
        for (const ch of kept) {
          if (!ch.c || ch.c === " " || ch.c === "\u3000") continue;
          const key = `${ch.c}|${ch.y.toFixed(1)}|${ch.size.toFixed(1)}`;
          const ddxs = ddChars.get(key);
          if (!ddxs || !ddxs.length) continue;
          const tol = ch.size * 0.15;
          let minDx = Infinity;
          for (const dx of ddxs) {
            const d = Math.abs(dx - ch.x);
            if (d < minDx) minDx = d;
          }
          if (minDx < tol) {
            const existing = boldChars.get(ch) || 0;
            boldChars.set(ch, Math.max(existing, 0.3));
          }
        }
      }
    }
  } catch { /* 标注失败不影响 */ }

  return { chars: kept, boldChars };
}

/** 页面 → 行列表（行内段合并：bold/color/size） */
function pageToMdLines(buf, p) {
  const { chars, boldChars } = collectPageSegs(buf, p);
  // 行聚类
  const lines = [];
  for (const ch of chars) {
    if (ch.c === " " || ch.c === "\u3000") continue;
    let l = null;
    for (const L of lines) if (Math.abs(L.y - ch.y) < 2) { l = L; break; }
    if (!l) { l = { y: ch.y, size: ch.size, x0: ch.x, chars: [] }; lines.push(l); }
    l.chars.push(ch);
  }
  for (const l of lines) l.chars.sort((a, b) => a.x - b.x);
  // 段合并（同 bold/color/size）
  const out = [];
  for (const line of lines) {
    const segs = [];
    let seg = null;
    for (const ch of line.chars) {
      // 画两遍字符合并去重：相邻同字、x 距离 < 0.15×字号 → 跳过重复
      if (seg && seg.text && ch.c === seg.text[seg.text.length - 1]) {
        const gap = ch.x - (seg.lastX ?? seg.x);
        if (gap > 0 && gap < ch.size * 0.15) continue;
      }
      const lw = boldChars.get(ch);
      const color = ch.color;
      const key = `${!!lw}|${color ? color.map((v) => v.toFixed(2)).join(",") : ""}|${ch.size.toFixed(2)}`;
      if (!seg || seg.key !== key) {
        if (seg) segs.push(seg);
        seg = { text: ch.c, x: ch.x, bold: !!lw, lw, color, size: ch.size, key };
      } else {
        const gap = ch.x - (seg.lastX ?? seg.x);
        if (gap > ch.size * 1.15) seg.text += " ";
        seg.text += ch.c;
      }
      seg.lastX = ch.x;
    }
    if (seg) segs.push(seg);
    if (segs.length) out.push({ y: line.y, size: line.size, x0: line.x0, segs });
  }
  out.sort((a, b) => a.y - b.y);
  return out;
}

/** 填充色 → CSS hex（纯黑返回 null） */
function mdColorKey(color, cfg) {
  if (!color || color.length < 3) return null;
  const [r, g, b] = color.map((v) => Math.round(v * 255));
  if (r <= cfg.blackThreshold && g <= cfg.blackThreshold && b <= cfg.blackThreshold) return null;
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** 行 → markdown 文本（**加粗** + <span>颜色</span>） */
function mdLineToText(line, cfg) {
  let out = "";
  for (let i = 0; i < line.segs.length; i++) {
    const seg = line.segs[i];
    let t = seg.text.trim();
    if (!t) continue;
    const color = mdColorKey(seg.color, cfg);
    // 段间空格：x 间隙 > 0.35em
    if (i > 0) {
      const prevX = line.segs[i - 1].lastX ?? line.segs[i - 1].x;
      if (seg.x - prevX > seg.size * cfg.spaceRatio && !out.endsWith(" ")) out += " ";
    }
    if (color) {
      t = seg.bold ? `<strong>${t}</strong>` : t;
      t = `<span style="color:${color}">${t}</span>`;
    } else if (seg.bold) {
      t = `**${t}**`;
    }
    out += t;
  }
  return out.trim();
}

/**
 * V2 Markdown 生成：ST 主源 → 行 → 块（字号跳变/行距/缩进）→ 标题/段落。
 * 与 V1 pdfToMarkdown 结构一致（页间 --- 分隔、标题 #、加粗 **、彩色 span）。
 */
export function renderMarkdownV2(buf, opts = {}) {
  const cfg = mergeOpts(opts);
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const pageCount = doc.countPages();
  const parts = [];

  for (let p = 0; p < pageCount; p++) {
    const lines = pageToMdLines(buf, p);
    if (!lines.length) continue;

    // 正文基准字号（众数）
    const counts = new Map();
    for (const l of lines) {
      const k = Math.round(l.size * 2) / 2;
      counts.set(k, (counts.get(k) || 0) + l.segs.reduce((a, s) => a + s.text.length, 0));
    }
    let baseSize = 9, bestN = -1;
    for (const [k, n] of counts) {
      if (n > bestN) { bestN = n; baseSize = k; }
    }

    // 块聚类（同 V1：字号跳变 / 行距过大 / 缩进）
    const blocks = [];
    let cur = null;
    for (const line of lines) {
      if (!cur) { cur = { lines: [line], size: line.size }; continue; }
      const prev = cur.lines[cur.lines.length - 1];
      const prevSize = prev.size;
      const gap = line.y - prev.y; // 行距（基线差）
      const sizeJump = Math.abs(line.size - prevSize) > prevSize * 0.5;
      const bigGap = gap > Math.max(prevSize * cfg.blockGap, prevSize + prevSize * 0.3);
      const indent = line.x0 - prev.x0 > prevSize * 2.5;
      if (sizeJump || bigGap || indent) {
        blocks.push(cur);
        cur = { lines: [line], size: line.size };
      } else {
        cur.lines.push(line);
      }
    }
    if (cur) blocks.push(cur);

    // 块 → md
    const blockTexts = [];
    for (const b of blocks) {
      const text = b.lines.map((l) => mdLineToText(l, cfg)).join("\n");
      if (!text.trim()) continue;
      if (b.size > baseSize * cfg.titleRatio && b.size > baseSize + baseSize * 0.12) {
        const lv = b.size / baseSize >= 1.9 ? 1 : 2;
        blockTexts.push(`${"#".repeat(lv)} ${text}`);
      } else {
        blockTexts.push(text);
      }
    }
    if (blockTexts.length) parts.push(blockTexts.join("\n\n"));
  }
  doc.drop?.();
  return parts.join("\n\n---\n\n");
}
