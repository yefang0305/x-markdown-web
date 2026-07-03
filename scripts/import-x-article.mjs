#!/usr/bin/env node

import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

function parseArgs(argv) {
  const args = {
    url: null,
    outputRoot: process.cwd(),
    imageMode: "local",
    toLark: false,
    larkMode: "docx",
    larkName: null,
    python: null,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--output-root") {
      args.outputRoot = argv[i + 1];
      i += 1;
    } else if (value === "--image-mode") {
      args.imageMode = argv[i + 1];
      i += 1;
    } else if (value === "--to-lark") {
      args.toLark = true;
    } else if (value === "--lark-mode") {
      args.larkMode = argv[i + 1];
      i += 1;
    } else if (value === "--lark-name") {
      args.larkName = argv[i + 1];
      i += 1;
    } else if (value === "--python") {
      args.python = argv[i + 1];
      i += 1;
    } else if (!args.url) {
      args.url = value;
    } else {
      throw new Error(`Unexpected argument: ${value}`);
    }
  }
  if (!args.url) throw new Error("Usage: import-x-article.mjs <x-status-url> [--output-root <dir>]");
  if (!["local", "remote"].includes(args.imageMode)) throw new Error("--image-mode must be local or remote");
  if (!["docx", "remote-md"].includes(args.larkMode)) throw new Error("--lark-mode must be docx or remote-md");
  return args;
}

function extractStatus(input) {
  const url = new URL(input);
  const match = url.pathname.match(/\/([^/]+)\/status\/(\d+)/) || url.pathname.match(/\/i\/article\/(\d+)/);
  if (!match) throw new Error(`Could not extract status/article id from URL: ${input}`);
  if (match.length === 3) return { screenName: match[1], id: match[2] };
  return { screenName: "article", id: match[1] };
}

function safeSegment(value) {
  return String(value || "x")
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "x";
}

