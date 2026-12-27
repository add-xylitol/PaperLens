"""Local-only paper reader. Run python3 app.py --open."""

import argparse
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import uuid
import webbrowser
from concurrent import futures
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

import requests

from engine import (
    LEVEL,
    AnalysisError,
    Stopped,
    details,
    follow_up,
    overview,
    source,
    summarize_from_notes,
)
from ingest import LIMIT, ingest

ROOT = Path(__file__).resolve().parent
DATA = Path(os.getenv("PAPERLENS_DATA", str(ROOT / ".papers"))).resolve()
WEB = ROOT / "web"
lock = threading.RLock()
workers = futures.ThreadPoolExecutor(1, thread_name_prefix="document")
model = futures.ThreadPoolExecutor(2, thread_name_prefix="inference")
running = {}
busy = set()
catalog = {}
SHORT = (
    "id",
    "name",
    "title",
    "level",
    "state",
    "stage",
    "progress",
    "total",
    "done",
    "created",
    "format",
    "sample",
    "error",
    "hasOverview",
)


def load(path):
    return json.loads((path / "state.json").read_text())


def save(path, d):
    with lock:
        d["total"] = len(d.get("pages", []))
        d["done"] = sum(1 for x in d.get("details", []) if x)
        d["hasOverview"] = bool(d.get("overview"))
        tmp = path / "state.tmp"
        tmp.write_text(json.dumps(d, ensure_ascii=False))
        tmp.replace(path / "state.json")
        catalog[d["id"]] = {k: d[k] for k in SHORT if k in d}


def restore():
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    for p in DATA.glob("*/state.json"):
        if not re.fullmatch("[a-f0-9]{32}", p.parent.name):
            continue
        try:
            d = load(p.parent)
            if d["state"] in ("reading", "queue"):
                d.update(state="paused", stage="上次服务中断，可继续精读")
                save(p.parent, d)
            else:
                catalog[d["id"]] = {k: d[k] for k in SHORT if k in d}
        except (ValueError, KeyError, OSError):
            continue


def message(exc):
    if isinstance(exc, AnalysisError):
        return str(exc)
    if (
        isinstance(exc, requests.RequestException)
        or isinstance(exc, OSError)
        and not isinstance(exc, FileNotFoundError)
    ):
        return "读取失败，请检查链接、网络连接和可用空间，也可以上传本地文件。"
    if type(exc) == ValueError and re.search("[一-龥]", str(exc)):
        return str(exc)
    return "文件无法解析或任务意外中断。请检查文件是否完整、格式是否正确，再重试。"


def groups(pages):
    chunk = []
    length = 0
    for page in pages:
        n = len(source([page]))
        if chunk and (len(chunk) >= 4 or n + length > 19500):
            yield chunk
            chunk = []
            length = 0
        chunk.append(page)
        length += n
    if chunk:
        yield chunk


def analyze(path, stop):
    d = load(path)

    def step(text, value):
        if stop.is_set():
            raise Stopped()
        d.update(state="reading", stage=text, progress=value, error="")
        save(path, d)

    pending = {}
    try:
        if not d.get("pages"):
            step("正在准备文章", 2)
            d.update(ingest(path, d, step, stop))
        n = len(d["pages"])

        def update():
            done = sum(bool(x) for x in d["details"])
            stage = f"逐页精读 · {done} / {n}" if done < n else "正在归纳全文与核对证据"
            step(stage, 18 + round(67 * done / n) + (13 if d.get("overview") else 0))

        update()
        chunks = [
            g
            for g in groups(d["pages"])
            if not all(d["details"][p["n"] - 1] for p in g)
        ]
        if not d.get("overview") and not summarize_from_notes(d):
            pending[model.submit(overview, d, stop)] = None
        while chunks or pending:
            if stop.is_set():
                raise Stopped()
            while chunks and len(pending) < 2:
                group = chunks.pop(0)
                pending[model.submit(details, d, group, path, stop)] = group
            complete, _ = futures.wait(
                pending, return_when=futures.FIRST_COMPLETED, timeout=1
            )
            for f in complete:
                group = pending.pop(f)
                value = f.result()
                if group is None:
                    d.update(overview=value, title=value["title"])
                else:
                    for row in value:
                        d["details"][row["number"] - 1] = row
                update()
        if not d.get("overview"):
            v = model.submit(overview, d, stop).result()
            d.update(overview=v, title=v["title"])
        if stop.is_set():
            raise Stopped()
        if not all(d["details"]):
            raise AnalysisError("有页面尚未讲解，请继续精读。")
        d.update(progress=100, state="ready", stage="精读完成", error="")
    except Stopped:
        d.update(state="paused", stage="已暂停，可继续精读", error="")
    except Exception as exc:  # noqa: BLE001 — Convert failures at the job or HTTP boundary.
        d.update(state="error", stage="处理未完成", error=message(exc))
    finally:
        stop.set()
        for f in pending:
            f.cancel()
        futures.wait(pending, timeout=8)
        with lock:
            save(path, d)
            running.pop(d["id"], None)


def enqueue(d):
    uid = d["id"]
    path = DATA / uid
    with lock:
        if uid in running or uid in busy:
            raise ValueError("这篇文章正在处理。")
        d.update(state="queue", stage="等待处理", error="")
        save(path, d)
        running[uid] = threading.Event()
        workers.submit(analyze, path, running[uid])


