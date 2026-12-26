#!/usr/bin/env python3
"""
GlassRead Offline Book Packer (Termux / Python 3 stdlib only)
=============================================================
Converts any ebook from your ReadEra / Android folders (EPUB, TXT, DOCX, FB2,
MD, HTML, ZIP) into clean UTF-8 (auto-fixing GBK/GB18030/UTF-16 encoding!),
gzip-compresses it (~3.5x smaller), and splits it into <=115 KiB .zip parts
saved in `/sdcard/Download/GlassRead/<BookTitle>/`.

Why?
  RayNeo iO's native `files.importFiles` works 100% offline with zero network
  restrictions, accepting up to 8 files x 128 KiB per selection. With gzip
  compression, a single 8-file selection imports ~3 MB (~1,000,000 Chinese chars)
  and GlassRead automatically stitches all parts into one seamless book!

Usage on Android Termux:
  python pack_book.py
"""

from html.parser import HTMLParser
from urllib.parse import unquote
import hashlib
import json
import os
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
import zlib

SUPPORTED_EXTS = {
    ".epub", ".txt", ".docx", ".md", ".markdown",
    ".html", ".htm", ".xhtml", ".fb2", ".zip",
}

SCAN_ROOTS = [
    "/sdcard/ReadEra/Books",
    "/sdcard/Books",
    "/sdcard/Download",
    "/sdcard/Documents",
]

DEFAULT_OUT_BASE = "/sdcard/Download/GlassRead"
# Leave plenty of margin under RayNeo's 128 KiB (131072 B) importFiles limit
# after ZIP header + glassread_part.json overhead (~1 KB).
MAX_PART_BYTES = 112 * 1024


