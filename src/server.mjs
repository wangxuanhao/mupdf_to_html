// 极简静态服务器：托管 public/ + /vendor/mupdf -> node_modules/mupdf
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // 项目根
const PUBLIC = join(ROOT, "public");
const PORT = process.env.PORT || 8631;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".br": "application/octet-stream",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const server = http.createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (urlPath === "/") urlPath = "/index.html";

    let filePath;
    if (urlPath.startsWith("/vendor/mupdf/")) {
      filePath = join(ROOT, "node_modules", "mupdf", urlPath.replace("/vendor/mupdf/", ""));
    } else if (urlPath.startsWith("/vendor/marked/")) {
      filePath = join(ROOT, "node_modules", "marked", urlPath.replace("/vendor/marked/", ""));
    } else if (urlPath.startsWith("/src/")) {
      filePath = join(ROOT, "src", urlPath.replace("/src/", ""));
    } else {
      filePath = join(PUBLIC, urlPath);
    }
    // 防目录穿越
    const normalized = normalize(filePath);
    if (!normalized.startsWith(ROOT.replaceAll("/", sep))) {
      res.writeHead(403); res.end("forbidden"); return;
    }

    const st = await stat(normalized).catch(() => null);
    if (!st || !st.isFile()) {
      res.writeHead(404); res.end("not found"); return;
    }
    const data = await readFile(normalized);
    res.writeHead(200, {
      "Content-Type": MIME[extname(normalized).toLowerCase()] || "application/octet-stream",
      "Content-Length": data.length,
      "Cross-Origin-Opener-Policy": "same-origin",
      // 开发期：禁用缓存，确保前端每次拉取最新 /src/*.mjs（水印修复等改动立即生效，无需手点强刷）
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Pragma": "no-cache",
      "Expires": "0",
    });
    res.end(data);
  } catch (e) {
    res.writeHead(500); res.end(String(e));
  }
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 已被占用（可能已有实例在运行）。`);
    console.error(`直接打开 http://127.0.0.1:${PORT} 即可；或先结束占用进程，或用 PORT=其他端口 重新启动，例如：`);
    console.error(`  PORT=8632 node src/server.mjs`);
  } else {
    console.error(e);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`mupdf-bold-poc server: http://127.0.0.1:${PORT}`);
  console.log(`open http://127.0.0.1:${PORT} in browser`);
});
