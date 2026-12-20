"""Recover prose layout cues using the rendered page and its optional text layer."""

from contextlib import closing
from ctypes import create_string_buffer
from itertools import groupby
import unicodedata


def spans(values, wanted=1, minimum=1):
    start = 0
    for value, group in groupby(values):
        end = start + sum(1 for _ in group)
        if value == wanted and end - start >= minimum:
            yield start, end
        start = end


def italic_gain(glyphs):
    pixels = glyphs.load()
    points = [(x, y) for y in range(glyphs.height) for x in range(glyphs.width) if pixels[x, y]]
    if not points:
        return 0

    def stroke_alignment(slope):
        # Deskew the black pixels and measure the alignment of vertical strokes.
        totals = [0] * (glyphs.width + 2 * glyphs.height)
        for x, y in points:
            totals[x + glyphs.height + round(y * slope)] += 1
        return sum(count * count for count in totals)

    forward = max(stroke_alignment(.125), stroke_alignment(.25))
    straight = max(stroke_alignment(0), stroke_alignment(-.125))
    return forward / straight


def source_characters(page):
    from pypdfium2 import PdfiumError, raw

    if page.get_rotation():
        return []
    left, bottom, right, top = page.get_bbox()
    if right <= left or top <= bottom:
        return []
    try:
        text_page = page.get_textpage()
    except PdfiumError:
        return []
    characters = []
    with closing(text_page) as text:
        for index in range(text.count_chars()):
            value = raw.FPDFText_GetUnicode(text, index)
            if not value or value > 0x10ffff or chr(value).isspace():
                continue
            try:
                x0, y0, x1, y1 = text.get_charbox(index)
            except PdfiumError:
                continue
            if x1 <= x0 or y1 <= y0:
                continue
            size = raw.FPDFText_GetFontInfo(text, index, None, 0, None)
            font = create_string_buffer(size)
            if size:
                raw.FPDFText_GetFontInfo(text, index, font, size, None)
            name = font.value.lower()
            style = None
            if b"italic" in name or b"oblique" in name:
                style = "italic"
            elif b"bold" in name:
                style = "bold"
            characters.append((chr(value), (x0 - left) / (right - left), (x1 - left) / (right - left),
                               (top - (y0 + y1) / 2) / (top - bottom), style))
    return characters


def compact(text):
    return "".join(unicodedata.normalize("NFKC", text).split()).replace("“", '"').replace("”", '"').replace("’", "'")


def layer_label(characters, line_box, label):
    left, top, right, bottom = line_box
    row = sorted((ch for ch in characters if left <= (ch[1] + ch[2]) / 2 <= right
                  and top - .002 <= ch[3] <= bottom + .002), key=lambda ch: ch[1])
    if row and row[0][0] in "•-*+":
        row = row[1:]
    marker = label.get("marker", "")
    if (marker.endswith((".", ")")) or label.get("exercise")) and "".join(ch[0] for ch in row[:len(marker)]) == marker:
        row = row[len(marker):]
    source = "".join(ch[0] for ch in row)
    prefix = compact(label["text"])
    following = compact(label["after"])[:8]
    if len(following) < 5:
        return None
    for index, ch in enumerate(row[:-1]):
        if (ch[0] != ":" or abs(index + 1 - len(prefix)) > 2 or
                not compact(source[index + 1:]).startswith(following)):
            continue
        letters = [item for item in row[:index] if item[0].isalpha()]
        for style in ("italic", "bold"):
            if (compact(source[:index + 1]) == prefix and letters and
                    sum(item[4] == style for item in letters) >= len(letters) * .9 and
                    not any(item[4] == style for item in row[index + 1:index + 8] if item[0].isalpha())):
                return (row[0][1], (ch[2] + row[index + 1][1]) / 2, style)
        return (row[0][1], (ch[2] + row[index + 1][1]) / 2, None)
    return None


def compare_label(ink, label_left, label_right, body_left):
    from PIL import ImageFilter

    if label_right - label_left < 1.7 * ink.height or ink.width - body_left < 3 * ink.height:
        return None
    prefix = ink.crop((label_left, 0, label_right, ink.height))
    body = ink.crop((body_left, 0, min(ink.width, body_left + 12 * ink.height), ink.height))
    label_gain, body_gain = italic_gain(prefix), italic_gain(body)
    if label_gain >= 1.035 and body_gain < 1.005 and label_gain >= body_gain * 1.07:
        return "italic"

    def solid_ink_fraction(part):
        dark = part.histogram()[255]
        return part.filter(ImageFilter.MinFilter(3)).histogram()[255] / dark if dark else 0

    weight, body_weight = solid_ink_fraction(prefix), solid_ink_fraction(body)
    if weight >= .16 and weight >= body_weight + .09 and weight >= body_weight * 1.7:
        return "bold"
    return None


def list_label_style(image, region, label, characters, make_ink):
    left, top, right, _ = region
    ink = make_ink(image.crop(region))
    row = next(spans(ink.getprojection()[1], minimum=round(image.height * .006)), None)
    if not row:
        return None
    y0, y1 = row
    ink = ink.crop((0, y0, ink.width, y1))
    source = layer_label(characters, (left / image.width, (top + y0) / image.height,
                                     right / image.width, (top + y1) / image.height), label)
    if source:
        start, end, style = source
        if style:
            return style
        start, end = max(0, round(start * image.width) - left), round(end * image.width) - left
        return compare_label(ink, start, end, end)

    # With no matching text layer, sample inside the label and further into the body.
    runs = list(spans(ink.getprojection()[0]))
    if label.get("exercise"):
        return None
    if len(runs) < 2:
        return None
    (bullet_left, bullet_right), (start, _) = runs[:2]
    if bullet_right - bullet_left > ink.height * .6 or start - bullet_right < ink.height * .65:
        return None
    end = start + round(len(compact(label["text"])) * ink.height * .4)
    body_start = start + round(len(label["text"]) * ink.height * .6)
    return compare_label(ink, start, end, body_start)


def italic_example(image, region, make_ink):
    ink = make_ink(image.crop(region))
    bounds = ink.getbbox()
    if not bounds or len(list(spans(ink.getprojection()[1], minimum=4))) != 1:
        return False
    glyphs = ink.crop(bounds)
    return glyphs.width >= 4 * glyphs.height and italic_gain(glyphs) > 1.045


def margin_rule(image, box, make_ink):
    left = max(0, int((box["x"] - .075) * image.width))
    right = min(image.width, round((box["x"] + .11) * image.width))
    top = int(box["y"] * image.height)
    bottom = min(image.height, round((box["y"] + min(box["height"], .062)) * image.height))
    if right <= left or bottom <= top:
        return False
    ink = make_ink(image.crop((left, top, right, bottom)))
    runs = list(spans(ink.getprojection()[0]))
    if len(runs) < 2:
        return False
    (start, end), (next_start, _) = runs[:2]
    bar = ink.crop((start, 0, end, ink.height))
    bounds = bar.getbbox()
    height = bounds[3] - bounds[1] if bounds else 0
    return (image.height * .018 <= height <= image.height * .046 and
            image.width * .0025 <= bar.width <= image.width * .011 and height >= 3.5 * bar.width and
            next_start - end >= image.width * .02 and
            bar.histogram()[255] >= .75 * bar.width * height and
            left + start <= (box["x"] + .02) * image.width and
            bounds is not None and bounds[1] <= image.height * .012)
