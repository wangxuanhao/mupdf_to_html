// svg_layer.mjs —— SVG 矢量背景层 + PNG 渲染（V2 集约后独立模块）
// 能力：表格线/边框/色块（fillPath/strokePath）、印章/图片（fillImage，SMask 真透明 RGBA）、
//       PNG 渲染（renderPageToPng，alpha=false 不透明白底）。
// 从原 V1 mdrender.mjs/analyzer.mjs 搬移，V2 独占，无 V1 依赖。
import * as mupdf from "mupdf";

/**
 * 收集页面的非文本图形（path/图片）为 SVG 片段；文本回调忽略（文本层负责）。
 * 输出放入 `<g transform="translate(0 H) scale(1 -1)">`，path 直接用页面坐标（y 向上）。
 */
export function collectSvg(buf, pageIndex, W, H) {
  const paths = []; // path 手动应用 ctm 后即显示坐标（y 距顶，与 fillImage 一致）→ 直接输出
  const images = [];
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const page = doc.loadPage(pageIndex);
  const dl = page.toDisplayList();

  const device = new mupdf.Device({
    fillPath: (path, evenOdd, ctm, colorspace, color, alpha) => {
      const d = pathToD(path, ctm);
      if (!d) return;
      const fill = colorToCss(color);
      if (!fill || fill === "none") return;
      const el = `<path d="${d}" fill="${fill}" fill-rule="${evenOdd ? "evenodd" : "nonzero"}"${alpha < 1 ? ` opacity="${+alpha.toFixed(3)}"` : ""}/>`;
      paths.push(el);
    },
    strokePath: (path, stroke, ctm, colorspace, color, alpha) => {
      const d = pathToD(path, ctm);
      if (!d) return;
      const sw = stroke.getLineWidth();
      if (!(sw > 0) || sw > 200) return; // 过粗线跳过（异常值）
      const sc = colorToCss(color);
      if (!sc || sc === "none") return;
      let attrs = `stroke="${sc}" stroke-width="${sw.toFixed(2)}"`;
      // 虚线（PDF dash pattern → SVG stroke-dasharray）
      try {
        const dashes = stroke.getDashes();
        if (dashes && dashes.length) {
          attrs += ` stroke-dasharray="${dashes.map((v) => +v.toFixed(2)).join(",")}"`;
          const phase = stroke.getDashPhase();
          if (phase > 0) attrs += ` stroke-dashoffset="${+phase.toFixed(2)}"`;
        }
        // 线帽/线接（PDF line cap/join → SVG）
        const cap = stroke.getLineCap();
        if (cap === 1) attrs += ' stroke-linecap="round"';
        else if (cap === 2) attrs += ' stroke-linecap="square"';
        const join = stroke.getLineJoin();
        if (join === 1) attrs += ' stroke-linejoin="round"';
        else if (join === 2) attrs += ' stroke-linejoin="bevel"';
      } catch {
        /* 可选属性失败忽略 */
      }
      const el = `<path d="${d}" fill="none" ${attrs}${alpha < 1 ? ` opacity="${+alpha.toFixed(3)}"` : ""}/>`;
      paths.push(el);
    },
    fillImage: (image, ctm, colorspace, color, alpha) => {
      try {
        const pm = image.toPixmap();
        let png = null;
        // SMask → 真透明（alpha 通道）：SMask 亮度直接作为 RGBA 的 A 通道（白=不透明，黑=透明）。
        // 替代"白底合成"——白底会让透明背景的水印图/印章变成不透明白色块，遮挡下方正文。
        const mask = image.getMask();
        if (mask) {
          const mpm = mask.toPixmap();
          const mpix = mpm.getPixels();
          const pix = pm.getPixels();
          const w = pm.getWidth(), h = pm.getHeight();
          const n = pm.getNumberOfComponents();
          const s = pm.getStride(), ms = mpm.getStride();
          const mw = mpm.getWidth(), mh = mpm.getHeight();
          const rgba = new mupdf.Pixmap(pm.getColorSpace(), { x0: 0, y0: 0, x1: w, y1: h }, true);
          rgba.clear(0);
          const rpix = rgba.getPixels();
          const rs = rgba.getStride();
          for (let y = 0; y < h; y++) {
            const my = Math.min(y, mh - 1);
            for (let x = 0; x < w; x++) {
              const mx = Math.min(x, mw - 1);
              const a = mpix[my * ms + mx]; // SMask 亮度 0-255
              const p = y * s + x * n;
              const r = y * rs + x * 4;
              rpix[r] = pix[p];
              rpix[r + 1] = n > 1 ? pix[p + 1] : pix[p];
              rpix[r + 2] = n > 2 ? pix[p + 2] : pix[p];
              rpix[r + 3] = a; // alpha = SMask 亮度
            }
          }
          png = rgba.asPNG();
          rgba.drop?.();
          mpm.drop?.();
        } else {
          png = pm.asPNG();
        }
        pm.drop?.();
        const b64 = bytesToBase64(png);
        // MuPDF image ctm 是"图像 1x1 单位"矩阵：变换 (0,0),(1,0),(0,1),(1,1) 得页面 bbox
        const [a, b, c, d, e, f] = ctm;
        const xs = [e, a + e, c + e, a + c + e];
        const ys = [f, b + f, d + f, b + d + f];
        const x0 = Math.min(...xs), x1 = Math.max(...xs);
        const y0 = Math.min(...ys), y1 = Math.max(...ys);
        const w = x1 - x0, h = y1 - y0;
        if (!(w > 0.5 && h > 0.5) || w > W * 3 || h > H * 3) return; // 越界跳过
        // 注意：fillImage 的 ctm 是"设备/显示坐标"（y 向下，距页面顶部），
        // 与文本 walk 的 trm（页面坐标 y 向上）语义不同！实测 ctm y 直接 = 距顶像素。
        // 因此 SVG y 直接用 y0（显示坐标），不要再做 H - y 翻转（否则上下颠倒）。
        images.push(`<image href="data:image/png;base64,${b64}" x="${x0.toFixed(2)}" y="${y0.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}"${alpha < 1 ? ` opacity="${+alpha.toFixed(3)}"` : ""}/>`);
      } catch {
        /* 图片转码失败跳过 */
      }
    },
    fillImageMask: () => { /* 掩码图跳过（复杂） */ },
    fillShade: () => { /* 渐变填充跳过 */ },
    fillText: () => {},   // 文本由文本层负责
    strokeText: () => {},
    ignoreText: () => {},
  });

  dl.run(device, mupdf.Matrix.identity);
  device.close();
  dl.drop?.();
  page.drop?.();
  doc.drop?.();

  // path 手动应用 ctm 后即显示坐标（y 距顶）→ 直接输出（无需翻转 group）
  return {
    paths: paths.join(""),
    images: images.join(""),
  };
}

