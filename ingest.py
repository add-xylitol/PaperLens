"""Fetch public documents, recover page order and build immutable source anchors."""

import io
import ipaddress
import re
import shutil
import socket
import subprocess
import threading
import time
import unicodedata
import zipfile
from urllib.parse import urljoin, urlsplit

import pymupdf as fitz
import requests
from bs4 import BeautifulSoup
from docx import Document
from docx.table import Table

from engine import Stopped

LIMIT = 40 * 1024**2
MAXPAGES = 150
PDF_LOCK = threading.Lock()


def normalize(url):
    url = url.strip()
    if re.fullmatch(r"(?:arxiv:\s*)?\d{4}\.\d{4,5}(?:v\d+)?", url, re.IGNORECASE):
        url = "https://arxiv.org/abs/" + url.split(":")[-1].strip()
    doi = re.fullmatch(r"(?:doi:\s*)?(10\.\d{4,9}/\S+)", url, re.IGNORECASE)
    if doi:
        url = "https://doi.org/" + doi[1]
    if "://" not in url and re.match(r"^[\w.-]+\.\w+/", url):
        url = "https://" + url
    u = urlsplit(url)
    if u.hostname in {"arxiv.org", "www.arxiv.org", "export.arxiv.org"}:
        m = re.match(r"^/(?:abs|pdf|html)/([\w./-]+)", u.path)
        if m:
            url = "https://arxiv.org/pdf/" + m[1].removesuffix(".pdf")
    return url


def public(url):
    u = urlsplit(url)
    if (
        len(url) > 4000
        or u.scheme not in ("https", "http")
        or not u.hostname
        or u.username is not None
        or u.password is not None
        or u.port not in (80, 443, None)
        or "\\" in url
        or "%" in u.hostname
    ):
        raise ValueError(
            "仅支持公开的 HTTP 或 HTTPS 文章地址，也可以输入 DOI 或 arXiv 编号。"
        )
    ips = socket.getaddrinfo(u.hostname, u.port or 443, 0, socket.SOCK_STREAM)
    for rec in ips:
        ip = ipaddress.ip_address(rec[4][0])
        if not ip.is_global or ip.is_multicast or ip.is_reserved:
            raise ValueError("只能读取公网地址，不能访问本机或内网。")


def fetch(url, stop):
    end = time.monotonic() + 90
    for _ in range(8):
        public(url)
        # Never pass ambient cookies or .netrc credentials to article sites.
        with requests.Session() as s:
            s.trust_env = False
            proxies = requests.utils.get_environ_proxies(url)
            with s.get(
                url,
                headers={
                    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
                    "Accept": "application/pdf,text/html,application/xhtml+xml,text/plain,*/*",
                },
                proxies=proxies,
                stream=True,
                timeout=(12, 30),
                allow_redirects=False,
            ) as r:
                if r.is_redirect:
                    url = urljoin(url, r.headers["Location"])
                    continue
                if r.status_code != 200:
                    raise ValueError(
                        f"链接返回 HTTP {r.status_code}，请检查地址或上传有权访问的全文。"
                    )
                chunks = bytearray()
                for piece in r.iter_content(65536):
                    if stop.is_set():
                        raise Stopped()
                    if len(chunks) + len(piece) > LIMIT:
                        raise ValueError("文件超过 40 MB，请压缩后重新上传。")
                    if time.monotonic() > end:
                        raise ValueError("下载用时过长，请下载原文件后上传。")
                    chunks.extend(piece)
                return bytes(chunks), r.headers.get("Content-Type", "").lower(), url
    raise ValueError("网页跳转次数过多，请提供直接链接。")