class _HtmlTextExtractor(HTMLParser):
    BLOCK_TAGS = {
        "p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6",
        "blockquote", "section", "article", "tr", "hr",
    }
    SKIP_TAGS = {"script", "style", "head", "title"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in self.SKIP_TAGS:
            self.skip_depth += 1
        elif t in self.BLOCK_TAGS and self.skip_depth == 0:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in self.SKIP_TAGS and self.skip_depth > 0:
            self.skip_depth -= 1
        elif t in self.BLOCK_TAGS and self.skip_depth == 0:
            self.parts.append("\n")

    def handle_data(self, data):
        if self.skip_depth == 0:
            self.parts.append(data)

    def get_text(self):
        raw = "".join(self.parts)
        return normalize_text(raw)


def html_to_text(html_str: str) -> str:
    parser = _HtmlTextExtractor()
    parser.feed(html_str)
    parser.close()
    return parser.get_text()


def normalize_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\u3000", "  ")
    lines = [ln.rstrip() for ln in text.split("\n")]
    out = []
    blank_run = 0
    for ln in lines:
        if not ln.strip():
            blank_run += 1
            if blank_run <= 1:
                out.append("")
        else:
            blank_run = 0
            out.append(ln)
    return "\n".join(out).strip()


def decode_bytes_smart(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace")
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="replace")
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="replace")

    for enc in ("utf-8", "gb18030", "big5", "utf-16-le", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def extract_epub(path: str):
    with zipfile.ZipFile(path, "r") as zf:
        names = set(zf.namelist())
        opf_path = None
        if "META-INF/container.xml" in names:
            try:
                root = ET.fromstring(zf.read("META-INF/container.xml"))
                for elem in root.iter():
                    if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                        opf_path = elem.attrib["full-path"]
                        break
            except Exception:
                pass
        if not opf_path:
            for n in names:
                if n.lower().endswith(".opf"):
                    opf_path = n
                    break

        title = strip_ext(os.path.basename(path))
        spine_paths = []
        if opf_path and opf_path in names:
            opf_dir = posixpath.dirname(opf_path)
            opf_root = ET.fromstring(zf.read(opf_path))
            manifest = {}
            for elem in opf_root.iter():
                tag = elem.tag.split("}")[-1].lower()
                if tag == "title" and elem.text and elem.text.strip():
                    title = elem.text.strip()
                elif tag == "item":
                    iid = elem.attrib.get("id")
                    href = elem.attrib.get("href")
                    if iid and href:
                        decoded_href = unquote(href)
                        resolved = (
                            posixpath.normpath(posixpath.join(opf_dir, decoded_href))
                            if opf_dir
                            else decoded_href
                        )
                        manifest[iid] = resolved
            for elem in opf_root.iter():
                tag = elem.tag.split("}")[-1].lower()
                if tag == "itemref":
                    idref = elem.attrib.get("idref")
                    if idref and idref in manifest:
                        spine_paths.append(manifest[idref])

        if not spine_paths:
            def _nat_key(s: str):
                return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", s)]

            spine_paths = sorted(
                (
                    n for n in names
                    if n.lower().endswith((".xhtml", ".html", ".htm"))
                    and "nav" not in n.lower()
                    and "toc" not in n.lower()
                ),
                key=_nat_key,
            )

        chapters = []
        for sp in spine_paths:
            if sp not in names:
                continue
            html_str = decode_bytes_smart(zf.read(sp))
            txt = html_to_text(html_str)
            if txt:
                chapters.append(txt)
        return title, "\n\n".join(chapters)


def extract_docx(path: str):
    title = strip_ext(os.path.basename(path))
    with zipfile.ZipFile(path, "r") as zf:
        xml_bytes = zf.read("word/document.xml")
    root = ET.fromstring(xml_bytes)
    paragraphs = []
    for elem in root.iter():
        if elem.tag.endswith("}p") or elem.tag == "p":
            texts = []
            for sub in elem.iter():
                if (sub.tag.endswith("}t") or sub.tag == "t") and sub.text:
                    texts.append(sub.text)
            line = "".join(texts).strip()
            if line:
                paragraphs.append(line)
    return title, "\n\n".join(paragraphs)


def extract_fb2(path: str):
    title = strip_ext(os.path.basename(path))
    raw = decode_bytes_smart(open(path, "rb").read())
    try:
        root = ET.fromstring(raw.encode("utf-8"))
        for elem in root.iter():
            if elem.tag.endswith("book-title") and elem.text and elem.text.strip():
                title = elem.text.strip()
                break
        paras = []
        for elem in root.iter():
            tag = elem.tag.split("}")[-1].lower()
            if tag in ("p", "v", "subtitle"):
                t = "".join(elem.itertext()).strip()
                if t:
                    paras.append(t)
        return title, "\n\n".join(paras)
    except Exception:
        return title, html_to_text(raw)


def extract_ebook_text(path: str):
    ext = os.path.splitext(path)[1].lower()
    title = strip_ext(os.path.basename(path))

    if ext == ".epub":
        return extract_epub(path)
    if ext == ".docx":
        return extract_docx(path)
    if ext == ".fb2":
        return extract_fb2(path)
    if ext in (".html", ".htm", ".xhtml"):
        return title, html_to_text(decode_bytes_smart(open(path, "rb").read()))
    if ext == ".zip":
        with zipfile.ZipFile(path, "r") as zf:
            candidates = [
                n for n in zf.namelist()
                if not n.endswith("/") and os.path.splitext(n)[1].lower() in (".txt", ".md", ".html", ".htm")
            ]
            if not candidates:
                raise RuntimeError("ZIP 压缩包内未找到可阅读的文本文件")
            candidates.sort(key=lambda n: zf.getinfo(n).file_size, reverse=True)
            best = candidates[0]
            content = decode_bytes_smart(zf.read(best))
            if best.lower().endswith((".html", ".htm")):
                content = html_to_text(content)
            return strip_ext(os.path.basename(best)), normalize_text(content)

    # TXT / MD
    raw = open(path, "rb").read()
    text = normalize_text(decode_bytes_smart(raw))
    if ext in (".md", ".markdown"):
        text = re.sub(r"^#{1,6}\s+", "", text, flags=re.MULTILINE)
        text = re.sub(r"\*\*(.+?)\*\*", r"\1", text)
    return title, text


def strip_ext(name: str) -> str:
    return os.path.splitext(name)[0].strip() or "未命名书籍"


def safe_fs_name(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n]+', "_", name).strip(". ")
    return (cleaned[:40] or "book")


def pack_single_book(src_path: str, out_base: str):
    print(f"\n正在解析：{os.path.basename(src_path)} ...")
    title, text = extract_ebook_text(src_path)
    if not text.strip():
        raise RuntimeError("提取的正文内容为空")

    raw_bytes = text.encode("utf-8")
    compressor = zlib.compressobj(level=9, method=zlib.DEFLATED, wbits=31)
    gz_bytes = compressor.compress(raw_bytes) + compressor.flush()

    book_id = hashlib.sha256(f"{title}:{len(raw_bytes)}:{gz_bytes[:64]!r}".encode("utf-8")).hexdigest()[:16]
    total_parts = max(1, (len(gz_bytes) + MAX_PART_BYTES - 1) // MAX_PART_BYTES)
    safe_title = safe_fs_name(title)
    out_dir = os.path.join(out_base, safe_title)
    os.makedirs(out_dir, exist_ok=True)

    # Remove stale parts if re-packing the same book
    for old in os.listdir(out_dir):
        if old.endswith(".zip"):
            try:
                os.unlink(os.path.join(out_dir, old))
            except OSError:
                pass

    full_crc32 = zlib.crc32(raw_bytes) & 0xFFFFFFFF
    written_files = []
    for idx in range(total_parts):
        part_num = idx + 1
        chunk = gz_bytes[idx * MAX_PART_BYTES : (idx + 1) * MAX_PART_BYTES]
        part_crc32 = zlib.crc32(chunk) & 0xFFFFFFFF
        meta = {
            "v": 2,
            "bookId": book_id,
            "title": title,
            "part": part_num,
            "total": total_parts,
            "totalRawBytes": len(raw_bytes),
            "totalGzBytes": len(gz_bytes),
            "partCrc32": part_crc32,
            "fullCrc32": full_crc32,
        }
        part_name = f"{safe_title}.p{part_num:02d}of{total_parts:02d}.zip"
        part_path = os.path.join(out_dir, part_name)
        with zipfile.ZipFile(part_path, "w", compression=zipfile.ZIP_STORED) as zf:
            zf.writestr("glassread_part.json", json.dumps(meta, ensure_ascii=False))
            zf.writestr("payload.bin", chunk)
        written_files.append(part_path)

    raw_kb = max(1, len(raw_bytes) // 1024)
    gz_kb = max(1, len(gz_bytes) // 1024)
    ratio = len(raw_bytes) / max(1, len(gz_bytes))
    print("=" * 60)
    print(f"✓ 打包成功：《{title}》")
    print(f"  原始正文：{raw_kb} KB（约 {len(text)} 字）→ 压缩后：{gz_kb} KB（压缩比 {ratio:.1f}x）")
    print(f"  生成分片：{total_parts} 个（每个 ≤ 115 KB）")
    print(f"  保存目录：{out_dir}")
    print("-" * 60)
    if total_parts <= 8:
        print("下一步：打开「镜阅 → 书架」点「导入电子书 / 压缩书包」，")
        print(f"进入 Download/GlassRead/{safe_title}/ 全选这 {total_parts} 个 .zip 文件即可一键合并导入！")
    else:
        batches = (total_parts + 7) // 8
        print(f"下一步：打开「镜阅 → 书架」点「导入电子书 / 压缩书包」，")
        print(f"进入 Download/GlassRead/{safe_title}/ 分 {batches} 批（每次最多多选 8 个）选中所有 .zip，")
        print("镜阅会自动把全部分片拼成一整本书并立即投送到眼镜！")
    print("=" * 60)
    return written_files


def discover_books():
    found = []
    seen = set()
    for root in SCAN_ROOTS:
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            # Skip our own output folder and hidden dirs
            dirnames[:] = [
                d for d in dirnames
                if not d.startswith(".") and os.path.join(dirpath, d) != DEFAULT_OUT_BASE
            ]
            for fn in sorted(filenames):
                if fn.startswith("."):
                    continue
                _, ext = os.path.splitext(fn)
                if ext.lower() not in SUPPORTED_EXTS:
                    continue
                full = os.path.join(dirpath, fn)
                real = os.path.realpath(full)
                if real in seen:
                    continue
                seen.add(real)
                try:
                    size = os.path.getsize(full)
                except OSError:
                    size = 0
                found.append((full, size))
    found.sort(key=lambda item: os.path.basename(item[0]).lower())
    return found


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)

    out_base = os.environ.get("OUT_DIR") or (
        DEFAULT_OUT_BASE if os.path.isdir("/sdcard/Download") else os.path.join(os.getcwd(), "GlassRead")
    )

    if len(sys.argv) > 1:
        for arg in sys.argv[1:]:
            pack_single_book(arg, out_base)
        return

    books = discover_books()
    if not books:
        print("未在 /sdcard/ReadEra/Books、/sdcard/Books、/sdcard/Download、/sdcard/Documents 找到电子书。")
        print("用法：python pack_book.py /sdcard/你的路径/书名.epub")
        return

    print("=" * 60)
    print("镜阅 Reader · 离线大书打包器（支持 EPUB/TXT/DOCX/FB2/MD/HTML）")
    print("=" * 60)
    for i, (path, size) in enumerate(books, 1):
        kb = max(1, size // 1024)
        size_str = f"{kb / 1024:.1f} MB" if kb >= 1024 else f"{kb} KB"
        rel = path.replace("/sdcard/", "")
        print(f"  [{i}] {os.path.basename(path)} ({size_str})  -- {rel}")
    print("-" * 60)

    try:
        choice = input("请输入要打包的书籍编号（多个用逗号隔开，如 1,2；输入 all 打包全部）：").strip()
    except EOFError:
        return

    if not choice:
        return

    if choice.lower() == "all":
        targets = [b[0] for b in books]
    else:
        targets = []
        for token in re.split(r"[\s,，]+", choice):
            if token.isdigit():
                idx = int(token)
                if 1 <= idx <= len(books):
                    targets.append(books[idx - 1][0])

    if not targets:
        print("未选中有效编号。")
        return

    for t in targets:
        try:
            pack_single_book(t, out_base)
        except Exception as exc:
            print(f"✗ 打包失败 ({os.path.basename(t)}): {exc}")


if __name__ == "__main__":
    main()
