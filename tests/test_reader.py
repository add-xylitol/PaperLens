import functools
import io
import operator
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import docx
import pymupdf

import app
import engine
import ingest


class ReaderTests(unittest.TestCase):
    def setUp(self):
        self.stop = threading.Event()
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.folder = Path(root.name)

    def test_formats(self):
        f = docx.Document()
        f.add_paragraph(
            "This is a teaching article. We include evidence in a small table."
        )
        f.add_table(1, 1).cell(0, 0).text = "measured value 42"
        b = io.BytesIO()
        f.save(b)
        p, _ = ingest.text_pages(b.getvalue(), "docx")
        self.assertIn("measured value 42", engine.source(p))
        text = "第一节\n" + "有关阅读方法的一段测试文本。" * 900 + "最后一句"
        pp, _ = ingest.text_pages(text.encode(), "txt")
        self.assertGreater(len(pp), 2)
        self.assertEqual(
            "".join(b["text"] for x in pp for b in x["blocks"]), text.replace("\n", "")
        )
        self.assertEqual(functools.reduce(operator.iadd, app.groups(pp), []), pp)

    def test_url(self):
        self.assertEqual(
            ingest.normalize("arXiv:1706.03762v7"), "https://arxiv.org/pdf/1706.03762v7"
        )
        self.assertEqual(
            ingest.normalize("10.1234/example"), "https://doi.org/10.1234/example"
        )
        for wrong in [
            "file:///tmp/a",
            "http://localhost",
            "http://127.0.0.1",
            "http://[::1]/",
            "http://192.168.1.1",
            "https://example.org:8080",
            "https://user@example.org",
        ]:
            with self.assertRaises(ValueError):
                ingest.public(wrong)

        def test(html):
            with patch(
                "ingest.fetch",
                return_value=(html.encode(), "text/html", "https://example.com"),
            ):
                return ingest.webdoc("https://example.com", self.stop)

        with self.assertRaises(ValueError):
            test(
                "<article><h2>Abstract</h2><p>"
                + "abstract text " * 80
                + "</p></article>"
            )
        data = test(
            '<meta charset="utf-8"><article><h1>文章</h1><nav>其他</nav><p>'
            + "正文部分。" * 130
            + "</p></article>"
        )[0].decode()
        self.assertIn("正文部分", data)
        self.assertNotIn("其他", data)

    def test_pdf_and_scan(self):
        pdf = pymupdf.open()
        p = pdf.new_page()
        p.insert_text(
            (40, 100),
            "A full page with real searchable text is read directly.",
            fontsize=18,
        )
        pic = p.get_pixmap()
        q = pdf.new_page()
        q.insert_image(q.rect, pixmap=pic)
        pages, _ = ingest.pdf_pages(
            pdf.tobytes(), self.folder, lambda *_: None, self.stop
        )
        self.assertFalse(pages[0]["ocr"])
        self.assertTrue(pages[1]["ocr"])
        self.assertTrue(engine.summarize_from_notes({"pages": pages}))
        self.assertEqual(pages[1]["blocks"][0]["id"], "P2B1")
        self.assertTrue((self.folder / "p2.jpg").exists())
        if shutil.which("tesseract"):
            self.assertIn("page", pages[1]["blocks"][0]["text"])
        with self.assertRaises(ValueError):
            ingest.pdf_pages(
                pdf.tobytes()[:-1000], self.folder, lambda *_: None, self.stop
            )
        pdf.close()

    def test_resume(self):
        uid = "a" * 32
        p = self.folder / uid
        p.mkdir()
        pages = [ingest.make_page(i, [(f"Sample page {i}", None)]) for i in range(1, 6)]

        def row(num):
            return {"number": num, "title": "Example", "items": [{"ref": f"P{num}B1"}]}

        d = {
            "id": uid,
            "state": "reading",
            "level": "deep",
            "pages": pages,
            "overview": {"title": "Example"},
            "details": [row(i) for i in range(1, 5)] + [None],
            "progress": 60,
        }
        with (
            patch.object(app, "DATA", self.folder),
            patch.object(app, "catalog", {}),
            patch.object(app, "details", return_value=[row(5)]) as call,
        ):
            app.save(p, d)
            app.restore()
            self.assertEqual(app.load(p)["state"], "paused")
            app.analyze(p, self.stop)
            self.assertEqual([x["n"] for x in call.call_args.args[1]], [5])
            saved = app.load(p)
            self.assertEqual(saved["state"], "ready")
            self.assertEqual(saved["done"], 5)

    def test_reject_false_anchor(self):
        pg = ingest.make_page(1, [("some source", None)])
        data = {"pages": [pg], "level": "plain"}
        with (
            patch.object(
                engine,
                "_call",
                return_value={"pages": [{"number": 1, "items": [{"ref": "P2B1"}]}]},
            ),
            patch.object(self.stop, "wait"),
            self.assertRaises(engine.AnalysisError),
        ):
            engine.details(data, [pg], self.folder, self.stop)


if __name__ == "__main__":
    unittest.main()
