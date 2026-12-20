"""Local PDF rendering and GLM-OCR entry points used by pdf2epub."""

from contextlib import closing
import importlib.util
from itertools import groupby
import json
import math
import os
from pathlib import Path
import sys

from prose_style import italic_example, italic_gain, list_label_style, margin_rule, source_characters, spans


GLM_MODEL = "mlx-community/GLM-OCR-bf16"
GLM_REVISION = "24f15402e83baa0a80eeeaecf5480e172abc6f2e"
GLM_FILES = (
    "chat_template.jinja",
    "config.json",
    "generation_config.json",
    "model.safetensors",
    "model.safetensors.index.json",
    "preprocessor_config.json",
    "processor_config.json",
    "tokenizer.json",
    "tokenizer_config.json",
)


def page_image(pdf, number, dpi):
    with closing(pdf[number - 1]) as page, closing(page.render(scale=dpi / 72)) as bitmap:
        return bitmap.to_pil().convert("RGB")


def render(pdf_path, jobs):
    import pypdfium2 as pdfium
    from PIL import Image, ImageChops

    with pdfium.PdfDocument(pdf_path) as pdf:
        current_page = None
        for job in sorted(jobs, key=lambda item: (item["page"], item["dpi"])):
            key = (job["page"], job["dpi"])
            if current_page != key:
                image = page_image(pdf, *key)
                current_page = key
            cropped = image
            if "crop" in job:
                left, top, right, bottom = pixel_box(image, job["crop"])
                if right <= left or bottom <= top:
                    raise ValueError(f"Empty crop on page {key[0]}")
                cropped = image.crop((left, top, right, bottom))
            if job.get("trimWhitespace"):
                white = Image.new("RGB", cropped.size, "white")
                bounds = ImageChops.difference(cropped, white).convert("L").point(
                    lambda value: 255 if value > 10 else 0
                ).getbbox()
                if bounds:
                    cropped = cropped.crop(bounds)
                    padded = Image.new("RGB", (cropped.width + 24, cropped.height + 24), "white")
                    padded.paste(cropped, (12, 12))
                    cropped = padded
            output = Path(job["outputPath"])
            output.parent.mkdir(parents=True, exist_ok=True)
            cropped.save(output, format="PNG")


def pixel_box(image, box):
    x, y = box["x"], box["y"]
    return (
        max(0, math.floor(x * image.width)),
        max(0, math.floor(y * image.height)),
        min(image.width, math.ceil((x + box["width"]) * image.width)),
        min(image.height, math.ceil((y + box["height"]) * image.height)),
    )


def region(image, x0, y0, x1, y1):
    pad_x, pad_y = max(1, round(image.width * .004)), max(1, round(image.height * .002))
    left, top = max(0, x0 - pad_x), max(0, y0 - pad_y)
    right, bottom = min(image.width, x1 + pad_x), min(image.height, y1 + pad_y)
    return {"x": left / image.width, "y": top / image.height,
            "width": (right - left) / image.width, "height": (bottom - top) / image.height}


def ink_mask(image):
    return image.convert("L").point(lambda gray: 255 if gray < 175 else 0)


def code_columns(image, box):
    x0, y0, x1, y1 = pixel_box(image, box)
    if x1 <= x0 or y1 <= y0:
        return None
    ink = ink_mask(image.crop((x0, y0, x1, y1)))
    projection, _ = ink.getprojection()
    # Require a clear interior gap and several lines of text on both sides.
    gutters = sorted(
        ((left, right) for left, right in spans(projection, 0, ink.width * .065)
         if left >= ink.width * .22 and right <= ink.width * .78),
        key=lambda gap: gap[1] - gap[0], reverse=True,
    )
    for left, right in gutters:
        left_ink = ink.crop((0, 0, left, ink.height))
        right_ink = ink.crop((right, 0, ink.width, ink.height))
        left_box, right_box = left_ink.getbbox(), right_ink.getbbox()
        if not left_box or not right_box:
            continue
        if abs(left_box[1] - right_box[1]) > image.height * .015:
            continue
        sides = ((left_ink, left_box), (right_ink, right_box))
        if any(
            bounds[2] - bounds[0] < ink.width * .18 or
            len(list(spans(side.getprojection()[1], 1, image.height * .004))) < 3
            for side, bounds in sides
        ):
            continue
        return {
            "left": region(image, x0 + left_box[0], y0 + left_box[1],
                           x0 + left_box[2], y0 + left_box[3]),
            "right": region(image, x0 + right + right_box[0], y0 + right_box[1],
                            x0 + right + right_box[2], y0 + right_box[3]),
        }
    return None


