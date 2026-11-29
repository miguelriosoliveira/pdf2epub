"""Local PDF rendering and GLM-OCR entry points used by pdf2epub."""

from contextlib import closing
import importlib.util
import json
import math
import os
from pathlib import Path
import sys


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


def render(pdf_path, jobs):
    import pypdfium2 as pdfium
    from PIL import Image, ImageChops

    with pdfium.PdfDocument(pdf_path) as pdf:
        current_page = None
        for job in sorted(jobs, key=lambda item: (item["page"], item["dpi"])):
            key = (job["page"], job["dpi"])
            if current_page != key:
                with closing(pdf[key[0] - 1]) as page, closing(page.render(scale=key[1] / 72)) as bitmap:
                    image = bitmap.to_pil().convert("RGB")
                current_page = key
            cropped = image
            if "crop" in job:
                box = job["crop"]
                left = max(0, math.floor(box["x"] * image.width))
                top = max(0, math.floor(box["y"] * image.height))
                right = min(image.width, math.ceil((box["x"] + box["width"]) * image.width))
                bottom = min(image.height, math.ceil((box["y"] + box["height"]) * image.height))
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
