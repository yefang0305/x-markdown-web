#!/usr/bin/env python3
"""Convert the X-Markdown local Markdown export into a DOCX with embedded images."""

from __future__ import annotations

import argparse
import re
from pathlib import Path

from docx import Document
from docx.shared import Inches, Pt
from docx.oxml.ns import qn


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--markdown", required=True)
    parser.add_argument("--base-dir", required=True)
    parser.add_argument("--output", required=True)
    return parser.parse_args()


def set_font(style, name: str, size: float | None = None) -> None:
    style.font.name = name
    style._element.rPr.rFonts.set(qn("w:eastAsia"), name)
    if size:
        style.font.size = Pt(size)


def add_markdown_runs(paragraph, value: str) -> None:
    for part in re.split(r"(\*\*.*?\*\*)", value):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**"):
            run = paragraph.add_run(part[2:-2])
            run.bold = True
        else:
            paragraph.add_run(part)


def main() -> None:
    args = parse_args()
    markdown_path = Path(args.markdown).resolve()
    base_dir = Path(args.base_dir).resolve()
    output_path = Path(args.output).resolve()

    document = Document()
    set_font(document.styles["Normal"], "Microsoft YaHei", 10.5)
    for style_name in ["Heading 1", "Heading 2", "Heading 3"]:
        set_font(document.styles[style_name], "Microsoft YaHei")

    in_code = False
    code_lines: list[str] = []

    def flush_code() -> None:
        nonlocal code_lines
        if not code_lines:
            return
        paragraph = document.add_paragraph()
        run = paragraph.add_run("\n".join(code_lines))
        run.font.name = "Consolas"
        run._element.rPr.rFonts.set(qn("w:eastAsia"), "Microsoft YaHei")
        run.font.size = Pt(9)
        code_lines = []

    for raw_line in markdown_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.rstrip()
        if line.strip().startswith("```"):
            if in_code:
                flush_code()
                in_code = False
            else:
                in_code = True
                code_lines = []
            continue

        if in_code:
            code_lines.append(line)
            continue

        if not line.strip():
            continue

        image_match = re.match(r"!\[(.*?)\]\((.*?)\)", line.strip())
        if image_match:
            alt, href = image_match.groups()
            image_path = (base_dir / href).resolve()
            if image_path.exists():
                paragraph = document.add_paragraph()
                paragraph.alignment = 1
                paragraph.add_run().add_picture(str(image_path), width=Inches(6.2))
                if alt:
                    caption = document.add_paragraph(alt)
                    caption.alignment = 1
            else:
                document.add_paragraph(f"[图片缺失: {href}]")
            continue

        if line.startswith("# "):
            document.add_heading(line[2:].strip(), level=1)
        elif line.startswith("## "):
            document.add_heading(line[3:].strip(), level=2)
        elif line.startswith("### "):
            document.add_heading(line[4:].strip(), level=3)
        elif line.startswith("- "):
            paragraph = document.add_paragraph(style="List Bullet")
            add_markdown_runs(paragraph, line[2:].strip())
        elif line.startswith("> "):
            paragraph = document.add_paragraph()
            paragraph.paragraph_format.left_indent = Inches(0.25)
            add_markdown_runs(paragraph, line[2:].strip())
        else:
            paragraph = document.add_paragraph()
            add_markdown_runs(paragraph, line.strip())

    flush_code()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    document.save(output_path)
    print(output_path)


if __name__ == "__main__":
    main()
