"""Pillow rendering engine for Stream Deck Neo 96x96 keys and 248x58 infobar."""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageEnhance, ImageFont

log = logging.getLogger("ha_deck.renderer")

KEY_WIDTH = 96
KEY_HEIGHT = 96
INFOBAR_WIDTH = 248
INFOBAR_HEIGHT = 58

# Traffic-light and status palettes: vivid, high-contrast fills so color = state
THEMES: dict[str, dict[str, tuple[int, int, int]]] = {
    "ok": {
        "bg": (20, 126, 54),
        "border": (74, 222, 128),
        "accent": (74, 222, 128),
        "title": (220, 252, 231),
        "value": (255, 255, 255),
        "sub": (220, 252, 231),
        "led": (0, 200, 50),
    },
    "warn": {
        "bg": (234, 179, 8),
        "border": (254, 240, 138),
        "accent": (250, 204, 21),
        "title": (24, 24, 27),
        "value": (15, 18, 22),
        "sub": (36, 36, 40),
        "led": (255, 170, 0),
    },
    "warn_flash": {
        "bg": (254, 240, 138),
        "border": (255, 255, 255),
        "accent": (255, 255, 255),
        "title": (15, 18, 22),
        "value": (15, 18, 22),
        "sub": (24, 24, 27),
        "led": (255, 210, 0),
    },
    "crit": {
        "bg": (196, 26, 34),
        "border": (254, 180, 180),
        "accent": (248, 113, 113),
        "title": (254, 226, 226),
        "value": (255, 255, 255),
        "sub": (254, 226, 226),
        "led": (255, 15, 15),
    },
    "crit_flash": {
        "bg": (242, 42, 48),
        "border": (255, 255, 255),
        "accent": (255, 255, 255),
        "title": (255, 255, 255),
        "value": (255, 255, 255),
        "sub": (255, 240, 240),
        "led": (255, 0, 0),
    },
    "info": {
        "bg": (29, 78, 168),
        "border": (125, 211, 252),
        "accent": (56, 189, 248),
        "title": (224, 242, 254),
        "value": (255, 255, 255),
        "sub": (186, 230, 253),
        "led": (30, 144, 255),
    },
    "heat": {
        "bg": (214, 92, 16),
        "border": (253, 186, 116),
        "accent": (251, 146, 60),
        "title": (255, 237, 213),
        "value": (255, 255, 255),
        "sub": (254, 215, 170),
        "led": (255, 110, 20),
    },
    "active": {
        "bg": (15, 118, 110),
        "border": (94, 234, 212),
        "accent": (45, 212, 191),
        "title": (204, 251, 241),
        "value": (255, 255, 255),
        "sub": (204, 251, 241),
        "led": (0, 200, 180),
    },
    "off": {
        "bg": (30, 36, 46),
        "border": (71, 85, 105),
        "accent": (100, 116, 139),
        "title": (186, 198, 214),
        "value": (236, 242, 248),
        "sub": (160, 174, 192),
        "led": (40, 50, 65),
    },
}

# Dark-adapted low-glare palettes for night mode (crit/crit_flash stay full brightness)
NIGHT_THEMES: dict[str, dict[str, tuple[int, int, int]]] = {
    "ok": {
        "bg": (7, 34, 16),
        "border": (26, 92, 46),
        "accent": (40, 130, 68),
        "title": (120, 180, 138),
        "value": (140, 212, 162),
        "sub": (110, 168, 128),
        "led": (0, 0, 0),
    },
    "warn": {
        "bg": (66, 46, 4),
        "border": (146, 108, 14),
        "accent": (200, 152, 22),
        "title": (234, 194, 72),
        "value": (240, 196, 56),
        "sub": (196, 160, 58),
        "led": (32, 18, 0),
    },
    "warn_flash": {
        "bg": (146, 102, 8),
        "border": (234, 179, 8),
        "accent": (250, 204, 21),
        "title": (254, 249, 195),
        "value": (255, 251, 235),
        "sub": (254, 240, 138),
        "led": (90, 58, 0),
    },
    "crit": THEMES["crit"],
    "crit_flash": THEMES["crit_flash"],
    "info": {
        "bg": (12, 32, 70),
        "border": (44, 102, 176),
        "accent": (68, 140, 214),
        "title": (148, 196, 236),
        "value": (178, 216, 248),
        "sub": (132, 178, 220),
        "led": (8, 30, 65),
    },
    "heat": {
        "bg": (78, 34, 8),
        "border": (160, 82, 28),
        "accent": (196, 108, 42),
        "title": (228, 164, 118),
        "value": (240, 176, 124),
        "sub": (196, 140, 98),
        "led": (40, 16, 4),
    },
    "active": {
        "bg": (8, 46, 44),
        "border": (28, 110, 102),
        "accent": (42, 148, 138),
        "title": (132, 200, 192),
        "value": (160, 220, 212),
        "sub": (116, 180, 172),
        "led": (0, 24, 20),
    },
    "off": {
        "bg": (8, 10, 14),
        "border": (32, 40, 52),
        "accent": (56, 68, 86),
        "title": (112, 124, 140),
        "value": (152, 166, 184),
        "sub": (96, 108, 124),
        "led": (0, 0, 0),
    },
}