function slugify(value) {
  return String(value || "x-import")
    .replace(/[\\/:*?"<>|：，。、《》【】（）]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "x-import";
}

function safeDocxFileName(value) {
  const ascii = String(value || "x-import")
    .replace(/[^\w.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return ascii || "x-import";
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent": "Mozilla/5.0",
      accept: "application/json",
    },
  });
  if (!response.ok) throw new Error(`Fetch failed ${response.status} ${response.statusText}: ${url}`);
  return response.json();
}

async function fetchTweet(status) {
  const endpoints = [
    `https://api.fxtwitter.com/${encodeURIComponent(status.screenName)}/status/${status.id}`,
    `https://api.vxtwitter.com/${encodeURIComponent(status.screenName)}/status/${status.id}`,
  ];
  let lastError;
  for (const endpoint of endpoints) {
    try {
      const data = await fetchJson(endpoint);
      if (data?.tweet) return data;
      lastError = new Error(`No tweet object in response: ${endpoint}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function normalizeEntityMap(rawEntityMap) {
  const map = new Map();
  if (Array.isArray(rawEntityMap)) {
    for (const pair of rawEntityMap) map.set(String(pair.key), pair.value);
  } else if (rawEntityMap && typeof rawEntityMap === "object") {
    for (const [key, value] of Object.entries(rawEntityMap)) map.set(String(key), value.value || value);
  }
  return map;
}

function applyInlineStyles(text, ranges) {
  let output = text || "";
  const sorted = [...(ranges || [])].sort((a, b) => b.offset - a.offset);
  for (const range of sorted) {
    if (range.style !== "Bold") continue;
    output = `${output.slice(0, range.offset)}**${output.slice(range.offset, range.offset + range.length)}**${output.slice(range.offset + range.length)}`;
  }
  return output;
}

function blockToMarkdown(block) {
  const text = applyInlineStyles(block.text || "", block.inlineStyleRanges);
  if (!text.trim()) return "";
  if (block.type === "header-one") return `## ${text.trim()}`;
  if (block.type === "header-two") return `### ${text.trim()}`;
  return text.trimEnd();
}

function buildMediaMap(article, tweet) {
  const mediaById = new Map();
  const mediaUrl = (media) => {
    const info = media?.media_info || media || {};
    return info.original_img_url || info.preview_image?.original_img_url || media?.url || media?.media_url_https;
  };
  for (const media of article?.media_entities || []) {
    const url = mediaUrl(media);
    if (media.media_id && url) mediaById.set(String(media.media_id), url);
  }
  if (article?.cover_media?.media_id) {
    const url = mediaUrl(article.cover_media);
    if (url) mediaById.set(String(article.cover_media.media_id), url);
  }
  for (const media of tweet?.media?.all || tweet?.media_entities || []) {
    const mediaId = media.id || media.media_id;
    const url = mediaUrl(media);
    if (mediaId && url) mediaById.set(String(mediaId), url);
  }
  return mediaById;
}

async function downloadMedia(mediaId, url, assetDir, downloaded) {
  if (downloaded.has(mediaId)) return downloaded.get(mediaId);
  const extMatch = url.match(/\.(jpg|jpeg|png|webp)(?:\?|$)/i);
  const ext = extMatch ? extMatch[1].toLowerCase().replace("jpeg", "jpg") : "jpg";
  const fileName = `${String(downloaded.size + 1).padStart(2, "0")}-${mediaId}.${ext}`;
  const response = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
  if (!response.ok) throw new Error(`Image fetch failed ${mediaId}: ${response.status} ${response.statusText}`);
  await writeFile(path.join(assetDir, fileName), Buffer.from(await response.arrayBuffer()));
  const relativePath = `assets/${fileName}`;
  downloaded.set(mediaId, relativePath);
  return relativePath;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    encoding: "utf8",
    shell: options.shell || false,
  });
  if (result.status !== 0) {
    const detail = [result.error?.message, result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${command} ${args.join(" ")} failed${detail ? `:\n${detail}` : ""}`);
  }
  return result.stdout.trim();
}

function findLarkCli() {
  if (process.platform !== "win32") return "lark-cli";
  const result = spawnSync("where.exe", ["lark-cli"], { encoding: "utf8", shell: false });
  if (result.status !== 0) return "lark-cli";
  const candidates = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return candidates.find((candidate) => candidate.toLowerCase().endsWith(".cmd")) || candidates[0] || "lark-cli";
}

function runLarkCli(args, cwd) {
  const larkCli = findLarkCli();
  if (process.platform === "win32" && larkCli.toLowerCase().endsWith(".cmd")) {
    return run("cmd.exe", ["/d", "/c", larkCli, ...args], { cwd });
  }
  return run(larkCli, args, { cwd });
}

function findPython(explicitPython) {
  const candidates = [
    explicitPython,
    "C:/Users/ASUS/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe",
    "python3",
    "python",
    "py",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const args = candidate === "py" ? ["-3", "--version"] : ["--version"];
    const result = spawnSync(candidate, args, { encoding: "utf8", shell: false });
    if (result.status === 0) return candidate;
  }
  throw new Error("Could not find Python. Pass --python <path> or install Python with python-docx.");
}

function runPython(pythonCommand, scriptPath, args, cwd) {
  const commandArgs = pythonCommand === "py" ? ["-3", scriptPath, ...args] : [scriptPath, ...args];
  return run(pythonCommand, commandArgs, { cwd });
}

function parseFirstJsonObject(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

function importToLarkDocx({ baseDir, mdPath, title, python }) {
  const skillDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const converter = path.join(skillDir, "scripts", "markdown-to-docx.py");
  const docxName = `${safeDocxFileName(title)}-embedded-images.docx`;
  const docxPath = path.join(baseDir, docxName);
  const pythonCommand = findPython(python);
  runPython(pythonCommand, converter, [
    "--markdown",
    mdPath,
    "--base-dir",
    baseDir,
    "--output",
    docxPath,
  ], baseDir);
  const output = runLarkCli([
    "drive",
    "+import",
    "--file",
    `./${docxName}`,
    "--type",
    "docx",
    "--name",
    title,
  ], baseDir);
  return {
    mode: "docx",
    docx: docxPath,
    raw: output,
    result: parseFirstJsonObject(output),
  };
}

function importToLarkRemoteMarkdown({ baseDir, mdPath }) {
  const output = runLarkCli([
    "docs",
    "+create",
    "--api-version",
    "v2",
    "--doc-format",
    "markdown",
    "--content",
    `@./${path.basename(mdPath)}`,
  ], baseDir);
  return {
    mode: "remote-md",
    raw: output,
    result: parseFirstJsonObject(output),
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const status = extractStatus(args.url);
  const data = await fetchTweet(status);
  const tweet = data.tweet;
  const article = tweet.article;
  const title = article?.title || tweet.raw_text?.text || tweet.text || `X post ${status.id}`;
  const screenName = tweet.author?.screen_name || status.screenName;
  const baseDir = path.resolve(args.outputRoot, "articles", `x-${safeSegment(screenName)}-${status.id}`);
  const assetDir = path.join(baseDir, "assets");

  await rm(assetDir, { recursive: true, force: true });
  await mkdir(assetDir, { recursive: true });
  await writeFile(path.join(baseDir, "source.json"), JSON.stringify(data, null, 2), "utf8");

  const lines = [];
  const downloaded = new Map();
  const mediaById = buildMediaMap(article, tweet);

  lines.push(`# ${title}`);
  lines.push("");
  lines.push(`- 来源: ${tweet.url || args.url}`);
  lines.push(`- 作者: ${tweet.author?.name || ""} (@${screenName || ""})`);
  if (tweet.created_at) lines.push(`- 发布时间: ${tweet.created_at}`);
  if (article?.id) lines.push(`- Article ID: ${article.id}`);
  lines.push("");

  if (article?.cover_media?.media_id) {
    const id = String(article.cover_media.media_id);
    const relativePath = await downloadMedia(id, article.cover_media.media_info.original_img_url, assetDir, downloaded);
    const imageHref = args.imageMode === "remote" ? article.cover_media.media_info.original_img_url : relativePath;
    lines.push(`![封面图](${imageHref})`);
    lines.push("");
  }

  if (article?.content?.blocks) {
    const entityMap = normalizeEntityMap(article.content.entityMap);
    for (const block of article.content.blocks) {
      if (block.type === "atomic") {
        const key = block.entityRanges?.[0]?.key;
        const entity = entityMap.get(String(key));
        if (!entity) continue;
        if (entity.type === "MARKDOWN") {
          const markdown = entity.data?.markdown || "";
          if (markdown.trim()) {
            lines.push(markdown.trim());
            lines.push("");
          }
        } else if (entity.type === "MEDIA") {
          const caption = entity.data?.caption || "";
          if (caption.trim()) lines.push(`> ${caption.trim()}`);
          for (const item of entity.data?.mediaItems || []) {
            const id = String(item.mediaId || "");
            const mediaUrl = mediaById.get(id);
            if (!mediaUrl) {
              lines.push(`<!-- 未找到媒体 URL: ${id} -->`);
              continue;
            }
            const relativePath = await downloadMedia(id, mediaUrl, assetDir, downloaded);
            const imageHref = args.imageMode === "remote" ? mediaUrl : relativePath;
            lines.push(`![配图 ${id}](${imageHref})`);
          }
          lines.push("");
        }
        continue;
      }
      const markdown = blockToMarkdown(block);
      if (markdown) {
        lines.push(markdown);
        lines.push("");
      }
    }
  } else {
    const text = tweet.raw_text?.text || tweet.text || "";
    if (text.trim()) {
      lines.push(text.trim());
      lines.push("");
    }
    for (const [id, mediaUrl] of mediaById.entries()) {
      const relativePath = await downloadMedia(id, mediaUrl, assetDir, downloaded);
      const imageHref = args.imageMode === "remote" ? mediaUrl : relativePath;
      lines.push(`![配图 ${id}](${imageHref})`);
      lines.push("");
    }
  }

  const suffix = args.imageMode === "remote" ? "-remote-images" : "";
  const mdPath = path.join(baseDir, `${slugify(title)}${suffix}.md`);
  await writeFile(mdPath, lines.join("\n").replace(/\n{3,}/g, "\n\n"), "utf8");

  const output = {
    markdown: mdPath,
    assets: assetDir,
    images: downloaded.size,
    source: path.join(baseDir, "source.json"),
  };

  if (args.toLark) {
    const larkTitle = args.larkName || title;
    if (args.larkMode === "docx") {
      output.lark = importToLarkDocx({ baseDir, mdPath, title: larkTitle, python: args.python });
    } else {
      output.lark = importToLarkRemoteMarkdown({ baseDir, mdPath });
    }
  }

  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