def numbered_code_tail(image, job):
    # The last paragraph can be inside the code box. Require a continuous
    # line-number gutter up to the final code row, then prose crossing it.
    x0, y0, x1, y1 = pixel_box(image, job["bbox"])
    ink = ink_mask(image.crop((x0, y0, x1, y1)))
    rows = ink_rows(ink, image.height)
    present = job["lineHasText"]
    count = len(present)
    if not 1 <= len(rows) - count <= 8:
        return None
    code = [(i, rows[i]) for i, has_text in enumerate(present) if has_text]
    if len(code) < 3 or any(not value and rows[i][2] > image.width * .035
                            for i, value in enumerate(present)):
        return None
    gutter = line_number_gutter(ink, code, image.width)
    if not gutter:
        return None
    first = rows[count]
    if (first[1] - rows[count - 1][3] < image.height * .004 or
            first[2] - first[0] < ink.width * .45 or
            not ink.crop((gutter[0], first[1], gutter[1], first[3])).getbbox()):
        return None
    return {"region": region(image, x0, y0 + first[1], x1, y0 + rows[-1][3])}


def trailing_text(image, job):
    embedded = numbered_code_tail(image, job)
    if embedded or "followingTop" not in job:
        return embedded
    box, following_top = job["bbox"], job["followingTop"]
    # Inspect the last few rows of a large code box and the gap to the next
    # recognized block. MinerU may include a missed line inside the code box.
    bottom = box["y"] + box["height"]
    top = max(box["y"], bottom - .075)
    left = max(0, box["x"] - .008)
    right = min(1, box["x"] + box["width"] + .008)
    limit = following_top - .003
    if limit <= top:
        return None
    x0, y0, x1, y1 = pixel_box(image, {"x": left, "y": top, "width": right - left, "height": limit - top})
    ink = ink_mask(image.crop((x0, y0, x1, y1)))
    rows = list(spans(ink.getprojection()[1], 1, image.height * .004))
    if len(rows) < 2:
        return None
    start, end = rows[-1]
    prior_start, prior_end = rows[-2]
    if not image.height * .006 <= end - start <= image.height * .022 or start - prior_end < image.height * .004:
        return None
    row = ink.crop((0, start, ink.width, end)).getbbox()
    prior = ink.crop((0, prior_start, ink.width, prior_end)).getbbox()
    if not row or not prior:
        return None
    width = row[2] - row[0]
    if width < ink.width * .45 or prior[2] - prior[0] > width * .65 or row[0] > ink.width * .12:
        return None
    return {"region": region(image, x0 + row[0], y0 + start, x0 + row[2], y0 + end)}


def ink_rows(ink, page_height):
    rows = []
    for start, end in spans(ink.getprojection()[1], 1, page_height * .003):
        bounds = ink.crop((0, start, ink.width, end)).getbbox()
        if bounds:
            rows.append((bounds[0], start, bounds[2], end))
    return rows


def aligned_code_rows(image, job):
    x0, y0, x1, y1 = pixel_box(image, job["bbox"])
    if x1 <= x0 or y1 <= y0:
        return None
    ink = ink_mask(image.crop((x0, y0, x1, y1)))
    indices = [index for index, present in enumerate(job["lineHasText"]) if present]
    rows = ink_rows(ink, image.height)
    if job.get("verifySource") and len(rows) > len(job["lineHasText"]) and numbered_code_tail(image, job):
        rows = rows[:len(job["lineHasText"])]

    if len(rows) == len(job["lineHasText"]) and all(
        present or (right <= image.width * .035)
        for present, (_, _, right, _) in zip(job["lineHasText"], rows)
    ):
        # Printed line numbers can leave a small mark on otherwise blank rows.
        rows = [rows[index] for index in indices]
    if len(rows) != len(indices):
        return None
    return ink, x0, y0, list(zip(indices, rows))