BOLD_FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
]

REGULAR_FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
]


def parse_hex_color(value: Any, fallback: tuple[int, int, int]) -> tuple[int, int, int]:
    if not value:
        return fallback
    if isinstance(value, (list, tuple)) and len(value) == 3:
        return (int(value[0]), int(value[1]), int(value[2]))
    s = str(value).strip().lstrip("#")
    if len(s) == 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except ValueError:
            return fallback
    return fallback


_KEEP_UPPER_WORDS = {"OK", "HA", "PLC", "USB", "UVB", "LED", "AC", "DC", "TV", "IP", "ID"}


def _capitalize_words(text: str) -> str:
    """Format lower-display text in clean Capitalized Words while preserving acronyms."""
    if not text:
        return text
    out: list[str] = []
    for token in text.split(" "):
        if not token:
            out.append(token)
            continue
        i = 0
        while i < len(token) and not token[i].isalnum():
            i += 1
        j = len(token)
        while j > i and not token[j - 1].isalnum():
            j -= 1
        core = token[i:j]
        if not core or not any(ch.isalpha() for ch in core):
            out.append(token)
            continue
        if core in _KEEP_UPPER_WORDS:
            fmt = core
        elif core.isupper() and len(core) > 1:
            fmt = core[0].upper() + core[1:].lower()
        else:
            fmt = core[0].upper() + core[1:]
        out.append(token[:i] + fmt + token[j:])
    return " ".join(out)


def _luminance(rgb: tuple[int, int, int]) -> float:
    return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]


def _invert_for_flash(
    bg: tuple[int, int, int],
    title_fg: tuple[int, int, int],
    value_fg: tuple[int, int, int],
    sub_fg: tuple[int, int, int],
) -> tuple[tuple[int, int, int], tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]]:
    """Invert key background/foreground for clean high-contrast flashing without weird colors."""
    if _luminance(bg) < 48.0:
        # Already black/very dark background -> invert to white background with black text/icon
        return (255, 255, 255), (0, 0, 0), (0, 0, 0), (36, 36, 40)
    # Colored or bright background (yellow, red, green, etc.) -> black background with light/white text/icon
    inv_fg = lambda c: (255, 255, 255) if _luminance(c) < 128.0 else c
    return (0, 0, 0), inv_fg(title_fg), inv_fg(value_fg), inv_fg(sub_fg)


def severity_led_rgb(severity: str, pulse_phase: bool = False, night_mode: bool = False) -> tuple[int, int, int]:
    key = "crit_flash" if (severity == "crit" and pulse_phase) else severity
    palette = NIGHT_THEMES if night_mode else THEMES
    theme = palette.get(key, palette["off"])
    return theme["led"]


@dataclass
class KeySpec:
    title: str = ""
    value: str = ""
    subtitle: str = ""
    icon: str = ""
    icon_size: int = 58
    sub_icon: str = ""
    sub_icon_color: str | None = None
    sub_icon_size: int = 28
    sub_icons: list[tuple[str, str | None]] | None = None
    severity: str = "off"
    bg_color: str | None = None
    fg_color: str | None = None
    accent_color: str | None = None
    progress: int | None = None  # 0..100
    blink: bool = False
    image_bytes: bytes | None = None
    image_fit: str = "cover"  # cover | contain | stretch
    image_crop_box: tuple[float, float, float, float] | None = None  # normalized 0..1 (x1, y1, x2, y2)
    image_crop_color: str | None = None  # hex color of a drawn rectangular box to crop around
    image_crop_padding: float = 0.25
    image_crop_min_frac: float = 0.25
    image_border: bool = False
    circle_color: str | None = None
    circle_frac: float = 0.30


@dataclass
class InfobarSpec:
    left: str = ""
    center: str = ""
    right: str = ""
    severity: str = "off"
    page_index: int = 0
    page_count: int = 1
    page_name: str = ""
    toast: str = ""
    image_bytes: bytes | None = None
    adjust_label: str = ""
    adjust_value: str = ""


