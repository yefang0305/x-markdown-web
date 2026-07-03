#!/usr/bin/env node

import { createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = __dirname;
const publicDir = path.join(__dirname, "public");
const scripts = {
  x: path.join(__dirname, "scripts", "import-x-article.mjs"),
  wechat: path.join(__dirname, "scripts", "import-wechat-article.mjs"),
};
const bundledPython = process.env.X_MARKDOWN_PYTHON || "python3";
const chromePath = process.env.X_MARKDOWN_CHROME || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");

const port = Number(process.env.PORT || 4377);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

function sendText(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(body);
}

async function readRequestJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function detectKind(input) {
  const url = new URL(input);
  const host = url.hostname.toLowerCase();
  if (host === "mp.weixin.qq.com") return "wechat";
  if (/(^|\.)x\.com$/.test(host) || /(^|\.)twitter\.com$/.test(host) || /(^|\.)fxtwitter\.com$/.test(host) || /(^|\.)vxtwitter\.com$/.test(host)) {
    return "x";
  }
  throw new Error("目前只支持 mp.weixin.qq.com、x.com、twitter.com、fxtwitter.com、vxtwitter.com 链接。");
}

function runImport(kind, url, options) {
  return new Promise((resolve, reject) => {
    const script = scripts[kind];
    const args = [script, url, "--output-root", workspaceRoot];
    if (kind === "x" && options.imageMode === "remote") args.push("--image-mode", "remote");

    const child = spawn(process.execPath, args, {
      cwd: workspaceRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `导出脚本退出码 ${code}`));
        return;
      }
      try {
        const start = stdout.indexOf("{");
        const end = stdout.lastIndexOf("}");
        if (start === -1 || end === -1) throw new Error("导出脚本没有返回 JSON。");
        resolve(JSON.parse(stdout.slice(start, end + 1)));
      } catch (error) {
        reject(new Error(`无法解析导出结果：${error.message}`));
      }
    });
  });
}

function runZip(baseDir, markdownName, zipPath) {
  return new Promise((resolve, reject) => {
    const args = ["-qr", zipPath, markdownName, "assets"];
    const child = spawn("zip", args, {
      cwd: baseDir,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `zip 退出码 ${code}`));
    });
  });
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }
      reject(new Error(stderr.trim() || stdout.trim() || `${command} 退出码 ${code}`));
    });
  });
}

function assertInsideWorkspace(filePath) {
  const resolved = path.resolve(filePath);
  const relative = path.relative(workspaceRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("文件路径不在当前工作区内。");
  }
  return resolved;
}

function imageMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  return "image/jpeg";
}

async function embedLocalImages(markdownPath) {
  const baseDir = path.dirname(markdownPath);
  let markdown = await readFile(markdownPath, "utf8");
  const imageRefs = [...markdown.matchAll(/!\[([^\]]*)\]\((assets\/[^)\s]+)\)/g)];
  for (const match of imageRefs) {
    const [fullMatch, alt, relativeImagePath] = match;
    const imagePath = assertInsideWorkspace(path.join(baseDir, decodeURIComponent(relativeImagePath)));
    const imageData = await readFile(imagePath);
    const dataUri = `data:${imageMimeType(imagePath)};base64,${imageData.toString("base64")}`;
    markdown = markdown.replace(fullMatch, `![${alt}](${dataUri})`);
  }
  return markdown;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMarkdown(value) {
  return escapeHtml(value)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2">$1</a>');
}