def comma_space_after(ink):
    # A comma sits below the paired quote marks. Distinguish a glyph gap from a character cell.
    height = ink.height
    glyphs = []
    for left, right in spans(ink.getprojection()[0]):
        bounds = ink.crop((left, 0, right, height)).getbbox()
        if not bounds:
            continue
        _, top, _, bottom = bounds
        kind = None
        if top <= .2 * height and bottom <= .48 * height:
            kind = "quote"
        elif top >= .50 * height and bottom >= .78 * height:
            kind = "comma"
        elif (.16 * height <= top <= .37 * height and .60 * height <= bottom <= .84 * height
              and .3 * height <= right - left <= .75 * height):
            kind = "plus"
        if glyphs and kind == "quote" and glyphs[-1][2] == kind and left - glyphs[-1][1] <= .15 * height:
            glyphs[-1] = (glyphs[-1][0], right, kind)
        else:
            glyphs.append((left, right, kind))
    matches = []
    for first, opening, comma, closing, last in zip(glyphs, glyphs[1:], glyphs[2:], glyphs[3:], glyphs[4:]):
        if [part[2] for part in (first, opening, comma, closing, last)] != ["plus", "quote", "comma", "quote", "plus"]:
            continue
        if not all(.27 * height <= mark[1] - mark[0] <= .72 * height for mark in (opening, closing)):
            continue
        if comma[0] - opening[1] > .35 * height or comma[1] - comma[0] > .38 * height:
            continue
        matches.append(closing[0] - comma[1])
    if len(matches) != 1:
        return None
    gap = matches[0]
    if gap <= .35 * height:
        return False
    if .54 * height <= gap <= .98 * height:
        return True
    return None


def repeated_digit_count(row):
    # Count only one isolated run of regularly spaced, full-height glyphs.
    ink = row.convert("L").point(lambda gray: 255 if gray < 130 else 0)
    runs = []
    group = []
    for left, right in spans(ink.getprojection()[0]):
        _, top, _, bottom = ink.crop((left, 0, right, ink.height)).getbbox()
        height = bottom - top
        if group and (abs(top - group[0][1]) > 1 or abs(bottom - group[0][2]) > 1 or
                      not .65 * height <= left - group[-1][0] <= 1.15 * height):
            if len(group) >= 8:
                runs.append(len(group))
            group = []
        if .45 * height <= right - left <= .95 * height:
            group.append((left, top, bottom))
    if len(group) >= 8:
        runs.append(len(group))
    return runs[0] if len(runs) == 1 else None


def code_line_regions(image, job):
    aligned = aligned_code_rows(image, job)
    if aligned is None:
        return None
    ink, x0, y0, rows = aligned
    targets = set(job["targets"])
    separators = set(job.get("separators", ()))
    findings = []
    for index, (left, top, right, bottom) in rows:
        if index not in targets:
            continue
        result = {"index": index, "region": region(image, x0 + left, y0 + top, x0 + right, y0 + bottom)}
        if index in job.get("binary", ()):
            count = repeated_digit_count(image.crop((x0 + left, y0 + top, x0 + right, y0 + bottom)))
            if count:
                result["binaryDigits"] = count
        if index in separators:
            spacing = comma_space_after(ink.crop((left, top, right, bottom)))
            if spacing is not None:
                result["commaSpaceAfter"] = spacing
        findings.append(result)
    return {"rows": findings}


def line_number_gutter(ink, rows, page_width):
    if not rows or any(row[0] > page_width * .018 for _, row in rows):
        return None
    columns, _ = ink.crop((0, rows[0][1][1], ink.width, rows[-1][1][3])).getprojection()
    return next(((left, right) for left, right in spans(columns, 0, page_width * .01)
                 if page_width * .005 <= left <= page_width * .035
                 and right < page_width * .085
                 and all(row[0] < left and row[2] > right for _, row in rows)), None)