def webdoc(link, stop):
    raw, mime, url = fetch(normalize(link), stop)
    if b"%PDF-" in raw[:1024]:
        return raw, "pdf", url, ""
    if raw.startswith(b"PK") and (
        "wordprocessingml" in mime or urlsplit(url).path.lower().endswith(".docx")
    ):
        return raw, "docx", url, ""
    if "text/plain" in mime or "text/markdown" in mime:
        return raw, "txt", url, ""
    if "html" not in mime and b"<html" not in raw[:2048].lower():
        raise ValueError("链接没有返回 PDF、网页正文或文本。")
    if len(raw) > 10 * 1024**2:
        raise ValueError("网页体积过大，请改为上传原文件。")
    soup = BeautifulSoup(raw, "html.parser")
    for tag in soup.select(
        'meta[name=citation_pdf_url],link[type="application/pdf"],a[title="Download PDF"]'
    )[:3]:
        path = tag.get("content") or tag.get("href")
        if not path:
            continue
        try:
            pdf, _, final = fetch(urljoin(url, path), stop)
            if b"%PDF-" in pdf[:1024]:
                return pdf, "pdf", final, ""
        except (ValueError, requests.RequestException, OSError):
            pass
    for el in soup.select(
        "script,style,noscript,header nav,nav,footer,aside,form,button,dialog,iframe,svg,[hidden],.advertisement,.cookie-banner,.related-articles,.sidebar"
    ):
        el.decompose()
    h = soup.find("h1") or soup.title
    title = h.get_text(" ", strip=True)[:240] if h else ""
    body = (
        soup.select_one("article")
        or soup.select_one("[role=main],main,#content,.article-body")
        or soup.body
        or soup
    )
    for math in body.select("math"):
        ann = math.select_one('annotation[encoding="application/x-tex"]')
        if ann:
            math.replace_with(" $" + ann.get_text(strip=True) + "$ ")
    ls = []
    for e in body.select("h1,h2,h3,h4,h5,h6,p,blockquote,li,figcaption,pre,tr,dt,dd"):
        if e.find_parent(["tr", "li", "blockquote", "figcaption", "pre"]):
            continue
        line = e.get_text(" | " if e.name == "tr" else " ", strip=True)
        if line:
            ls.append(line)
    text = "\n\n".join(ls)
    if len(text) < 400:
        text = body.get_text("\n\n", strip=True)
    only_abstract = re.search(
        r"(?i)(?:^|\n)\s*(abstract|摘要)\b", text
    ) and not re.search(
        r"(?i)\b(introduction|methods|conclusion|results|discussion|background)\b|引言|方法|讨论|本文的",
        text,
    )
    gated = re.search(
        r"(?i)purchase (this |the )?article|access through your institution|log in to (read|view)|subscribe to (read|continue)|enable javascript and cookies|just a moment|登录后阅读全文|扫码登录",
        text,
    )
    if (
        len(text) < 400
        or (only_abstract and len(text) < 8500)
        or (gated and len(text) < 9500)
    ):
        raise ValueError(
            "此页面可能只有摘要、登录提示或动态内容，未取得可靠正文。请上传完整 PDF 或粘贴全文。"
        )
    return text.encode(), "html", url, title


def clean(text):
    s = (
        unicodedata.normalize("NFC", text)
        .replace("\xad", "")
        .replace("ﬁ", "fi")
        .replace("ﬂ", "fl")
    )
    s = re.sub(r"(?<=[a-z])-\n(?=[a-z])", "", s)
    s = re.sub(r"(?<=[\u3400-\u9fff])\n(?=[\u3400-\u9fff])", "", s)
    return re.sub(r"[\s\x00-\x08\x0b-\x1f]+", " ", s).strip()


def make_page(num, blocks, ocr=False):
    return {
        "n": num,
        "ocr": ocr,
        "blocks": [
            {"id": f"P{num}B{i}", "text": text, "box": box}
            for i, (text, box) in enumerate(blocks, 1)
        ],
    }


def order(raw, w):
    # Preserve full width headings between two-column bands.
    left = [b for b in raw if b[2] <= w * 0.515 and b[2] - b[0] > 0.24 * w]
    right = [b for b in raw if b[0] >= w * 0.485 and b[2] - b[0] > 0.24 * w]
    if min(len(left), len(right)) < 2:
        return raw
    out = []
    band = []

    def flush():
        out.extend(sorted(band, key=lambda b: (b[0] >= w * 0.485, b[1], b[0])))
        band.clear()

    for b in sorted(raw, key=lambda b: (b[1], b[0])):
        if b[0] < w * 0.38 and b[2] > w * 0.62:
            flush()
            out.append(b)
        else:
            band.append(b)
    flush()
    return out


