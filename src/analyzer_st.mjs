// analyzer_st.mjs —— V2 主数据源：StructuredText 渲染层权威提取
// 原理：onChar 提供每个可见字符的 (内容, 显示坐标, 字号, 颜色, quad)——渲染层权威，
// 天然正确位置/真实字号/完整内容（含 ToUnicode 缺失字符），天然排除页面外不可见文本。
// Device 回调只负责标注加粗（Tr2 fill+stroke 描边伪粗体，ST 拿不到渲染模式）。
import * as mupdf from "mupdf";

/** 收集页面 AcroForm widget 字段值为补充字符（mupdf toStructuredText 不展开字段文字层）。
 *  字段值按字符拆开、用 getBounds() 给坐标，source:"widget" 不参与加粗/颜色样式判定。 */
function collectWidgetChars(page) {
  const out = [];
  let widgets = [];
  try {
    const pdfPage = page instanceof mupdf.PDFPage ? page : null;
    if (!pdfPage) return out;
    widgets = pdfPage.getWidgets();
  } catch {
    return out;
  }
  for (const w of widgets) {
    let value = "";
    try { value = String(w.getValue() ?? ""); } catch { continue; }
    value = value.trim();
    if (!value) continue; // 空字段跳过
    let b = null;
    try { b = w.getBounds(); } catch { continue; }
    if (!b || b[2] <= b[0] || b[3] <= b[1]) continue;
    const [bx0, by0, bx1, by1] = b;
    const sizeEst = Math.max(1, by1 - by0);
    const chars = [...value];
    const step = chars.length > 1 ? (bx1 - bx0) / chars.length : 0;
    chars.forEach((ch, i) => {
      out.push({
        c: ch,
        x: bx0 + step * i,
        y: (by0 + by1) / 2, // 显示坐标（距顶），用字段框垂直中心
        size: sizeEst,
        color: [0, 0, 0],
        font: "",
        quad: null,
        source: "widget", // 标记来源：下游加粗/颜色检测应忽略此来源
      });
    });
  }
  return out;
}

/** 收集页面 StructuredText 全部可见字符（onChar 渲染层权威）+ widget 字段补充字符 */
export function collectStChars(buf, pageIndex) {
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const page = doc.loadPage(pageIndex);
  const [x0, y0, x1, y1] = page.getBounds();
  const st = page.toStructuredText();
  const chars = [];
  st.walk({
    onChar: (c, origin, font, size, quad, color) => {
      chars.push({
        c,
        x: origin[0],
        y: origin[1], // 显示坐标（距顶）
        size,
        color: color ? [...color] : [0, 0, 0],
        font: font?.getName?.() || "",
        quad: quad ? [...quad] : null, // 字符四角（旋转检测用）
      });
    },
  });
  st.drop?.();
  // 补充 AcroForm widget 字段值（mupdf ST 漏提取的文字层）
  try {
    const pdfDoc = mupdf.PDFDocument.openDocument(buf, "application/pdf");
    const wpage = pdfDoc.loadPage(pageIndex);
    for (const wch of collectWidgetChars(wpage)) chars.push(wch);
    wpage.drop?.();
    pdfDoc.drop?.();
  } catch {
    /* widget 提取失败时不影响主流程 */
  }
  page.drop?.();
  doc.drop?.();
  return { chars, W: x1 - x0, H: y1 - y0, bounds: [x0, y0, x1, y1] };
}

/** 收集页面 Tr2（fill+stroke 双回调 = 描边伪粗体）span——仅样式标注，位置仅作匹配参考 */
export function collectTr2Spans(buf, pageIndex) {
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const page = doc.loadPage(pageIndex);
  const dl = page.toDisplayList();
  const fillSpans = [];
  const strokeSpans = [];

  function walkText(text, cb) {
    let cur = null;
    const startSpan = (font, trm) => {
      cur = { text: "", font: font.getName(), size: trm[0], start: null, lastY: trm[5] };
    };
    text.walk({
      beginSpan(font, trm) {
        startSpan(font, trm);
      },
      showGlyph(font, trm, glyph, unicode) {
        if (!cur) startSpan(font, trm);
        if (Math.abs(trm[5] - cur.lastY) > cur.size * 1.5) {
          if (cur.text) cb(cur);
          startSpan(font, trm);
        }
        if (!cur.start) cur.start = [trm[4], trm[5]];
        if (unicode) cur.text += String.fromCodePoint(unicode);
        cur.lastY = trm[5];
      },
      endSpan() {
        if (cur && cur.text) cb(cur);
        cur = null;
      },
    });
    if (cur && cur.text) cb(cur);
  }

  const device = new mupdf.Device({
    fillText: (text) => walkText(text, (s) => fillSpans.push(s)),
    strokeText: (text, stroke) => walkText(text, (s) => {
      s.lineWidth = stroke.getLineWidth();
      strokeSpans.push(s);
    }),
  });
  dl.run(device, mupdf.Matrix.identity);
  device.close();
  dl.drop?.();
  page.drop?.();
  doc.drop?.();

  // Tr2 = 同一文本对象同时被 fill 和 stroke（按 text + 起点匹配）
  const keyOf = (s) => `${s.text}|${s.start ? s.start[0].toFixed(2) : "?"}|${s.start ? s.start[1].toFixed(2) : "?"}`;
  const strokeByKey = new Map(strokeSpans.map((s) => [keyOf(s), s]));
  return fillSpans
    .filter((s) => strokeByKey.has(keyOf(s)))
    .map((s) => ({ ...s, lineWidth: strokeByKey.get(keyOf(s)).lineWidth }));
}

