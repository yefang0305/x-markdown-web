#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

function parseArgs(argv) {
  const args = { url: null, outputRoot: process.cwd() };
  for (let i = 2; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--output-root") {
      args.outputRoot = argv[i + 1];
      i += 1;
    } else if (!args.url) {
      args.url = value;
    } else {
      throw new Error(`Unexpected argument: ${value}`);
    }
  }
  if (!args.url) throw new Error("Usage: import-wechat-article.mjs <mp.weixin.qq.com URL> [--output-root <dir>]");
  return args;
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function stripTags(value) {
  return decodeEntities(String(value || "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function slugify(value) {
  return String(value || "wechat-article")
    .replace(/[\\/:*?"<>|：，。、《》【】（）()]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "wechat-article";
}

function getAttr(tag, name) {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? decodeEntities(match[2] || match[3] || match[4] || "") : "";
}

function extractElementById(html, id) {
  const idIndex = html.search(new RegExp(`id=["']${id}["']`, "i"));
  if (idIndex === -1) return "";
  const start = html.lastIndexOf("<", idIndex);
  if (start === -1) return "";
  const openTag = html.slice(start).match(/^<([a-zA-Z0-9:-]+)\b[^>]*>/);
  if (!openTag) return "";
  const tagName = openTag[1].toLowerCase();
  const tagRegex = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
  tagRegex.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRegex.exec(html))) {
    const token = match[0];
    if (token.startsWith("</")) {
      depth -= 1;
      if (depth === 0) return html.slice(start, tagRegex.lastIndex);
    } else if (!token.endsWith("/>")) {
      depth += 1;
    }
  }
  return "";
}

function extractMeta(html) {
  const titleHtml = html.match(/<h1[^>]*id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "";
  const authorHtml = html.match(/<a[^>]*id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i)?.[1] || "";
  const title = stripTags(titleHtml) || stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "");
  const author = stripTags(authorHtml);
  return { title, author };
}

function imageExtension(url, contentType) {
  const wxFmt = url.match(/[?&]wx_fmt=([^&#]+)/i)?.[1]?.toLowerCase();
  if (wxFmt && ["jpg", "jpeg", "png", "gif", "webp"].includes(wxFmt)) return wxFmt === "jpeg" ? "jpg" : wxFmt;
  if (contentType?.includes("png")) return "png";
  if (contentType?.includes("gif")) return "gif";
  if (contentType?.includes("webp")) return "webp";
  return "jpg";
}

async function downloadImage(url, assetDir, index, sourceUrl) {
  const response = await fetch(url, {
    headers: {
      "user-agent": browserUserAgent,
      referer: sourceUrl,
      accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    },
  });
  if (!response.ok) throw new Error(`Image fetch failed ${response.status}: ${url}`);
  const ext = imageExtension(url, response.headers.get("content-type") || "");
  const fileName = `${String(index).padStart(2, "0")}.${ext}`;
  await writeFile(path.join(assetDir, fileName), Buffer.from(await response.arrayBuffer()));
  return `assets/${fileName}`;
}

function htmlToMarkdownWithImageTokens(contentHtml) {
  let html = contentHtml;
  const imageTokens = [];
  html = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  html = html.replace(/<style[\s\S]*?<\/style>/gi, "");
  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = getAttr(tag, "data-src") || getAttr(tag, "src");
    if (!/^https?:\/\//i.test(src)) return "";
    const alt = getAttr(tag, "alt") || "图片";
    const token = `\n\n@@IMAGE_${imageTokens.length}@@\n\n`;
    imageTokens.push({ src, alt });
    return token;
  });

  html = html.replace(/<br\s*\/?>/gi, "\n");
  html = html.replace(/<\/(p|section|div|h1|h2|h3|blockquote)>/gi, "\n\n");
  html = html.replace(/<(p|section|div|blockquote)\b[^>]*>/gi, "\n\n");
  html = html.replace(/<h1\b[^>]*>/gi, "\n\n## ");
  html = html.replace(/<h2\b[^>]*>/gi, "\n\n## ");
  html = html.replace(/<h3\b[^>]*>/gi, "\n\n### ");
  html = html.replace(/<strong\b[^>]*>|<b\b[^>]*>/gi, "**");
  html = html.replace(/<\/strong>|<\/b>/gi, "**");
  html = html.replace(/<em\b[^>]*>|<i\b[^>]*>/gi, "*");
  html = html.replace(/<\/em>|<\/i>/gi, "*");
  html = html.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => {
    const label = stripTags(text);
    return label ? `[${label}](${decodeEntities(href)})` : decodeEntities(href);
  });
  html = html.replace(/<[^>]*>/g, "");
  html = decodeEntities(html);
  html = html
    .split(/\n{2,}/)
    .map((part) => part.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").trim())
    .filter(Boolean)
    .join("\n\n");
  return { markdown: html, imageTokens };
}

const browserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36";

async function main() {
  const args = parseArgs(process.argv);
  const response = await fetch(args.url, {
    headers: {
      "user-agent": browserUserAgent,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "cache-control": "no-cache",
    },
  });
  if (!response.ok) throw new Error(`Fetch failed ${response.status}: ${args.url}`);
  const html = await response.text();
  if (/环境异常|完成验证后即可继续访问/.test(html) && !/id=["']js_content["']/.test(html)) {
    throw new Error("WeChat returned an environment verification page instead of article content.");
  }

  const meta = extractMeta(html);
  const title = meta.title || "微信公众号文章";
  const hash = createHash("sha1").update(args.url).digest("hex").slice(0, 10);
  const baseDir = path.resolve(args.outputRoot, "articles", `wechat-${slugify(title)}-${hash}`);
  const assetDir = path.join(baseDir, "assets");
  await mkdir(assetDir, { recursive: true });
  await writeFile(path.join(baseDir, "source.html"), html, "utf8");

  const contentHtml = extractElementById(html, "js_content");
  if (!contentHtml) throw new Error("Could not find WeChat article content element #js_content.");
  const { markdown, imageTokens } = htmlToMarkdownWithImageTokens(contentHtml);
  let body = markdown;
  const downloaded = [];
  for (let i = 0; i < imageTokens.length; i += 1) {
    const item = imageTokens[i];
    try {
      const relPath = await downloadImage(item.src, assetDir, i + 1, args.url);
      downloaded.push({ ...item, relPath });
      body = body.replace(`@@IMAGE_${i}@@`, `![${item.alt}](${relPath})`);
    } catch (error) {
      body = body.replace(`@@IMAGE_${i}@@`, `<!-- 图片下载失败: ${item.src} (${error.message}) -->`);
    }
  }

  const lines = [`# ${title}`, "", `- 来源: ${args.url}`];
  if (meta.author) lines.push(`- 作者: ${meta.author}`);
  lines.push("", body.trim(), "");
  const mdPath = path.join(baseDir, `${slugify(title)}.md`);
  await writeFile(mdPath, lines.join("\n").replace(/\n{3,}/g, "\n\n"), "utf8");
  console.log(JSON.stringify({
    markdown: mdPath,
    assets: assetDir,
    images: downloaded.length,
    source: path.join(baseDir, "source.html"),
    title,
    author: meta.author,
  }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