def pdf_pages(raw, folder, progress, stop):
    if b"%%EOF" not in raw[-8192:]:
        raise ValueError("PDF 可能下载不完整，未找到结尾，请重新下载后上传。")
    with PDF_LOCK, fitz.open(stream=raw, filetype="pdf") as doc:
        if doc.needs_pass:
            raise ValueError("PDF 已加密，请解密后上传。")
        if not 1 <= len(doc) <= MAXPAGES:
            raise ValueError(f"支持 1 到 {MAXPAGES} 页的文章，更长的文件请拆分。")
        pages = []
        for i, page in enumerate(doc):
            if stop.is_set():
                raise Stopped()
            progress(f"读取 PDF · {i + 1} / {len(doc)}", 5 + round(12 * i / len(doc)))
            w, h = page.rect.width, page.rect.height
            if min(w, h) < 1:
                raise ValueError("PDF 页面尺寸异常。")
            scale = min(1700 / max(w, h), 4)
            pix = page.get_pixmap(
                matrix=fitz.Matrix(scale, scale), alpha=False, colorspace=fitz.csRGB
            )
            pix.save(str(folder / f"p{i + 1}.jpg"), jpg_quality=86)
            rows = []
            for b in page.get_text("blocks"):
                s = clean(b[4])
                if b[6] == 0 and s:
                    r = fitz.Rect(b[:4]) * page.rotation_matrix
                    rows.append([r.x0, r.y0, r.x1, r.y1, s])
            blocks = [
                (
                    b[4],
                    [
                        max(0, min(1, round(v, 5)))
                        for v in [b[0] / w, b[1] / h, b[2] / w, b[3] / h]
                    ],
                )
                for b in order(rows, w)
            ]
            ocr = len("".join(b[0] for b in blocks)) < 28
            if ocr and shutil.which("tesseract"):
                try:
                    q = subprocess.run(
                        [
                            "tesseract",
                            str(folder / f"p{i + 1}.jpg"),
                            "stdout",
                            "-l",
                            "chi_sim+eng",
                        ],
                        capture_output=True,
                        check=False,
                        timeout=55,
                    )
                    s = clean(q.stdout.decode("utf8", "replace"))
                    if s:
                        blocks = [(s, None)]
                except (OSError, subprocess.TimeoutExpired):
                    pass
            if not blocks:
                blocks = [("［未提取到文字，请以本页图像为准］", None)]
            pages.append(make_page(i + 1, blocks, ocr))
        return pages, clean(doc.metadata.get("title", "") or "")[:200]


def text_pages(raw, kind):
    if kind == "docx":
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            if sum(r.file_size for r in z.infolist()) > 120 * 1024**2:
                raise ValueError("Word 文档展开后过大，请导出 PDF。")
        parts = []
        for block in Document(io.BytesIO(raw)).iter_inner_content():
            if isinstance(block, Table):
                parts.extend(
                    " | ".join(c.text for c in row.cells) for row in block.rows
                )
            else:
                parts.append(block.text)
        s = "\n\n".join(parts)
    else:
        try:
            s = raw.decode("utf-8-sig")
        except UnicodeError:
            s = raw.decode("gb18030")
        if "\x00" in s:
            raise ValueError("请使用 UTF-8 文本或 PDF 文件。")
    if len(s) > 600000:
        raise ValueError("文本过长，请拆分后上传。")
    paragraphs = [clean(t) for t in s.splitlines() if t.strip()]
    if sum(map(len, paragraphs)) < 40:
        raise ValueError("正文过短或无法提取，请提供包含完整内容的文件。")
    pages = []
    blocks = []
    size = 0
    for par in paragraphs:
        while par:
            end = 1500
            if len(par) > end:
                m = list(re.finditer(r"[。！？；]|[.!?] ", par[:end]))
                if m and m[-1].end() > 650:
                    end = m[-1].end()
            bit, par = par[:end], par[end:]
            if size + len(bit) > 3400 or len(blocks) >= 35:
                pages.append(make_page(len(pages) + 1, blocks))
                blocks = []
                size = 0
            blocks.append((bit, None))
            size += len(bit)
    if blocks:
        pages.append(make_page(len(pages) + 1, blocks))
    if len(pages) > MAXPAGES:
        raise ValueError("分段数过多，请拆分后上传。")
    return pages, paragraphs[0][:160]


def ingest(folder, meta, progress, stop):
    title = ""
    url = ""
    if meta["kind"] == "url":
        progress("获取公开全文", 3)
        raw, kind, url, title = webdoc(meta["link"], stop)
        (folder / "input").write_bytes(raw)
    else:
        raw = (folder / "input").read_bytes()
        kind = meta["kind"]
    if kind == "pdf":
        if b"%PDF-" not in raw[:1024]:
            raise ValueError("无法识别 PDF 文件，请确认格式。")
        pages, t = pdf_pages(raw, folder, progress, stop)
    else:
        pages, t = text_pages(raw, kind)
    if any(sum(len(b["text"]) for b in p["blocks"]) > 48000 for p in pages):
        raise ValueError("单页文字层过密，建议打印成新 PDF 后重试。")
    return {
        "pages": pages,
        "format": kind,
        "resolved": url,
        "title": title or t or meta["name"],
        "details": [None] * len(pages),
    }