def create(kind, name, body, level, focus):
    if kind not in ("txt", "md", "pdf", "url", "docx") or level not in LEVEL:
        raise ValueError("请选择支持的文件格式和精读方式。")
    if not body:
        raise ValueError("没有收到内容。")
    uid = uuid.uuid4().hex
    p = DATA / uid
    d = {
        "id": uid,
        "kind": kind,
        "name": name[:220],
        "created": int(time.time() * 1000),
        "progress": 0,
        "focus": focus[:300],
        "level": level,
        "questions": [],
        "translations": {},
    }
    if kind == "url":
        if len(body) > 6000:
            raise ValueError("链接过长。")
        d.update(link=body.decode().strip(), name=body.decode().strip()[:220])
    p.mkdir(mode=0o700)
    if kind != "url":
        (p / "input").write_bytes(body)
    enqueue(d)
    return uid


def extra(uid, body, translate):
    p = DATA / uid
    with lock:
        if uid in busy or uid in running:
            raise ValueError("这篇文章还有任务在处理，请稍后再试。")
        d = load(p)
        num = body.get("page")
        q = body.get("question", "").strip()
        if d["state"] != "ready" or type(num) != int or not 1 <= num <= d["total"]:
            raise ValueError("请等待全篇精读完成。")
        if translate and str(num) in d["translations"]:
            return d
        if not translate and not 1 <= len(q) <= 1200:
            raise ValueError("问题应为 1–1200 字。")
        busy.add(uid)
    try:
        answer = model.submit(
            follow_up, d, p, num, q, threading.Event(), translate
        ).result()
        if translate:
            d["translations"][str(num)] = answer
        else:
            d["questions"].append(dict(question=q, page=num, **answer))
        save(p, d)
        return d
    finally:
        with lock:
            busy.discard(uid)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def output(self, payload, status=200, typ="application/json; charset=utf-8"):
        if not isinstance(payload, bytes):
            payload = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", typ)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header(
            "Cache-Control", "no-store" if self.path.startswith("/api/") else "no-cache"
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        )
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(payload)

    def file(self, path):
        if not path.is_file():
            return self.output({"error": "文件不存在"}, 404)
        return self.output(
            path.read_bytes(),
            typ=mimetypes.guess_type(path.name)[0] or "application/octet-stream",
        )

    def do_POST(self):
        self.route(True)

    def do_GET(self):
        self.route(False)

    def route(self, post):
        try:
            self.handle_request(post)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:  # noqa: BLE001 — Convert failures at the job or HTTP boundary.
            self.output({"error": message(exc)}, 400)

    def handle_request(self, post):
        host = self.headers.get("Host")
        if host not in (
            f"127.0.0.1:{self.server.server_port}",
            f"localhost:{self.server.server_port}",
        ) or (
            post
            and (
                self.headers.get("X-PaperLens") != "1"
                or self.headers.get("Origin", "http://" + host) != "http://" + host
            )
        ):
            return self.output({"error": "只允许本机网页访问。"}, 403)
        route = urlsplit(self.path).path
        if post:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 <= length <= LIMIT:
                return self.output({"error": "文件不能超过 40 MB。"}, 413)
            self.connection.settimeout(90)
            raw = self.rfile.read(length)
            if route == "/api/jobs":

                def hdr(key):
                    return unquote(self.headers.get("X-" + key, ""))

                uid = create(hdr("Kind"), hdr("Name"), raw, hdr("Level"), hdr("Focus"))
                return self.output({"id": uid})
        elif route == "/api/jobs":
            with lock:
                jobs = sorted(catalog.values(), key=lambda d: -d["created"])
            return self.output(
                {
                    "jobs": jobs,
                    "codex": bool(shutil.which("codex")),
                    "ocr": bool(shutil.which("tesseract")),
                }
            )
        elif route == "/api/health":
            return self.output({"service": "PaperLens", "version": 1})
        elif not route.startswith("/api/"):
            path = (WEB / (route.removeprefix("/") or "index.html")).resolve()
            if path.is_relative_to(WEB):
                return self.file(path)
        m = re.fullmatch(r"/api/([a-f0-9]{32})(?:/([a-z0-9.]+))?", route)
        if not m or m[1] not in catalog:
            return self.output({"error": "没有找到这篇文章。"}, 404)
        uid, op = m.groups()
        p = DATA / uid
        if not post:
            if not op:
                return self.output(load(p))
            if re.fullmatch(r"p\d+\.jpg", op):
                return self.file(p / op)
            if op == "source.pdf" and catalog[uid].get("format") == "pdf":
                return self.output((p / "input").read_bytes(), typ="application/pdf")
        elif op in ("ask", "translate"):
            return self.output(extra(uid, json.loads(raw), op == "translate"))
        elif post:
            with lock:
                if op == "pause":
                    if uid in running:
                        running[uid].set()
                elif uid in busy or uid in running:
                    raise ValueError("请等待本次处理结束或先暂停。")
                elif op == "resume":
                    d = load(p)
                    if d["state"] in ("paused", "error"):
                        enqueue(d)
                elif op == "delete":
                    shutil.rmtree(p)
                    catalog.pop(uid, None)
                else:
                    return self.output({"error": "没有此操作"}, 404)
            return self.output({"ok": True})
        return self.output({"error": "无效请求"}, 404)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8736)
    ap.add_argument("--open", action="store_true")
    args = ap.parse_args()
    os.umask(0o077)
    home = f"http://127.0.0.1:{args.port}/"
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError:
        with requests.Session() as s:
            s.trust_env = False
            if (
                s.get(home + "api/health", timeout=3).json().get("service")
                != "PaperLens"
            ):
                raise
        if args.open:
            webbrowser.open(home)
    else:
        restore()
        print("PaperLens  " + home, flush=True)
        if args.open:
            threading.Timer(0.5, webbrowser.open, args=(home,)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            with lock:
                for flag in running.values():
                    flag.set()
            httpd.server_close()