def code_indentation(image, job, characters):
    aligned = aligned_code_rows(image, job)
    gutter = None
    if aligned:
        ink, x0, y0, rows = aligned
        gutter = line_number_gutter(ink, rows, image.width)
    physical = None
    if not gutter and job.get("verifySource") and characters and not job["mayLeadWithProse"]:
        # A model may close a function at the page break. Only re-index by
        # physical rows when the PDF confirms *every* number, including blanks.
        box = pixel_box(image, job["bbox"])
        x0, y0, x1, y1 = box
        if x1 <= x0 or y1 <= y0:
            return None
        ink = ink_mask(image.crop(box))
        physical = ink_rows(ink, image.height)
        # Ignore a clipped sliver of the preceding prose touching the top edge.
        if physical and physical[0][1] == 0 and physical[0][3] < .005 * image.height:
            physical = physical[1:]
        if abs(len(physical) - len(job["lineHasText"])) != 1:
            return None
        rows = [(i, row) for i, row in enumerate(physical) if row[2] > image.width * .035]
        gutter = line_number_gutter(ink, rows, image.width)
    elif not aligned:
        return None
    intro_region = None
    if not gutter and job["mayLeadWithProse"] and len(rows) >= 3 and rows[0][0] == 0:
        gutter = line_number_gutter(ink, rows[1:], image.width)
        left, top, right, bottom = rows[0][1]
        if not gutter or not ink.crop((gutter[0], top, gutter[1], bottom)).getbbox():
            return None
        intro_region = region(image, x0 + left, y0 + top, x0 + right, y0 + bottom)
        rows = rows[1:]
    if not gutter:
        return None
    start = gutter[0]
    bodies = []
    for index, (_, top, _, bottom) in rows:
        bounds = ink.crop((start, top, ink.width, bottom)).getbbox()
        if not bounds:
            return None
        body = {"index": index, "x": (start + bounds[0]) / image.width,
                "width": (bounds[2] - bounds[0]) / image.width}
        if job.get("verifySource") and characters:
            body["layer"] = "".join(ch for ch, left, right, y, _ in characters
                                    if y0 + top <= y * image.height <= y0 + bottom
                                    and x0 + start <= (left + right) / 2 * image.width <= x0 + ink.width)
        bodies.append(body)
    result = {"rows": bodies, **({"introRegion": intro_region} if intro_region else {})}
    if physical or (job.get("readNumbers") and characters and len(rows) >= 3):
        # Verify a sequence, not a single potentially misread gutter digit.
        starts = []
        for index, (_, top, _, bottom) in (enumerate(physical) if physical else rows[:3]):
            label = "".join(ch for ch, left, right, y, _ in characters
                            if y0 + top <= y * image.height <= y0 + bottom
                            and x0 <= (left + right) / 2 * image.width < x0 + start)
            if label.isdecimal() and len(label) <= 4:
                starts.append(int(label) - index)
        if len(starts) >= 3 and len(set(starts)) == 1 and starts[0] > 0:
            result["firstLine"] = starts[0]
        if physical:
            if len(starts) != len(physical) or "firstLine" not in result:
                return None
            result["lastLine"] = starts[0] + len(physical) - 1
    return result


