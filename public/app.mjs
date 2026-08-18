// 浏览器端主逻辑（V2 主版本）
import * as mupdf from "mupdf";
import { renderHtmlPositionedV2, renderMarkdownV2 } from "/src/mdrender_v2.mjs";
import { renderPageToPng } from "/src/svg_layer.mjs";
import { marked } from "marked";

const $ = (id) => document.getElementById(id);
const dropzone = $("dropzone"), fileInput = $("fileInput"), status = $("status");
const main = $("main");

let pdfBuf = null;
let pageCount = 0;
let curPage = 0;
let renderCache = {}; // pageIndex -> {width,height,dataUrl}
let mdCache = null;   // { full, pages }

// ---------- 文件输入 ----------
dropzone.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); });
["dragover", "dragenter"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add("drag"); }));
["dragleave", "drop"].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove("drag"); }));
dropzone.addEventListener("drop", (e) => {
  const f = [...e.dataTransfer.files].find((x) => x.type === "application/pdf" || x.name.toLowerCase().endsWith(".pdf"));
  if (f) loadFile(f);
});

function loadFile(file) {
  status.innerHTML = `<span class="spin"></span> 解析中: ${file.name}`;
  file.arrayBuffer().then((buf) => {
    pdfBuf = new Uint8Array(buf);
    const doc = mupdf.Document.openDocument(pdfBuf, "application/pdf");
    pageCount = doc.countPages();
    doc.drop?.();
    curPage = 0;
    renderCache = {};
    mdCache = null;
    $("fileName").textContent = file.name;
    main.style.display = "flex";
    setupNav();
    showPage();
    status.textContent = `✅ ${pageCount} 页`;
  }).catch((err) => {
    status.textContent = `❌ 失败: ${err.message}`;
    console.error(err);
  });
}

function setupNav() {
  const sel = $("pageSel");
  sel.innerHTML = "";
  for (let i = 0; i < pageCount; i++) {
    const opt = document.createElement("option");
    opt.value = i;
    opt.textContent = `第 ${i + 1} 页`;
    sel.appendChild(opt);
  }
  sel.value = 0;
  $("pageInd").textContent = `1 / ${pageCount}`;
}

// ---------- 页面预览 ----------
function showPage() {
  $("pageInd").textContent = `${curPage + 1} / ${pageCount}`;
  $("pageSel").value = curPage;
  const wrap = $("previewWrap");
  wrap.innerHTML = "";
  status.innerHTML = `<span class="spin"></span> 渲染第 ${curPage + 1} 页...`;
  setTimeout(() => {
    try {
      if (!renderCache[curPage]) renderCache[curPage] = renderPageToPng(pdfBuf, curPage, 1.5);
      const r = renderCache[curPage];
      const img = document.createElement("img");
      img.src = r.dataUrl;
      img.style.maxWidth = "100%";
      wrap.appendChild(img);
      status.textContent = `✅ 第 ${curPage + 1} 页预览`;
    } catch (err) {
      status.textContent = `❌ 渲染失败: ${err.message}`;
      console.error(err);
    }
  }, 20);
}

$("prevBtn").addEventListener("click", () => { if (curPage > 0) { curPage--; showPage(); } });
$("nextBtn").addEventListener("click", () => { if (curPage < pageCount - 1) { curPage++; showPage(); } });
$("pageSel").addEventListener("change", (e) => { curPage = parseInt(e.target.value); showPage(); });

// ---------- 导出 HTML（V2） ----------
$("exportHtmlBtn").addEventListener("click", () => {
  if (!pdfBuf) return;
  status.innerHTML = `<span class="spin"></span> 生成 HTML 中...`;
  setTimeout(() => {
    try {
      const html = renderHtmlPositionedV2(pdfBuf, { title: "converted" });
      download(html, "converted.html", "text/html;charset=utf-8");
      status.textContent = `✅ 已导出 HTML（SVG 背景 + 文本层 + 嵌入字体）`;
    } catch (err) {
      status.textContent = `❌ 导出失败: ${err.message}`;
      console.error(err);
    }
  }, 30);
});

// ---------- Markdown 转换 + 预览 ----------
function convertMd() {
  if (!pdfBuf) return null;
  status.innerHTML = `<span class="spin"></span> 转换 Markdown 中...`;
  const full = renderMarkdownV2(pdfBuf);
  const pageMarkdowns = full.split("\n\n---\n\n");
  return { full, pageMarkdowns };
}

$("exportBtn").addEventListener("click", () => {
  const r = convertMd();
  if (!r) return;
  download(r.full, "converted.md", "text/markdown;charset=utf-8");
  status.textContent = `✅ 已导出 Markdown（${r.full.length} 字符，加粗/颜色/标题保留）`;
});

$("mdBtn").addEventListener("click", () => {
  if (!pdfBuf) return;
  try {
    mdCache = convertMd();
    $("mdCard").classList.add("visible");
    renderMdPreview();
    status.textContent = "✅ Markdown 已渲染（粗体 = 原文加粗，彩色 = 原文颜色）";
  } catch (err) {
    status.textContent = `❌ 转换失败: ${err.message}`;
    console.error(err);
  }
});
$("mdFollow").addEventListener("change", renderMdPreview);

function renderMdPreview() {
  const view = $("mdView");
  if (!mdCache) return;
  if ($("mdFollow").checked) {
    const perPage = mdCache.pageMarkdowns[curPage] || "";
    $("mdHint").textContent = `显示第 ${curPage + 1}/${mdCache.pageMarkdowns.length} 页（翻页同步）`;
    $("mdMeta").textContent = `第 ${curPage + 1} 页 | ${perPage.length} 字符`;
    view.innerHTML = `<div class="mdmeta">第 ${curPage + 1} 页 | 粗体 = 原文加粗 | 彩色 = 原文颜色</div>` + marked.parse(perPage);
  } else {
    $("mdHint").textContent = `显示全部 ${mdCache.pageMarkdowns.length} 页`;
    $("mdMeta").textContent = `全部 ${mdCache.pageMarkdowns.length} 页 | ${mdCache.full.length} 字符`;
    view.innerHTML = `<div class="mdmeta">${mdCache.pageMarkdowns.length} 页全文 | 粗体 = 原文加粗 | 彩色 = 原文颜色</div>` + marked.parse(mdCache.full);
  }
}

function download(content, name, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
