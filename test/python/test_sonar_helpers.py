import importlib.util
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))


def load_script(name):
    spec = importlib.util.spec_from_file_location(name.replace(".py", ""), SCRIPTS_DIR / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pdf_ocr = load_script("pdf-ocr.py")
prose_style = load_script("prose_style.py")


class FakeCrop:
    def __init__(self, bounds):
        self.bounds = bounds

    def getbbox(self):
        return self.bounds


class FakeCommaInk:
    height = 100

    def __init__(self):
        self.glyphs = {
            (0, 40): (0, 20, 40, 80),
            (50, 80): (0, 0, 30, 30),
            (100, 120): (0, 50, 20, 78),
            (130, 160): (0, 0, 30, 30),
            (170, 210): (0, 20, 40, 80),
            (220, 230): (0, 40, 10, 50),
        }
        self.projection = [0] * 230
        for (left, right) in self.glyphs:
            self.projection[left:right] = [1] * (right - left)

    def getprojection(self):
        return (self.projection, [])

    def crop(self, box):
        left, _, right, _ = box
        return FakeCrop(self.glyphs[(left, right)])


class FakePage:
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def close(self):
        pass


class FakePdf:
    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def __getitem__(self, _index):
        return FakePage()


class FakeBuffer:
    value = b""


class FakeText:
    def __init__(self):
        self.index = 0

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def close(self):
        pass

    @staticmethod
    def count_chars():
        return 3

    @staticmethod
    def get_charbox(_index):
        return (0, 0, 10, 10)


class FakeDocumentPage:
    @staticmethod
    def get_rotation():
        return 0

    @staticmethod
    def get_bbox():
        return (0, 0, 100, 100)

    @staticmethod
    def get_textpage():
        return FakeText()


class TestPdfOcrHelpers(unittest.TestCase):
    def test_classifies_quote_comma_and_plus_glyphs(self):
        self.assertFalse(pdf_ocr.comma_space_after(FakeCommaInk()))

    def test_builds_prose_style_layout_for_present_and_absent_evidence(self):
        bbox = {"x": 0, "y": 0, "width": 1, "height": 1}
        jobs = [
            {"id": "label", "page": 1, "kind": "prose-style", "bbox": bbox, "label": "A"},
            {"id": "absent", "page": 1, "kind": "prose-style", "bbox": bbox},
            {"id": "quote", "page": 1, "kind": "prose-style", "bbox": bbox, "quote": True},
        ]
        pdfium = SimpleNamespace(PdfDocument=lambda _path: FakePdf())
        with patch.dict(sys.modules, {"pypdfium2": pdfium}), patch.object(
            pdf_ocr, "page_image", return_value=SimpleNamespace(width=100, height=100)
        ), patch.object(pdf_ocr, "source_characters", return_value=[]), patch.object(
            pdf_ocr, "list_label_style", return_value="numbered"
        ), patch.object(pdf_ocr, "margin_rule", return_value=True), patch.object(
            pdf_ocr, "italic_example", return_value=False
        ):
            result = pdf_ocr.inspect_layout("book.pdf", jobs)
        self.assertEqual([item["id"] for item in result], ["label", "quote"])
        self.assertEqual(result[0]["label"], "numbered")
        self.assertTrue(result[1]["quote"])

    def test_extracts_italic_bold_and_plain_font_styles(self):
        names = [b"Italic", b"Bold", b"Regular"]

        class Raw:
            @staticmethod
            def FPDFText_GetUnicode(_text, index):
                return ord("abc"[index])

            @staticmethod
            def FPDFText_GetFontInfo(_text, index, buffer, _size, _font_name):
                if buffer is None:
                    return len(names[index]) + 1
                buffer.value = names[index]
                return len(names[index]) + 1

        pdfium = SimpleNamespace(PdfiumError=RuntimeError, raw=Raw)
        with patch.dict(sys.modules, {"pypdfium2": pdfium}), patch.object(
            prose_style, "create_string_buffer", side_effect=lambda _size: FakeBuffer()
        ):
            result = prose_style.source_characters(FakeDocumentPage())
        self.assertEqual([character[-1] for character in result], ["italic", "bold", None])


if __name__ == "__main__":
    unittest.main()