/** 渲染页面为 PNG（数据 URL）；alpha=false 不透明白底（alpha=true 会透明黑图） */
export function renderPageToPng(buf, pageIndex, scale = 1.5) {
  const doc = mupdf.Document.openDocument(buf, "application/pdf");
  const page = doc.loadPage(pageIndex);
  const bounds = page.getBounds();
  const matrix = mupdf.Matrix.scale(scale, scale);
  // alpha=false：不透明白底。alpha=true 时 RGB 存内容但 alpha 全 0 → 透明黑图（页面显示为空白）
  const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false);
  const png = pixmap.asPNG(); // Uint8Array
  pixmap.drop?.();
  page.drop?.();
  doc.drop?.();
  const base64 = bytesToBase64(png);
  return {
    width: Math.round(bounds[2] * scale),
    height: Math.round(bounds[3] * scale),
    dataUrl: `data:image/png;base64,${base64}`,
  };
}

/** Path + ctm → SVG path d（手动应用 ctm；Device 回调的 path 是 packed 格式，path.transform 不可用）
 *  ctm[3]（d）决定变换后坐标语义：d>=0 → 页面坐标（y 向上，需翻转）；d<0 → 显示坐标（y 距顶，不翻转）
 */
function pathToD(path, ctm) {
  const [a, b, c, d2, e, f] = ctm || [1, 0, 0, 1, 0, 0];
  const tx = (x, y) => [a * x + c * y + e, b * x + d2 * y + f];
  let d = "";
  path.walk({
    moveTo: (x, y) => {
      const [px, py] = tx(x, y);
      d += `M${px.toFixed(2)} ${py.toFixed(2)} `;
    },
    lineTo: (x, y) => {
      const [px, py] = tx(x, y);
      d += `L${px.toFixed(2)} ${py.toFixed(2)} `;
    },
    curveTo: (x1, y1, x2, y2, x3, y3) => {
      const p1 = tx(x1, y1), p2 = tx(x2, y2), p3 = tx(x3, y3);
      d += `C${p1[0].toFixed(2)} ${p1[1].toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)} ${p3[0].toFixed(2)} ${p3[1].toFixed(2)} `;
    },
    closePath: () => {
      d += "Z ";
    },
  });
  return d.trim();
}

/** MuPDF 颜色分量数组 → CSS 颜色（DeviceGray/RGB/CMYK） */
function colorToCss(color) {
  if (!color || color.length === 0) return "none";
  if (color.length === 1) {
    const v = Math.round(Math.min(1, Math.max(0, color[0])) * 255);
    return `rgb(${v},${v},${v})`;
  }
  if (color.length === 3) {
    return `rgb(${color.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)).join(",")})`;
  }
  if (color.length === 4) {
    const [c, m, y, k] = color;
    const r = Math.round(255 * (1 - Math.min(1, c)) * (1 - Math.min(1, k)));
    const g = Math.round(255 * (1 - Math.min(1, m)) * (1 - Math.min(1, k)));
    const b = Math.round(255 * (1 - Math.min(1, y)) * (1 - Math.min(1, k)));
    return `rgb(${r},${g},${b})`;
  }
  return "#000";
}

/** Uint8Array → base64（浏览器 btoa / Node Buffer 双兼容） */
export function bytesToBase64(bytes) {
  if (typeof btoa === "function") {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return Buffer.from(bytes).toString("base64");
}
