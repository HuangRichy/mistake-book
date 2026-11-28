#!/usr/bin/env python3
"""
Generate iOS 18–26 AppIcon assets (Light / Dark / Tinted, 1024x1024) for MistakeBook.
Renders at 2x supersampling (2048x2048) and downsamples with Lanczos for crisp anti-aliasing.
"""

from pathlib import Path
from PIL import Image, ImageDraw

OUT_DIR = Path(__file__).resolve().parent
SIZE = 1024
SS = 2  # 2x supersampling -> 2048x2048
W = SIZE * SS
H = SIZE * SS


def lerp(a: int, b: int, t: float) -> int:
    return int(round(a + (b - a) * t))


def make_vertical_gradient(
    width: int,
    height: int,
    top_rgb: tuple[int, int, int],
    bot_rgb: tuple[int, int, int],
) -> Image.Image:
    grad = Image.new("RGB", (1, height))
    px = grad.load()
    for y in range(height):
        t = y / max(1, height - 1)
        px[0, y] = (
            lerp(top_rgb[0], bot_rgb[0], t),
            lerp(top_rgb[1], bot_rgb[1], t),
            lerp(top_rgb[2], bot_rgb[2], t),
        )
    return grad.resize((width, height), Image.Resampling.BILINEAR)


def draw_rounded_spine_mask(
    width: int,
    height: int,
    rect: tuple[int, int, int, int],
    radius: int,
    spine_right: int,
) -> tuple[Image.Image, Image.Image]:
    """Return (full_card_mask, left_spine_mask) aligned cleanly to the rounded rectangle."""
    card_mask = Image.new("L", (width, height), 0)
    d = ImageDraw.Draw(card_mask)
    d.rounded_rectangle(rect, radius=radius, fill=255)

    spine_clip = Image.new("L", (width, height), 0)
    ds = ImageDraw.Draw(spine_clip)
    ds.rectangle((rect[0], rect[1], spine_right, rect[3]), fill=255)

    spine_mask = Image.new("L", (width, height), 0)
    spine_mask.paste(card_mask, (0, 0), spine_clip)
    return card_mask, spine_mask


def draw_checkmark_stroke(
    draw: ImageDraw.ImageDraw,
    cx: float,
    cy: float,
    radius: float,
    color: tuple[int, ...],
) -> None:
    """Draw a clean bold rounded checkmark centered visually inside the badge circle."""
    stroke = max(4, int(round(radius * 0.24)))
    p1 = (cx - radius * 0.38, cy + radius * 0.02)
    p2 = (cx - radius * 0.10, cy + radius * 0.30)
    p3 = (cx + radius * 0.40, cy - radius * 0.26)
    draw.line([p1, p2, p3], fill=color, width=stroke, joint="curve")
    # Rounded end caps
    cap_r = stroke / 2.0
    for px, py in (p1, p2, p3):
        draw.ellipse((px - cap_r, py - cap_r, px + cap_r, py + cap_r), fill=color)