def heading_style(image, box):
    left, top, right, bottom = pixel_box(image, box)
    if right <= left or bottom <= top:
        return None
    ink = ink_mask(image.crop((left, top, right, bottom)))
    bounds = ink.getbbox()
    rows = list(spans(ink.getprojection()[1], 1, image.height * .003))
    columns = list(spans(ink.getprojection()[0], 1, 1))
    if not bounds or len(rows) != 1 or len(columns) < 2:
        return None

    start, end = columns[0]
    marker = ink.crop((start, 0, end, ink.height))
    tip = marker.getbbox()
    triangle = False
    if tip:
        height = tip[3] - tip[1]
        width = end - start
        text_left = columns[1][0]
        text_height = bounds[3] - bounds[1]
        if (.42 * height <= width <= .8 * height and
                .49 * text_height <= height <= .88 * text_height and
                width <= text_left - end <= 2.5 * width):
            pixels = marker.load()
            column_ink = [sum(bool(pixels[x, y]) for y in range(tip[1], tip[3])) for x in range(width)]
            third = max(1, width // 3)
            triangle = (max(column_ink[:third]) >= height * .8
                        and sum(column_ink[-third:]) <= sum(column_ink[:third]) * .45
                        and (tip[1] + tip[3]) / 2 >= bounds[1] + text_height * .35
                        and (tip[1] + tip[3]) / 2 <= bounds[1] + text_height * .65)

    glyphs = ink.crop(((columns[1][0] if triangle else bounds[0]), bounds[1], bounds[2], bounds[3]))
    pixels = glyphs.load()
    stems = []
    for x in range(glyphs.width):
        column = (bool(pixels[x, y]) for y in range(glyphs.height))
        length = max((end - start for start, end in spans(column, 1, 1)), default=0)
        if length:
            stems.append(length)
    if not stems:
        return None
    # Use the taller continuous strokes without relying on a single glyph or separator.
    stems.sort()
    stem_height = stems[int(.98 * len(stems))] / image.height

    italic = not triangle and glyphs.width >= 4 * glyphs.height and italic_gain(glyphs) > 1.04
    return {"triangle": triangle, "italic": italic, "stemHeight": stem_height}


def inspect_layout(pdf_path, jobs):
    import pypdfium2 as pdfium

    results = []
    with pdfium.PdfDocument(pdf_path) as pdf:
        for number, group in groupby(sorted(jobs, key=lambda job: job["page"]), key=lambda job: job["page"]):
            image = page_image(pdf, number, 160)
            page_jobs = list(group)
            characters = []
            if any(job.get("verifySource") or job.get("readNumbers") or
                   (job["kind"] == "prose-style" and job.get("label"))
                   for job in page_jobs):
                with closing(pdf[number - 1]) as page:
                    characters = source_characters(page)
            for job in page_jobs:
                if job["kind"] == "columns":
                    layout = code_columns(image, job["bbox"])
                elif job["kind"] == "trailing-text":
                    layout = trailing_text(image, job)
                elif job["kind"] == "code-lines":
                    layout = code_line_regions(image, job)
                elif job["kind"] == "code-indentation":
                    layout = code_indentation(image, job, characters)
                elif job["kind"] == "prose-style":
                    label = job.get("label")
                    style = (list_label_style(image, pixel_box(image, job["bbox"]), label, characters, ink_mask)
                             if label else None)
                    quote = job.get("quote") and margin_rule(image, job["bbox"], ink_mask)
                    italic = job.get("italicExample") and italic_example(image, pixel_box(image, job["bbox"]), ink_mask)
                    layout = None
                    if style or quote or italic:
                        layout = {"quote": bool(quote), "italic": bool(italic),
                                  **({"label": style} if style else {})}
                else:
                    layout = heading_style(image, job["bbox"])
                if layout:
                    results.append({"id": job["id"], "page": number, "kind": job["kind"], **layout})
    return results


def cached_glm_checkpoint():
    from huggingface_hub import hf_hub_download
    from huggingface_hub.errors import LocalEntryNotFoundError

    override = os.environ.get("PDF2EPUB_GLM_MODEL")
    if override:
        path = Path(override).expanduser()
        if (path / "config.json").is_file() and any(path.glob("*.safetensors")):
            return path
        raise RuntimeError("PDF2EPUB_GLM_MODEL must point to a local checkpoint with config and weights.")

    try:
        config = hf_hub_download(GLM_MODEL, "config.json", revision=GLM_REVISION, local_files_only=True)
    except LocalEntryNotFoundError:
        return None
    path = Path(config).parent
    if all((path / name).is_file() and (path / name).stat().st_size > 0 for name in GLM_FILES):
        return path
    return None


def download_glm():
    from huggingface_hub import snapshot_download

    if cached_glm_checkpoint() is None:
        snapshot_download(GLM_MODEL, revision=GLM_REVISION, allow_patterns=list(GLM_FILES), token=False)
        if cached_glm_checkpoint() is None:
            raise RuntimeError("GLM-OCR download is incomplete. Retry the scan to resume setup.")


def recognize(jobs):
    from mlx_vlm import generate, load
    from mlx_vlm.prompt_utils import apply_chat_template

    checkpoint = cached_glm_checkpoint()
    if checkpoint is None:
        raise RuntimeError("GLM-OCR is missing local weights. Rerun the scan to prepare the model.")
    model, processor = load(str(checkpoint), trust_remote_code=False)
    prompt = apply_chat_template(processor, model.config, "Text Recognition:", num_images=1)
    results = []
    for index, job in enumerate(jobs, 1):
        max_tokens = 1536
        try:
            result = generate(
                model, processor, prompt, image=job["imagePath"],
                max_tokens=max_tokens, temperature=0.0, verbose=False,
            )
            value = result.text if result.generation_tokens < max_tokens else None
        except Exception as error:
            print(f"GLM-OCR crop {index} failed: {error}", file=sys.stderr, flush=True)
            value = None
        results.append({"id": job["id"], "text": value})
        if index % 10 == 0 or index == len(jobs):
            print(f"GLM-OCR crops: {index}/{len(jobs)}", file=sys.stderr, flush=True)
    return results


def main():
    command, *args = sys.argv[1:]
    if command == "count":
        import pypdfium2 as pdfium

        with pdfium.PdfDocument(args[0]) as pdf:
            print(len(pdf))
    elif command == "render":
        render(args[0], json.loads(Path(args[1]).read_text(encoding="utf-8")))
    elif command == "inspect-layout":
        jobs = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        Path(args[2]).write_text(json.dumps(inspect_layout(args[0], jobs)), encoding="utf-8")
    elif command == "check-glm":
        if importlib.util.find_spec("mlx_vlm") is None:
            raise RuntimeError("Install mlx-vlm in the Python environment used by pdf2epub.")
        print("missing" if cached_glm_checkpoint() is None else "ready")
    elif command == "download-glm":
        download_glm()
    elif command == "glm":
        jobs = json.loads(Path(args[0]).read_text(encoding="utf-8"))
        Path(args[1]).write_text(json.dumps(recognize(jobs), ensure_ascii=False), encoding="utf-8")
    else:
        raise ValueError(f"Unknown OCR operation: {command}")


if __name__ == "__main__":
    main()