/** 收集"画两遍加粗"字符（fillText 中同一字在近似位置绘制了两次）
 *  返回 Map<string, number[]>：
 *    key = `${char}|${y显示坐标距顶.toFixed(1)}|${size.toFixed(1)}`
 *    value = 命中的 x 坐标数组（每个画两遍对的中心/第一个 x）
 *  调用方匹配 ST 字符时，除了 key 匹配，还需要 ch.x 与某个命中 x 的距离 < 0.5×字号。
 *
 *  原理: 部分 PDF（如联通受理单）用"同一文字偏移 ~0.3pt 画两遍"模拟加粗效果，
 *  这种既不是 Tr2（没有 strokeText），也不是 Bold 字体族——
 *  StructuredText 会去重合并成一个字符，加粗信息就丢了。
 *
 *  判定(通用, 不写死像素):
 *    - 同一字形（同 unicode）
 *    - 同字号（同一行的字）
 *    - 中心点距离 < 0.15×字号（画两遍偏移典型 0.2~0.3pt，远小于字宽 0.5~1×字号）
 *    - x、y 都算距离（y 也要看，防止不同行同字误判）
 *    - 阈值选 0.15×字号：比画两遍偏移(≈0.03×字号)宽 5 倍余量，
 *      但远小于正常字距(≈0.5~1×字号)，不会把正常相邻的同字（如 "11""00"）误判
 */
export function collectDoubleDrawChars(buf, pageIndex) {
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const page = doc.loadPage(pageIndex);
  const [x0, y0, x1, y1] = page.getBounds();
  const pageH = y1 - y0;
  const dl = page.toDisplayList();

  // 按 (字符 + 字号) 分组，收集每个 glyph 的位置
  // key = `${char}|${size.toFixed(1)}` -> [{x, yDisp, size}, ...]
  const glyphMap = new Map();

  function walkGlyphs(text) {
    text.walk({
      beginSpan() {},
      showGlyph(font, trm, glyph, unicode) {
        if (!unicode) return;
        const c = String.fromCodePoint(unicode);
        if (c === " " || c === "\u3000") return;
        const size = trm[0];
        // trm[4]/trm[5] 是 glyph 原点 (页面坐标 y 向上)
        // 转显示坐标（y 距顶）
        const xDisp = trm[4];
        const yDisp = pageH - trm[5];
        const key = `${c}|${size.toFixed(1)}`;
        if (!glyphMap.has(key)) glyphMap.set(key, []);
        glyphMap.get(key).push({ x: xDisp, y: yDisp, size });
      },
      endSpan() {},
    });
  }

  const device = new mupdf.Device({
    fillText: (text) => walkGlyphs(text),
  });
  dl.run(device, mupdf.Matrix.identity);
  device.close();
  dl.drop?.();
  page.drop?.();
  doc.drop?.();

  // 判定: 同 key 的 glyph 中，找距离 < 0.5×字号 的配对 -> 画两遍加粗
  // 返回 Map: y/size key -> [命中的 x 坐标...]
  const result = new Map();
  for (const [key, glyphs] of glyphMap) {
    if (glyphs.length < 2) continue;
    const size = parseFloat(key.split("|")[1]);
    const tol = size * 0.15; // 容差 = 0.15×字号
    const char = key.split("|")[0];
    const hit = new Set();
    for (let i = 0; i < glyphs.length; i++) {
      if (hit.has(i)) continue;
      for (let j = i + 1; j < glyphs.length; j++) {
        if (hit.has(j)) continue;
        const dx = Math.abs(glyphs[i].x - glyphs[j].x);
        const dy = Math.abs(glyphs[i].y - glyphs[j].y);
        if (dx < tol && dy < tol) {
          hit.add(i);
          hit.add(j);
          break;
        }
      }
    }
    // 按 y 分组，把命中的 x 收集到结果
    const byY = new Map();
    for (const idx of hit) {
      const g = glyphs[idx];
      const yKey = `${char}|${g.y.toFixed(1)}|${g.size.toFixed(1)}`;
      if (!byY.has(yKey)) byY.set(yKey, []);
      byY.get(yKey).push(g.x);
    }
    for (const [yKey, xs] of byY) {
      // 同一对的两个 x 挨得很近，取第一个作为代表即可（调用方用 tol 匹配）
      result.set(yKey, xs);
    }
  }
  return result;
}
