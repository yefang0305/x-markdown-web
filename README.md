# X-Markdown Web

X-Markdown Web 是一个本地运行的、用于将**微信公众号文章**和 **X (Twitter) 动态/文章** 一键提取并转换导出为 Markdown 的 Web 工具。

除了核心的 Markdown 导出外，它还支持导出包含本地图片的完整的 ZIP 压缩包、内嵌 Base64 图片的单个 Markdown 文件，以及一键转出为 HTML、PDF 和 Word (DOCX) 格式。

## 功能特性

- **多平台支持**：支持微信公众号文章链接、X.com / Twitter.com 的 Status 或 Article 链接。
- **自动识别**：智能检测输入的链接来源，自动适配抓取逻辑。
- **图片处理模式**：
  - **下载到本地**：自动下载文章中的所有图片到本地 `assets/` 文件夹中，并将 Markdown 中的图片链接替换为相对路径。
  - **保留远程链接**：直接保留原文章的图片 URL，不下载到本地（适合快速预览或发布）。
- **多格式导出**：
  - **ZIP 压缩包**：打包 Markdown 文件与 `assets/` 文件夹。
  - **内嵌图片 Markdown**：将本地图片全部转为 Base64 编码内嵌于 `.md` 文件中，方便单文件传输。
  - **HTML**：生成美观排版的静态网页。
  - **PDF**：通过无头 Chrome 浏览器将 HTML 渲染为标准 PDF 格式。
  - **Word (DOCX)**：利用 Python 脚本将 Markdown 转换为 Word 格式，保持良好的排版与图片嵌入。

## 运行环境与依赖

### 1. 基础环境
- **Node.js** (v18 或更高版本)

### 2. 增强导出依赖（可选）
- **PDF 导出**：需要系统中安装有 **Google Chrome** 浏览器。
  - 默认会寻找 Mac 系统路径：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。
  - 非 Mac 用户可以通过设置环境变量 `X_MARKDOWN_CHROME` 指定 Chrome 路径。
- **DOCX (Word) 导出**：需要系统中安装有 **Python 3** 以及 `python-docx` 库。
  - 安装 Python 依赖：
    ```bash
    pip install python-docx
    ```
  - 默认会使用系统中的 `python3` 命令。
  - 你可以通过设置环境变量 `X_MARKDOWN_PYTHON` 指定特定的 Python 解释器路径。

## 安装与启动

1. 克隆或下载本仓库到本地。
2. 在项目根目录下，使用终端运行以下命令安装依赖：
   ```bash
   npm install
   ```
3. 启动本地服务：
   ```bash
   npm start
   ```
4. 启动成功后，在浏览器中打开：
   ```
   http://localhost:4377
   ```

## 环境变量说明

如果默认配置无法工作，你可以通过在启动时传入环境变量来指定依赖路径：

- `PORT`：指定 Web 服务运行的端口（默认：`4377`）。
- `X_MARKDOWN_PYTHON`：指定 Python 解释器的绝对路径（用于 DOCX 导出）。
- `X_MARKDOWN_CHROME`：指定 Chrome 可执行文件的绝对路径（用于 PDF 导出）。

**示例：**
```bash
PORT=8080 X_MARKDOWN_PYTHON=/usr/local/bin/python3 npm start
```

## 技术实现简述

1. **微信抓取**：利用 Node.js `fetch` 获取微信公众号页面 HTML，通过正则表达式和 DOM 特征匹配解析文章的标题、作者、正文及图片，并进行 Markdown 格式化。
2. **X / Twitter 抓取**：通过 `fxtwitter` 和 `vxtwitter` 的开放 API 获取推文及长文章的结构化 JSON 数据，提取媒体资源和正文，处理内嵌格式。
3. **PDF 生成**：利用 Node.js 的 `child_process.spawn` 启动 Headless Chrome 执行 `--print-to-pdf` 将静态 HTML 转换为 PDF。
4. **DOCX 生成**：调用 `scripts/markdown-to-docx.py` 脚本，将 Markdown 标记解析并渲染为 Word 文档。