def render_icon_variant(variant: str) -> Image.Image:
    # Shared notebook & badge geometry (in 2048x2048 supersampled coordinates)
    # Kept well inside iOS squircle safe area with generous breathing room
    card_left = int(W * 0.235)
    card_top = int(H * 0.185)
    card_right = int(W * 0.725)
    card_bottom = int(H * 0.805)
    card_rect = (card_left, card_top, card_right, card_bottom)
    card_radius = int(W * 0.055)
    spine_right = card_left + int(W * 0.088)

    # Three ruled notebook lines
    line_left = spine_right + int(W * 0.062)
    line_h = int(H * 0.024)
    line_r = line_h // 2
    lines = [
        (line_left, int(H * 0.345), card_right - int(W * 0.068)),
        (line_left, int(H * 0.452), card_right - int(W * 0.068)),
        (line_left, int(H * 0.559), card_right - int(W * 0.185)),
    ]

    # Bottom-right check badge
    badge_cx = int(W * 0.695)
    badge_cy = int(H * 0.725)
    badge_r = int(W * 0.155)
    cutout_r = badge_r + int(W * 0.026)

    card_mask, spine_mask = draw_rounded_spine_mask(W, H, card_rect, card_radius, spine_right)

    if variant == "light":
        # Full-bleed opaque navy-to-royal-blue gradient
        bg = make_vertical_gradient(W, H, (23, 45, 96), (37, 86, 176)).convert("RGBA")

        # Subtle soft drop shadow under notebook
        shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shadow)
        sd.rounded_rectangle(
            (card_left + 8, card_top + 18, card_right + 8, card_bottom + 24),
            radius=card_radius,
            fill=(10, 22, 54, 70),
        )
        bg = Image.alpha_composite(bg, shadow)

        # Notebook page (crisp off-white) & soft periwinkle spine
        page_layer = Image.new("RGBA", (W, H), (249, 251, 255, 255))
        bg.paste(page_layer, (0, 0), card_mask)

        spine_layer = Image.new("RGBA", (W, H), (213, 225, 248, 255))
        bg.paste(spine_layer, (0, 0), spine_mask)

        # Ruled lines
        draw = ImageDraw.Draw(bg)
        for lx1, ly, lx2 in lines:
            draw.rounded_rectangle((lx1, ly, lx2, ly + line_h), radius=line_r, fill=(144, 166, 206, 255))

        # Cutout ring matching background tone around badge
        draw.ellipse(
            (badge_cx - cutout_r, badge_cy - cutout_r, badge_cx + cutout_r, badge_cy + cutout_r),
            fill=(30, 68, 144, 255),
        )
        # Emerald green badge + white checkmark
        draw.ellipse(
            (badge_cx - badge_r, badge_cy - badge_r, badge_cx + badge_r, badge_cy + badge_r),
            fill=(25, 196, 89, 255),
        )
        draw_checkmark_stroke(draw, badge_cx, badge_cy, badge_r, (255, 255, 255, 255))

        return bg.convert("RGB").resize((SIZE, SIZE), Image.Resampling.LANCZOS)

    if variant == "dark":
        # Transparent background (alpha=0) so iOS renders its dark glass gradient backdrop
        canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))

        # Luminous cool blue-silver gradient notebook foreground
        page_grad = make_vertical_gradient(W, H, (232, 241, 255), (186, 209, 248)).convert("RGBA")
        canvas.paste(page_grad, (0, 0), card_mask)

        spine_grad = make_vertical_gradient(W, H, (148, 184, 245), (102, 149, 232)).convert("RGBA")
        canvas.paste(spine_grad, (0, 0), spine_mask)

        draw = ImageDraw.Draw(canvas)
        for lx1, ly, lx2 in lines:
            draw.rounded_rectangle((lx1, ly, lx2, ly + line_h), radius=line_r, fill=(70, 102, 158, 255))

        # Punch out a clean transparent separation ring where the badge overlaps the notebook
        cutout_mask = Image.new("L", (W, H), 255)
        cd = ImageDraw.Draw(cutout_mask)
        cd.ellipse(
            (badge_cx - cutout_r, badge_cy - cutout_r, badge_cx + cutout_r, badge_cy + cutout_r),
            fill=0,
        )
        alpha = canvas.getchannel("A")
        cleared_alpha = Image.new("L", (W, H), 0)
        cleared_alpha.paste(alpha, (0, 0), cutout_mask)
        canvas.putalpha(cleared_alpha)

        # Luminous iOS Dark System Green badge + crisp white checkmark
        badge_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        bd = ImageDraw.Draw(badge_layer)
        bd.ellipse(
            (badge_cx - badge_r, badge_cy - badge_r, badge_cx + badge_r, badge_cy + badge_r),
            fill=(48, 209, 88, 255),
        )
        draw_checkmark_stroke(bd, badge_cx, badge_cy, badge_r, (255, 255, 255, 255))
        canvas = Image.alpha_composite(canvas, badge_layer)

        return canvas.resize((SIZE, SIZE), Image.Resampling.LANCZOS)

    if variant == "tinted":
        # Pure grayscale opaque image: solid #000000 background + bright grayscale foreground
        canvas = Image.new("L", (W, H), 0)

        page_grad = make_vertical_gradient(W, H, (236, 236, 236), (192, 192, 192)).convert("L")
        canvas.paste(page_grad, (0, 0), card_mask)

        spine_grad = make_vertical_gradient(W, H, (255, 255, 255), (222, 222, 222)).convert("L")
        canvas.paste(spine_grad, (0, 0), spine_mask)

        draw = ImageDraw.Draw(canvas)
        for lx1, ly, lx2 in lines:
            draw.rounded_rectangle((lx1, ly, lx2, ly + line_h), radius=line_r, fill=68)

        # Solid black cutout ring for clean separation in Tinted/Clear mode
        draw.ellipse(
            (badge_cx - cutout_r, badge_cy - cutout_r, badge_cx + cutout_r, badge_cy + cutout_r),
            fill=0,
        )
        # Bright grayscale badge with dark-cut checkmark for crisp contrast under iOS tinting
        draw.ellipse(
            (badge_cx - badge_r, badge_cy - badge_r, badge_cx + badge_r, badge_cy + badge_r),
            fill=235,
        )
        draw_checkmark_stroke(draw, badge_cx, badge_cy, badge_r, (20,))

        # Save as opaque RGB with identical R==G==B channels (universal Xcode actool compatibility)
        gray_resized = canvas.resize((SIZE, SIZE), Image.Resampling.LANCZOS)
        return Image.merge("RGB", (gray_resized, gray_resized, gray_resized))

    raise ValueError(f"Unknown variant: {variant}")


def main() -> None:
    targets = [
        ("light", OUT_DIR / "AppIcon-Light.png"),
        ("dark", OUT_DIR / "AppIcon-Dark.png"),
        ("tinted", OUT_DIR / "AppIcon-Tinted.png"),
    ]
    for variant, out_path in targets:
        img = render_icon_variant(variant)
        img.save(out_path, format="PNG", optimize=True)
        print(f"Generated {out_path.name}: size={img.size}, mode={img.mode}")


if __name__ == "__main__":
    main()