class NeoRenderer:
    """Renders Stream Deck Neo key and infobar images as JPEG bytes."""

    def __init__(self, jpeg_quality: int = 92) -> None:
        self.jpeg_quality = jpeg_quality
        self._bold_path = self._find_font(BOLD_FONT_CANDIDATES)
        self._reg_path = self._find_font(REGULAR_FONT_CANDIDATES) or self._bold_path
        self._font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}
        self._crop_box_cache: dict[bytes, tuple[float, float, float, float] | None] = {}
        self._mdi_font_path, self._mdi_codepoints = self._load_mdi_assets()

    @staticmethod
    def _load_mdi_assets() -> tuple[str | None, dict[str, str]]:
        pkg_root = Path(__file__).resolve().parent.parent
        candidates = [
            pkg_root / "assets" / "mdi",
            Path(os.environ.get("HA_DECK_DIR", "/opt/ha-deck")) / "assets" / "mdi",
        ]
        for d in candidates:
            ttf = d / "materialdesignicons-webfont.ttf"
            cp_file = d / "codepoints.json"
            if ttf.is_file() and cp_file.is_file():
                try:
                    data = json.loads(cp_file.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        return (str(ttf), data)
                except Exception as exc:
                    log.warning("Failed to load MDI codepoints from %s: %s", cp_file, exc)
        return (None, {})

    def _mdi_glyph(self, icon_name: str) -> str | None:
        if not icon_name or not self._mdi_font_path:
            return None
        name = icon_name.strip().lower()
        if name.startswith("mdi:"):
            name = name[4:]
        cp = self._mdi_codepoints.get(name)
        if not cp:
            return None
        try:
            return chr(int(cp, 16))
        except ValueError:
            return None

    def _mdi_font(self, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        key = ("__mdi__", size)
        cached = self._font_cache.get(key)
        if cached is not None:
            return cached
        font = ImageFont.truetype(self._mdi_font_path, size) if self._mdi_font_path else ImageFont.load_default()
        self._font_cache[key] = font
        return font

    @staticmethod
    def _find_font(candidates: list[str]) -> str | None:
        for path in candidates:
            if os.path.isfile(path):
                return path
        return None

    def _font(self, size: int, bold: bool = True) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        path = self._bold_path if bold else self._reg_path
        key = (path or "default", size)
        cached = self._font_cache.get(key)
        if cached is not None:
            return cached
        if path:
            font = ImageFont.truetype(path, size)
        else:
            font = ImageFont.load_default()
        self._font_cache[key] = font
        return font

    def _fit_font(
        self,
        draw: ImageDraw.ImageDraw,
        text: str,
        max_width: int,
        max_size: int,
        min_size: int,
        bold: bool = True,
    ) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        for size in range(max_size, min_size - 1, -1):
            f = self._font(size, bold=bold)
            bbox = draw.textbbox((0, 0), text, font=f)
            if (bbox[2] - bbox[0]) <= max_width:
                return f
        return self._font(min_size, bold=bold)

    def _truncate(self, draw: ImageDraw.ImageDraw, text: str, font: Any, max_width: int) -> str:
        bbox = draw.textbbox((0, 0), text, font=font)
        if (bbox[2] - bbox[0]) <= max_width:
            return text
        t = text
        while len(t) > 1:
            t = t[:-1]
            cand = t.rstrip() + "…"
            bbox = draw.textbbox((0, 0), cand, font=font)
            if (bbox[2] - bbox[0]) <= max_width:
                return cand
        return "…"

    def _encode_jpeg(self, img: Image.Image) -> bytes:
        buf = io.BytesIO()
        img.convert("RGB").save(buf, format="JPEG", quality=self.jpeg_quality, subsampling=2)
        return buf.getvalue()

    @staticmethod
    def _detect_color_box(
        im: Image.Image, target_rgb: tuple[int, int, int], tol: int = 75
    ) -> tuple[float, float, float, float] | None:
        """Detect a drawn rectangular outline matching target_rgb; returns normalized (x1, y1, x2, y2)."""
        orig_w, orig_h = im.size
        if orig_w < 16 or orig_h < 16:
            return None

        # Downscale large images so scanning stays <15ms on embedded CPUs
        max_dim = max(orig_w, orig_h)
        if max_dim > 640:
            scale = 640.0 / max_dim
            scan = im.resize((max(16, int(orig_w * scale)), max(16, int(orig_h * scale))), Image.Resampling.BILINEAR)
        else:
            scan = im

        w, h = scan.size
        px = scan.load()
        tr, tg, tb = target_rgb
        t_sat = max(target_rgb) - min(target_rgb)
        max_dist = tol * 2
        min_sat = int(t_sat * 0.55) if t_sat >= 80 else 0
        min_run = max(10, int(min(w, h) * 0.04))

        mask: list[list[bool]] = [[False] * w for _ in range(h)]
        for y in range(h):
            row = mask[y]
            for x in range(w):
                r, g, b = px[x, y]
                if abs(r - tr) + abs(g - tg) + abs(b - tb) <= max_dist:
                    if min_sat == 0 or (max(r, g, b) - min(r, g, b)) >= min_sat:
                        row[x] = True

        # Horizontal runs (allow up to 2px gap for JPEG artifacts)
        h_runs: list[tuple[int, int, int]] = []
        for y in range(h):
            row = mask[y]
            x = 0
            while x < w:
                if row[x]:
                    x0 = x
                    gap = 0
                    last_on = x
                    x += 1
                    while x < w and gap <= 2:
                        if row[x]:
                            last_on = x
                            gap = 0
                        else:
                            gap += 1
                        x += 1
                    if last_on - x0 + 1 >= min_run:
                        h_runs.append((y, x0, last_on))
                else:
                    x += 1
        if not h_runs:
            return None

        # Vertical runs
        v_by_x: dict[int, list[tuple[int, int]]] = {}
        for x in range(w):
            y = 0
            while y < h:
                if mask[y][x]:
                    y0 = y
                    gap = 0
                    last_on = y
                    y += 1
                    while y < h and gap <= 2:
                        if mask[y][x]:
                            last_on = y
                            gap = 0
                        else:
                            gap += 1
                        y += 1
                    if last_on - y0 + 1 >= min_run:
                        v_by_x.setdefault(x, []).append((y0, last_on))
                else:
                    y += 1
        if not v_by_x:
            return None

        best: tuple[int, int, int, int] | None = None
        best_score = 0.0
        for y, x0, x1 in h_runs:
            left_ys: list[int] = []
            for dx in range(-4, 5):
                for vy0, vy1 in v_by_x.get(x0 + dx, ()):
                    if abs(vy0 - y) <= 4:
                        left_ys.append(vy1)
            if not left_ys:
                continue
            right_ys: list[int] = []
            for dx in range(-4, 5):
                for vy0, vy1 in v_by_x.get(x1 + dx, ()):
                    if abs(vy0 - y) <= 4:
                        right_ys.append(vy1)
            if not right_ys:
                continue
            for ly1 in left_ys:
                for ry1 in right_ys:
                    if abs(ly1 - ry1) <= 5:
                        y1 = (ly1 + ry1) // 2
                        bw = x1 - x0
                        bh = y1 - y
                        if bw >= min_run and bh >= min_run:
                            hits = 0
                            for xx in range(x0, x1 + 1):
                                for dy in range(-3, 4):
                                    yy = y1 + dy
                                    if 0 <= yy < h and mask[yy][xx]:
                                        hits += 1
                                        break
                            cov = hits / max(1, bw + 1)
                            if cov >= 0.65:
                                score = cov * (bw + bh)
                                if score > best_score:
                                    best_score = score
                                    best = (x0, y, x1, y1)
        if not best:
            return None
        bx0, by0, bx1, by1 = best
        return (bx0 / w, by0 / h, bx1 / w, by1 / h)

    def _render_image_key(self, raw: Image.Image, spec: KeySpec, flash_phase: bool, night_mode: bool = False) -> Image.Image:
        w, h = raw.size
        crop_norm: tuple[float, float, float, float] | None = None

        if spec.image_crop_color and spec.image_bytes:
            cache_key = hashlib.sha1(spec.image_bytes + spec.image_crop_color.encode("utf-8")).digest()
            if cache_key in self._crop_box_cache:
                crop_norm = self._crop_box_cache[cache_key]
            else:
                target_rgb = parse_hex_color(spec.image_crop_color, (255, 212, 0))
                crop_norm = self._detect_color_box(raw, target_rgb)
                if len(self._crop_box_cache) > 32:
                    self._crop_box_cache.clear()
                self._crop_box_cache[cache_key] = crop_norm

        if crop_norm is None and spec.image_crop_box is not None:
            crop_norm = spec.image_crop_box

        if crop_norm is not None:
            nx1, ny1, nx2, ny2 = crop_norm
            x0 = max(0.0, min(float(w), nx1 * w))
            y0 = max(0.0, min(float(h), ny1 * h))
            x1 = max(0.0, min(float(w), nx2 * w))
            y1 = max(0.0, min(float(h), ny2 * h))
            bw = max(1.0, x1 - x0)
            bh = max(1.0, y1 - y0)
            cx = (x0 + x1) / 2.0
            cy = (y0 + y1) / 2.0
            pad = max(0.0, float(spec.image_crop_padding))
            min_frac = max(0.05, min(1.0, float(spec.image_crop_min_frac)))
            side = max(bw, bh) * (1.0 + 2.0 * pad)
            side = max(side, min(w, h) * min_frac)
            side = min(side, float(min(w, h)))
            half = side / 2.0
            cl = max(0.0, min(w - side, cx - half))
            ct = max(0.0, min(h - side, cy - half))
            cropped = raw.crop((int(round(cl)), int(round(ct)), int(round(cl + side)), int(round(ct + side))))
            img = cropped.resize((KEY_WIDTH, KEY_HEIGHT), Image.Resampling.LANCZOS)
        elif spec.image_fit == "stretch":
            img = raw.resize((KEY_WIDTH, KEY_HEIGHT), Image.Resampling.LANCZOS)
        elif spec.image_fit == "contain":
            img = Image.new("RGB", (KEY_WIDTH, KEY_HEIGHT), (0, 0, 0))
            fit = raw.copy()
            fit.thumbnail((KEY_WIDTH, KEY_HEIGHT), Image.Resampling.LANCZOS)
            img.paste(fit, ((KEY_WIDTH - fit.width) // 2, (KEY_HEIGHT - fit.height) // 2))
        else:
            # Default "cover": square center-crop so aspect ratio is never distorted
            side = min(w, h)
            cl = (w - side) // 2
            ct = (h - side) // 2
            img = raw.crop((cl, ct, cl + side, ct + side)).resize((KEY_WIDTH, KEY_HEIGHT), Image.Resampling.LANCZOS)

        if night_mode:
            img = ImageEnhance.Brightness(img).enhance(0.45)

        if spec.image_border or spec.accent_color:
            palette = NIGHT_THEMES if night_mode else THEMES
            theme = palette.get(spec.severity, palette["off"])
            border = parse_hex_color(spec.accent_color, theme["border"]) if spec.accent_color else theme["border"]
            if spec.blink and flash_phase:
                border = (0, 0, 0) if _luminance(border) >= 128.0 else (255, 255, 255)
            draw = ImageDraw.Draw(img)
            draw.rounded_rectangle([1, 1, KEY_WIDTH - 2, KEY_HEIGHT - 2], radius=10, outline=border, width=3)

        return img

    def render_key(self, spec: KeySpec, flash_phase: bool = False, night_mode: bool = False) -> Image.Image:
        if spec.image_bytes:
            try:
                raw = Image.open(io.BytesIO(spec.image_bytes)).convert("RGB")
                return self._render_image_key(raw, spec, flash_phase, night_mode=night_mode)
            except Exception as exc:
                log.warning("Failed to decode key image: %s", exc)

        # Completely empty key (no text, no icon, no progress, no custom bg, no circle) -> pure black off
        if (
            not spec.title
            and not spec.value
            and not spec.subtitle
            and not spec.icon
            and spec.progress is None
            and not spec.bg_color
            and not spec.circle_color
            and spec.severity == "off"
        ):
            return Image.new("RGB", (KEY_WIDTH, KEY_HEIGHT), (0, 0, 0))

        # Centered geometric circle mode (4x supersampled for crisp anti-aliased edges)
        if spec.circle_color:
            bg = parse_hex_color(spec.bg_color, (0, 0, 0))
            fg = parse_hex_color(spec.circle_color, THEMES["info"]["accent"])
            scale = 4
            hi_w, hi_h = KEY_WIDTH * scale, KEY_HEIGHT * scale
            hi = Image.new("RGB", (hi_w, hi_h), bg)
            hd = ImageDraw.Draw(hi)
            r = max(2.0, min(hi_w, hi_h) * float(spec.circle_frac) / 2.0)
            cx, cy = hi_w / 2.0, hi_h / 2.0
            hd.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fg)
            return hi.resize((KEY_WIDTH, KEY_HEIGHT), Image.Resampling.LANCZOS)

        palette = NIGHT_THEMES if night_mode else THEMES
        theme = palette.get(spec.severity, palette["off"])

        bg = parse_hex_color(spec.bg_color, theme["bg"])
        border = parse_hex_color(spec.accent_color, theme["border"]) if spec.accent_color else theme["border"]
        accent = parse_hex_color(spec.accent_color, theme["accent"])
        title_fg = parse_hex_color(spec.fg_color, theme["title"]) if spec.fg_color else theme["title"]
        value_fg = parse_hex_color(spec.fg_color, theme["value"])
        sub_fg = theme["sub"]

        if spec.blink and flash_phase:
            bg, title_fg, value_fg, sub_fg = _invert_for_flash(bg, title_fg, value_fg, sub_fg)

        img = Image.new("RGB", (KEY_WIDTH, KEY_HEIGHT), bg)
        draw = ImageDraw.Draw(img)

        # Draw selection border only when explicitly highlighted (e.g. active thermostat adjust)
        if spec.accent_color:
            draw.rounded_rectangle(
                [2, 2, KEY_WIDTH - 3, KEY_HEIGHT - 3],
                radius=12,
                outline=border,
                width=3,
            )

        max_w = KEY_WIDTH - 10
        has_title = bool(spec.title)
        has_value = bool(spec.value)
        has_sub = bool(spec.subtitle)
        has_bar = spec.progress is not None and 0 <= spec.progress <= 100
        glyph = self._mdi_glyph(spec.icon) if spec.icon else None
        sub_glyph = self._mdi_glyph(spec.sub_icon) if spec.sub_icon else None
        sub_row: list[tuple[str, str | None]] = []
        if spec.sub_icons:
            for ic_name, ic_col in spec.sub_icons:
                g = self._mdi_glyph(ic_name)
                if g:
                    sub_row.append((g, ic_col))
        elif sub_glyph:
            sub_row.append((sub_glyph, spec.sub_icon_color))

        # Pure centered icon mode (no text fields)
        if glyph and not has_title and not has_value and not has_sub:
            ic_sz = max(24, min(72, int(spec.icon_size or 58)))
            mf = self._mdi_font(ic_sz)
            bbox = draw.textbbox((0, 0), glyph, font=mf)
            gw = bbox[2] - bbox[0]
            gh = bbox[3] - bbox[1]
            cx = KEY_WIDTH // 2
            cy = (KEY_HEIGHT - 10) // 2 if has_bar else KEY_HEIGHT // 2
            gx = cx - (bbox[0] + gw / 2.0)
            gy = cy - (bbox[1] + gh / 2.0)
            draw.text((gx, gy), glyph, font=mf, fill=value_fg)
            if has_bar and spec.progress is not None:
                bar_x0, bar_x1 = 12, KEY_WIDTH - 12
                bar_y0, bar_y1 = KEY_HEIGHT - 13, KEY_HEIGHT - 8
                draw.rounded_rectangle([bar_x0, bar_y0, bar_x1, bar_y1], radius=2, fill=(10, 14, 20))
                fill_w = int((bar_x1 - bar_x0) * (spec.progress / 100.0))
                if fill_w > 2:
                    draw.rounded_rectangle([bar_x0, bar_y0, bar_x0 + fill_w, bar_y1], radius=2, fill=value_fg)
            return img

        # Show subtle top accent bar only when using multi-section card layout
        if has_title or has_sub:
            draw.rounded_rectangle(
                [14, 6, KEY_WIDTH - 15, 10],
                radius=2,
                fill=accent,
            )

        # Vertical layout adapts cleanly to how many fields are populated
        if has_title:
            title_text = spec.title.upper()
            tf = self._fit_font(draw, title_text, max_w, 14, 10, bold=True)
            title_text = self._truncate(draw, title_text, tf, max_w)
            draw.text((KEY_WIDTH // 2, 19), title_text, font=tf, fill=title_fg, anchor="mm")

        if has_value:
            val_lines = [ln.strip() for ln in spec.value.split("\n") if ln.strip()][:2]
            if not has_title and not has_sub:
                # Single-line centered label by default (large, consistent, easy to read)
                val_y = 33 if sub_row else (43 if has_bar else 48)
                if len(val_lines) == 1:
                    max_sz = 28 if len(val_lines[0]) <= 4 else 22
                    vf = self._fit_font(draw, val_lines[0], max_w, max_sz, 16, bold=True)
                    line = self._truncate(draw, val_lines[0], vf, max_w)
                    draw.text((KEY_WIDTH // 2, val_y), line, font=vf, fill=value_fg, anchor="mm")
                else:
                    vf = self._fit_font(draw, max(val_lines, key=len), max_w, 19, 15, bold=True)
                    line_gap = max(11, int(getattr(vf, "size", 18) * 0.65))
                    draw.text((KEY_WIDTH // 2, val_y - line_gap), self._truncate(draw, val_lines[0], vf, max_w), font=vf, fill=value_fg, anchor="mm")
                    draw.text((KEY_WIDTH // 2, val_y + line_gap), self._truncate(draw, val_lines[1], vf, max_w), font=vf, fill=value_fg, anchor="mm")
                if sub_row:
                    n_ic = len(sub_row)
                    default_sz = 28 if n_ic == 1 else (24 if n_ic == 2 else 22)
                    sic_sz = max(14, min(36, int(spec.sub_icon_size or default_sz)))
                    smf = self._mdi_font(sic_sz)
                    scy = 69 if not has_bar else 65
                    span = 0 if n_ic == 1 else (36 if n_ic == 2 else 52)
                    start_x = (KEY_WIDTH - span) / 2.0
                    step_x = (span / (n_ic - 1)) if n_ic > 1 else 0.0
                    for idx, (sg, scol) in enumerate(sub_row):
                        sbbox = draw.textbbox((0, 0), sg, font=smf)
                        sgw = sbbox[2] - sbbox[0]
                        sgh = sbbox[3] - sbbox[1]
                        scx = start_x + idx * step_x
                        sgx = scx - (sbbox[0] + sgw / 2.0)
                        sgy = scy - (sbbox[1] + sgh / 2.0)
                        s_fg = parse_hex_color(scol, accent)
                        if night_mode:
                            s_fg = (int(s_fg[0] * 0.65), int(s_fg[1] * 0.65), int(s_fg[2] * 0.65))
                        draw.text((sgx, sgy), sg, font=smf, fill=s_fg)
            else:
                val_y = 48 if (has_title and (has_sub or has_bar)) else (52 if has_title else 46)
                if len(val_lines) == 1:
                    vf = self._fit_font(draw, val_lines[0], max_w, 25, 13, bold=True)
                    line = self._truncate(draw, val_lines[0], vf, max_w)
                    draw.text((KEY_WIDTH // 2, val_y), line, font=vf, fill=value_fg, anchor="mm")
                else:
                    vf = self._fit_font(draw, max(val_lines, key=len), max_w, 16, 11, bold=True)
                    draw.text((KEY_WIDTH // 2, val_y - 9), self._truncate(draw, val_lines[0], vf, max_w), font=vf, fill=value_fg, anchor="mm")
                    draw.text((KEY_WIDTH // 2, val_y + 10), self._truncate(draw, val_lines[1], vf, max_w), font=vf, fill=value_fg, anchor="mm")

        if has_sub:
            sub_y = 75 if not has_bar else 71
            sf = self._fit_font(draw, spec.subtitle, max_w, 12, 9, bold=False)
            sub_line = self._truncate(draw, spec.subtitle, sf, max_w)
            draw.text((KEY_WIDTH // 2, sub_y), sub_line, font=sf, fill=sub_fg, anchor="mm")

        if has_bar and spec.progress is not None:
            bar_x0, bar_x1 = 12, KEY_WIDTH - 12
            bar_y0, bar_y1 = KEY_HEIGHT - 13, KEY_HEIGHT - 8
            draw.rounded_rectangle([bar_x0, bar_y0, bar_x1, bar_y1], radius=2, fill=(10, 14, 20))
            fill_w = int((bar_x1 - bar_x0) * (spec.progress / 100.0))
            if fill_w > 2:
                draw.rounded_rectangle([bar_x0, bar_y0, bar_x0 + fill_w, bar_y1], radius=2, fill=value_fg)

        return img

    def render_infobar(self, spec: InfobarSpec, flash_phase: bool = False, night_mode: bool = False) -> Image.Image:
        if spec.image_bytes:
            try:
                raw = Image.open(io.BytesIO(spec.image_bytes)).convert("RGB")
                img = raw.resize((INFOBAR_WIDTH, INFOBAR_HEIGHT), Image.Resampling.LANCZOS)
                return ImageEnhance.Brightness(img).enhance(0.45) if night_mode else img
            except Exception as exc:
                log.warning("Failed to decode infobar image: %s", exc)

        theme_key = "crit_flash" if (spec.severity == "crit" and flash_phase) else spec.severity
        palette = NIGHT_THEMES if night_mode else THEMES
        theme = palette.get(theme_key, palette["off"])

        img = Image.new("RGB", (INFOBAR_WIDTH, INFOBAR_HEIGHT), (4, 6, 8) if night_mode else (12, 16, 22))
        draw = ImageDraw.Draw(img)

        # Interactive adjuster mode (e.g. thermostat setpoint with left '-' and right '+' touch buttons)
        if spec.adjust_label or spec.adjust_value:
            # Left '-' stays near left edge (visible); right '+' inset clear of the right Neo bezel
            draw.rounded_rectangle([6, 9, 40, 49], radius=8, fill=(20, 44, 78), outline=(56, 189, 248), width=2)
            mf = self._font(24, bold=True)
            draw.text((23, 28), "−", font=mf, fill=(255, 255, 255), anchor="mm")

            draw.rounded_rectangle([196, 9, 230, 49], radius=8, fill=(84, 38, 12), outline=(251, 146, 60), width=2)
            draw.text((213, 28), "+", font=mf, fill=(255, 255, 255), anchor="mm")

            # Center label + setpoint value in the visible midpoint between pills
            center_x = 118
            center_w = 146
            if spec.adjust_label:
                adj_lbl = _capitalize_words(spec.adjust_label)
                lf = self._font(13, bold=True)
                lbl = self._truncate(draw, adj_lbl, lf, center_w)
                draw.text((center_x, 16), lbl, font=lf, fill=(186, 210, 235), anchor="mm")
            if spec.adjust_value:
                vf = self._font(20, bold=True)
                val = self._truncate(draw, spec.adjust_value, vf, center_w)
                draw.text((center_x, 38), val, font=vf, fill=(255, 255, 255), anchor="mm")
            return img

        # Single-line full-height centered mode (fixed font size; truncates cleanly if longer)
        single_text = _capitalize_words(spec.toast or (spec.center if (not spec.left and not spec.right) else ""))
        if single_text:
            y_center = (INFOBAR_HEIGHT // 2) - (5 if spec.page_count > 1 else 0)
            tf = self._font(16, bold=True)
            msg = self._truncate(draw, single_text, tf, INFOBAR_WIDTH - 36)
            if spec.toast:
                text_color = (230, 236, 244) if night_mode else (255, 255, 255)
            elif spec.severity in ("warn", "crit"):
                text_color = theme["accent"]
            else:
                text_color = (128, 142, 158) if night_mode else (255, 255, 255)
            draw.text((INFOBAR_WIDTH // 2, y_center), msg, font=tf, fill=text_color, anchor="mm")
        else:
            # Multi-slot mode (left + right pill + center line) when explicitly configured
            if spec.left:
                ltxt = self._truncate(draw, _capitalize_words(spec.left), self._font(14, bold=True), 110)
                draw.text((12, 15), ltxt, font=self._font(14, bold=True), fill=(240, 244, 248), anchor="lm")

            if spec.right:
                rf = self._font(12, bold=True)
                rtxt = self._truncate(draw, _capitalize_words(spec.right), rf, 116)
                bbox = draw.textbbox((0, 0), rtxt, font=rf)
                tw = bbox[2] - bbox[0]
                pill_x1 = INFOBAR_WIDTH - 10
                pill_x0 = max(124, pill_x1 - tw - 14)
                draw.rounded_rectangle([pill_x0, 5, pill_x1, 25], radius=6, fill=theme["bg"], outline=theme["border"], width=1)
                draw.text(((pill_x0 + pill_x1) // 2, 15), rtxt, font=rf, fill=theme["value"], anchor="mm")

            mid_text = _capitalize_words(spec.center or spec.page_name)
            if mid_text:
                mf = self._font(12, bold=False)
                mid_line = self._truncate(draw, mid_text, mf, INFOBAR_WIDTH - 24)
                mid_color = theme["accent"] if spec.severity in ("warn", "crit") else (196, 206, 220)
                draw.text((INFOBAR_WIDTH // 2, 36), mid_line, font=mf, fill=mid_color, anchor="mm")

        # Bottom row: page indicator dots
        if spec.page_count > 1:
            dot_r = 3
            spacing = 12
            total_w = (spec.page_count - 1) * spacing
            start_x = (INFOBAR_WIDTH - total_w) // 2
            y = INFOBAR_HEIGHT - 8
            for idx in range(spec.page_count):
                cx = start_x + idx * spacing
                if idx == spec.page_index:
                    draw.ellipse([cx - dot_r - 1, y - dot_r - 1, cx + dot_r + 1, y + dot_r + 1], fill=theme["accent"])
                else:
                    draw.ellipse([cx - dot_r, y - dot_r, cx + dot_r, y + dot_r], fill=(72, 82, 98))

        return img

    def to_key_jpeg(self, img: Image.Image) -> bytes:
        # Stream Deck Neo expects 180-degree rotated 96x96 JPEG
        rotated = img.rotate(180)
        return self._encode_jpeg(rotated)

    def to_infobar_jpeg(self, img: Image.Image) -> bytes:
        # Stream Deck Neo infobar also expects 180-degree rotated 248x58 JPEG
        rotated = img.rotate(180)
        return self._encode_jpeg(rotated)