async function imageDataUri(baseDir, href) {
  if (/^data:/i.test(href) || /^https?:\/\//i.test(href)) return href;
  const imagePath = assertInsideWorkspace(path.join(baseDir, decodeURIComponent(href)));
  const imageData = await readFile(imagePath);
  return `data:${imageMimeType(imagePath)};base64,${imageData.toString("base64")}`;
}

async function buildEmbeddedHtml(markdownPath) {
  const baseDir = path.dirname(markdownPath);
  const markdown = await readFile(markdownPath, "utf8");
  const chunks = [];
  let inCode = false;
  let codeLines = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      chunks.push("</ul>");
      inList = false;
    }
  };
  const flushCode = () => {
    if (codeLines.length) {
      chunks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      codeLines = [];
    }
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.trim().startsWith("```")) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        closeList();
        inCode = true;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    if (!line.trim()) {
      closeList();
      continue;
    }

    const imageMatch = line.trim().match(/^!\[(.*?)\]\((.*?)\)$/);
    if (imageMatch) {
      closeList();
      const [, alt, href] = imageMatch;
      const src = await imageDataUri(baseDir, href);
      chunks.push(`<figure><img src="${src}" alt="${escapeHtml(alt)}" />${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ""}</figure>`);
      continue;
    }
    if (line.startsWith("# ")) {
      closeList();
      chunks.push(`<h1>${inlineMarkdown(line.slice(2).trim())}</h1>`);
    } else if (line.startsWith("## ")) {
      closeList();
      chunks.push(`<h2>${inlineMarkdown(line.slice(3).trim())}</h2>`);
    } else if (line.startsWith("### ")) {
      closeList();
      chunks.push(`<h3>${inlineMarkdown(line.slice(4).trim())}</h3>`);
    } else if (line.startsWith("- ")) {
      if (!inList) {
        chunks.push("<ul>");
        inList = true;
      }
      chunks.push(`<li>${inlineMarkdown(line.slice(2).trim())}</li>`);
    } else if (line.startsWith("> ")) {
      closeList();
      chunks.push(`<blockquote>${inlineMarkdown(line.slice(2).trim())}</blockquote>`);
    } else {
      closeList();
      chunks.push(`<p>${inlineMarkdown(line.trim())}</p>`);
    }
  }
  closeList();
  flushCode();

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(path.basename(markdownPath, path.extname(markdownPath)))}</title>
  <style>
    body { margin: 0; background: #f6f7f4; color: #1d2422; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
    article { max-width: 820px; margin: 0 auto; padding: 48px 28px 72px; background: #fff; min-height: 100vh; }
    h1 { font-size: 30px; line-height: 1.25; margin: 0 0 22px; }
    h2 { font-size: 22px; margin: 34px 0 14px; }
    h3 { font-size: 18px; margin: 28px 0 12px; }
    p, li, blockquote { font-size: 16px; line-height: 1.78; }
    p { margin: 12px 0; }
    ul { padding-left: 24px; }
    blockquote { margin: 18px 0; padding: 10px 16px; border-left: 4px solid #0d7c66; background: #f3f8f5; }
    figure { margin: 24px 0; text-align: center; }
    img { max-width: 100%; height: auto; border-radius: 6px; }
    figcaption { margin-top: 8px; color: #66706d; font-size: 13px; }
    pre { white-space: pre-wrap; padding: 14px; overflow-wrap: anywhere; background: #f3f5f2; border: 1px solid #d8dfd8; border-radius: 8px; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
    a { color: #0b6f5b; }
    @page { margin: 18mm 16mm; }
    @media print { body { background: #fff; } article { padding: 0; max-width: none; min-height: 0; } figure { break-inside: avoid; } }
  </style>
</head>
<body>
  <article>
    ${chunks.join("\n")}
  </article>
</body>
</html>`;
}

async function handleImport(req, res) {
  try {
    const body = await readRequestJson(req);
    const url = String(body.url || "").trim();
    if (!url) throw new Error("请先粘贴文章链接。");
    const kind = body.kind === "auto" || !body.kind ? detectKind(url) : body.kind;
    if (!scripts[kind]) throw new Error("未知的导出类型。");

    const result = await runImport(kind, url, {
      imageMode: body.imageMode === "remote" ? "remote" : "local",
    });
    const markdownPath = assertInsideWorkspace(result.markdown);
    const markdown = await readFile(markdownPath, "utf8");
    sendJson(res, 200, {
      ok: true,
      kind,
      result,
      markdown,
      relativeMarkdown: path.relative(workspaceRoot, markdownPath),
    });
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message });
  }
}

async function handleDownload(req, res, url) {
  try {
    const filePath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(filePath);
    const name = path.basename(filePath);
    res.writeHead(200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "access-control-allow-origin": "*",
    });
    createReadStream(filePath).pipe(res);
  } catch (error) {
    sendText(res, 404, error.message);
  }
}

async function handleDownloadZip(req, res, url) {
  let tempDir = null;
  try {
    const markdownPath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(markdownPath);
    const baseDir = path.dirname(markdownPath);
    tempDir = await mkdtemp(path.join(os.tmpdir(), "x-markdown-"));
    const stagingDir = path.join(tempDir, "package");
    await mkdir(stagingDir);
    await copyFile(markdownPath, path.join(stagingDir, "article.md"));
    await cp(path.join(baseDir, "assets"), path.join(stagingDir, "assets"), { recursive: true });
    const zipName = `${path.basename(markdownPath, path.extname(markdownPath))}.zip`;
    const zipPath = path.join(tempDir, zipName);
    await runZip(stagingDir, "article.md", zipPath);
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
      "access-control-allow-origin": "*",
    });
    const stream = createReadStream(zipPath);
    stream.pipe(res);
    res.on("finish", async () => {
      await rm(tempDir, { recursive: true, force: true });
    });
  } catch (error) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    sendText(res, 404, error.message);
  }
}

async function handleDownloadEmbedded(req, res, url) {
  try {
    const markdownPath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(markdownPath);
    const markdown = await embedLocalImages(markdownPath);
    const name = `${path.basename(markdownPath, path.extname(markdownPath))}-embedded.md`;
    res.writeHead(200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "access-control-allow-origin": "*",
    });
    res.end(markdown);
  } catch (error) {
    sendText(res, 404, error.message);
  }
}

async function handleDownloadHtml(req, res, url) {
  try {
    const markdownPath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(markdownPath);
    const html = await buildEmbeddedHtml(markdownPath);
    const name = `${path.basename(markdownPath, path.extname(markdownPath))}.html`;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "access-control-allow-origin": "*",
    });
    res.end(html);
  } catch (error) {
    sendText(res, 404, error.message);
  }
}

async function handleDownloadDocx(req, res, url) {
  let tempDir = null;
  try {
    const markdownPath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(markdownPath);
    tempDir = await mkdtemp(path.join(os.tmpdir(), "x-markdown-docx-"));
    const outputName = `${path.basename(markdownPath, path.extname(markdownPath))}.docx`;
    const outputPath = path.join(tempDir, outputName);
    await runCommand(bundledPython, [
      path.join(__dirname, "scripts", "markdown-to-docx.py"),
      "--markdown",
      markdownPath,
      "--base-dir",
      path.dirname(markdownPath),
      "--output",
      outputPath,
    ]);
    res.writeHead(200, {
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(outputName)}`,
      "access-control-allow-origin": "*",
    });
    createReadStream(outputPath).pipe(res);
    res.on("finish", async () => {
      await rm(tempDir, { recursive: true, force: true });
    });
  } catch (error) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    sendText(res, 404, error.message);
  }
}

async function handleDownloadPdf(req, res, url) {
  let tempDir = null;
  try {
    const markdownPath = assertInsideWorkspace(url.searchParams.get("path") || "");
    await access(markdownPath);
    tempDir = await mkdtemp(path.join(os.tmpdir(), "x-markdown-pdf-"));
    const html = await buildEmbeddedHtml(markdownPath);
    const htmlPath = path.join(tempDir, "article.html");
    const outputName = `${path.basename(markdownPath, path.extname(markdownPath))}.pdf`;
    const outputPath = path.join(tempDir, outputName);
    await writeFile(htmlPath, html, "utf8");
    await runCommand(chromePath, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-pdf-header-footer",
      `--print-to-pdf=${outputPath}`,
      pathToFileURL(htmlPath).href,
    ]);
    res.writeHead(200, {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(outputName)}`,
      "access-control-allow-origin": "*",
    });
    createReadStream(outputPath).pipe(res);
    res.on("finish", async () => {
      await rm(tempDir, { recursive: true, force: true });
    });
  } catch (error) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    sendText(res, 404, error.message);
  }
}

async function serveStatic(req, res, url) {
  const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const filePath = path.resolve(publicDir, `.${pathname}`);
  const relative = path.relative(publicDir, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    sendText(res, 403, "Forbidden");
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not a file");
    const ext = path.extname(filePath).toLowerCase();
    const type = ext === ".html" ? "text/html; charset=utf-8" : ext === ".css" ? "text/css; charset=utf-8" : ext === ".js" ? "text/javascript; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, { "content-type": type });
    createReadStream(filePath).pipe(res);
  } catch {
    sendText(res, 404, "Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/import") {
    await handleImport(req, res);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download") {
    await handleDownload(req, res, url);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download-zip") {
    await handleDownloadZip(req, res, url);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download-embedded") {
    await handleDownloadEmbedded(req, res, url);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download-html") {
    await handleDownloadHtml(req, res, url);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download-docx") {
    await handleDownloadDocx(req, res, url);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/download-pdf") {
    await handleDownloadPdf(req, res, url);
    return;
  }
  if (req.method === "GET") {
    await serveStatic(req, res, url);
    return;
  }
  sendText(res, 405, "Method not allowed");
});

server.listen(port, () => {
  console.log(`X-Markdown Web is running at http://localhost:${port}`);
});
