// analyzer_st.mjs —— V2 主数据源：StructuredText 渲染层权威提取
// 原理：onChar 提供每个可见字符的 (内容, 显示坐标, 字号, 颜色, quad)——渲染层权威，
// 天然正确位置/真实字号/完整内容（含 ToUnicode 缺失字符），天然排除页面外不可见文本。
// Device 回调只负责标注加粗（Tr2 fill+stroke 描边伪粗体，ST 拿不到渲染模式）。
import * as mupdf from "mupdf";

/** 收集页面 StructuredText 全部可见字符（onChar 渲染层权威） */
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
