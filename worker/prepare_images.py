#!/usr/bin/env python3
"""
AutoCut Drive AI — Project Photo Preparer (Pillow + pillow-heif)

Converts project photos (JPG/PNG/WEBP/HEIC/HEIF) with EXIF orientation correction
into normalized RGB JPEGs for FFmpeg rendering (long edge <= 2160 px, quality 90)
and Gemini vision analysis (long edge <= 1024 px by default, quality 80).
Never upscales. Emits one JSON object per line on stdout; a single bad image
never aborts the remaining images.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import List, Optional

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Prepara fotos de un proyecto (EXIF transpose, RGB, JPEG para render y para IA) "
            "sin ampliar resolucion."
        )
    )
    parser.add_argument(
        "--out-dir",
        required=True,
        help="Directorio donde se guardaran foto_<i>_render.jpg y foto_<i>_ai.jpg.",
    )
    parser.add_argument(
        "--render-max-edge",
        type=int,
        default=2160,
        help="Lado largo maximo en pixeles para foto_<i>_render.jpg (por defecto: 2160).",
    )
    parser.add_argument(
        "--ai-max-edge",
        type=int,
        default=1024,
        help="Lado largo maximo en pixeles para foto_<i>_ai.jpg (por defecto: 1024).",
    )
    parser.add_argument(
        "--render-quality",
        type=int,
        default=90,
        help="Calidad JPEG para render (por defecto: 90).",
    )
    parser.add_argument(
        "--ai-quality",
        type=int,
        default=80,
        help="Calidad JPEG para IA (por defecto: 80).",
    )
    parser.add_argument(
        "--indices",
        default="",
        help=(
            "Lista opcional de indices enteros separados por coma (ej. 0,2,5) "
            "para nombrar foto_<idx>_*.jpg manteniendo el indice original."
        ),
    )
    parser.add_argument(
        "--ai-only",
        action="store_true",
        help="Regenera unicamente foto_<i>_ai.jpg (util para reescalar a 768 px).",
    )
    parser.add_argument(
        "images",
        nargs="*",
        help="Rutas de las imagenes de entrada a procesar.",
    )
    return parser.parse_args(argv)


def emit_record(record: dict) -> None:
    print(json.dumps(record, ensure_ascii=False), flush=True)


def resize_down_only(img, max_edge: int, resample):
    width, height = img.size
    long_edge = max(width, height)
    if long_edge <= max_edge or max_edge <= 0:
        return img
    scale = max_edge / float(long_edge)
    new_w = max(1, int(round(width * scale)))
    new_h = max(1, int(round(height * scale)))
    return img.resize((new_w, new_h), resample=resample)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)

    if not args.images:
        return 0

    os.makedirs(args.out_dir, exist_ok=True)

    custom_indices: Optional[List[int]] = None
    if args.indices.strip():
        try:
            custom_indices = [int(part.strip()) for part in args.indices.split(",") if part.strip()]
        except ValueError as exc:
            print(f"Error: --indices debe contener enteros separados por coma: {exc}", file=sys.stderr)
            return 2
        if len(custom_indices) != len(args.images):
            print("Error: --indices debe tener la misma longitud que la lista de imagenes.", file=sys.stderr)
            return 2

    try:
        from PIL import Image, ImageOps
    except Exception as exc:
        for pos, _img_path in enumerate(args.images):
            idx = custom_indices[pos] if custom_indices is not None else pos
            emit_record(
                {
                    "index": idx,
                    "ok": False,
                    "renderPath": None,
                    "aiPath": None,
                    "width": 0,
                    "height": 0,
                    "error": f"Pillow no disponible: {exc}",
                }
            )
        return 0

    try:
        import pillow_heif

        pillow_heif.register_heif_opener()
    except Exception:
        # Non-HEIC formats still work with Pillow even if pillow-heif is missing;
        # HEIC inputs will report a clear per-image error when Image.open fails.
        pass

    resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
    render_max = max(64, int(args.render_max_edge))
    ai_max = max(64, int(args.ai_max_edge))
    render_quality = max(1, min(95, int(args.render_quality)))
    ai_quality = max(1, min(95, int(args.ai_quality)))

    for pos, img_path in enumerate(args.images):
        idx = custom_indices[pos] if custom_indices is not None else pos
        render_path = os.path.join(args.out_dir, f"foto_{idx}_render.jpg")
        ai_path = os.path.join(args.out_dir, f"foto_{idx}_ai.jpg")

        try:
            if not img_path or not os.path.isfile(img_path):
                raise FileNotFoundError(f"No existe el archivo: {img_path}")

            with Image.open(img_path) as raw_img:
                transposed = ImageOps.exif_transpose(raw_img)
                rgb = transposed.convert("RGB")

                render_img = resize_down_only(rgb, render_max, resample)
                width, height = render_img.size

                if not args.ai_only:
                    render_img.save(render_path, format="JPEG", quality=render_quality, optimize=True)

                ai_img = resize_down_only(render_img, ai_max, resample)
                ai_img.save(ai_path, format="JPEG", quality=ai_quality, optimize=True)

            emit_record(
                {
                    "index": idx,
                    "ok": True,
                    "renderPath": render_path if os.path.isfile(render_path) else None,
                    "aiPath": ai_path,
                    "width": int(width),
                    "height": int(height),
                    "error": None,
                }
            )
        except Exception as exc:
            emit_record(
                {
                    "index": idx,
                    "ok": False,
                    "renderPath": None,
                    "aiPath": None,
                    "width": 0,
                    "height": 0,
                    "error": str(exc),
                }
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
