"""Render the luminous layered-D glass DevDeck brand icon to ICO and PNG files using Pillow."""

import math
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SIZE = 1024  # 8x the 128x128 SVG viewBox for buttery anti-aliasing
SCALE = SIZE / 128.0
ICON_SIZES = (16, 24, 32, 48, 64, 128, 256)


def s(val: float) -> float:
    return val * SCALE


def lerp_color(c1, c2, t: float):
    t = max(0.0, min(1.0, t))
    return tuple(int(round(a + (b - a) * t)) for a, b in zip(c1, c2))


def linear_gradient_rgba(size: int, p0, p1, stops, y_min: int = 0, y_max: int | None = None):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    x0, y0 = s(p0[0]), s(p0[1])
    x1, y1 = s(p1[0]), s(p1[1])
    dx, dy = x1 - x0, y1 - y0
    denom = dx * dx + dy * dy
    for y in range(max(0, y_min), size if y_max is None else min(size, y_max)):
        for x in range(size):
            t = max(0.0, min(1.0, ((x - x0) * dx + (y - y0) * dy) / denom))
            col = stops[-1][1]
            for idx in range(len(stops) - 1):
                t0, c0 = stops[idx]
                t1, c1 = stops[idx + 1]
                if t0 <= t <= t1:
                    col = lerp_color(c0, c1, (t - t0) / max(1e-6, t1 - t0))
                    break
            px[x, y] = col
    return img


def d_shape_mask(left: float, top: float, bowl_cx: float, radius: float, corner: float) -> Image.Image:
    """Draw a smooth flat-left, circular-right D silhouette mask."""
    mask = Image.new("L", (SIZE, SIZE), 0)
    d = ImageDraw.Draw(mask)
    x0, y0 = s(left), s(top)
    cy = s(top + radius)
    x1 = s(bowl_cx + radius)
    y1 = s(top + radius * 2)
    cx = s(bowl_cx)
    r = s(radius)
    # Left spine with rounded left corners
    d.rounded_rectangle([x0, y0, cx + r * 0.05, y1], radius=s(corner), fill=255)
    # Fill inner spine right edge flat
    d.rectangle([x0 + s(corner), y0, cx, y1], fill=255)
    # Smooth right semicircle
    d.ellipse([cx - r, cy - r, x1, y1], fill=255)
    return mask


def render_icon() -> Image.Image:
    base = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    # Vivid azure -> cerulean -> sky squircle background
    bg_grad = linear_gradient_rgba(
        SIZE,
        (10, 8),
        (118, 120),
        [
            (0.0, (29, 99, 255, 255)),
            (0.55, (37, 99, 235, 255)),
            (1.0, (56, 189, 248, 255)),
        ],
    )
    bg_mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(bg_mask).rounded_rectangle([s(6), s(6), s(122), s(122)], radius=s(28), fill=255)
    base.paste(bg_grad, (0, 0), bg_mask)

    # Soft radial specular sheen in top-left quadrant
    sheen = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    spx = sheen.load()
    scx, scy = s(36), s(23)
    max_r = s(92)
    for y in range(0, int(s(122))):
        for x in range(0, int(s(122))):
            dist = math.hypot(x - scx, y - scy)
            if dist < max_r:
                alpha = int(round((1.0 - dist / max_r) ** 1.45 * 86))
                spx[x, y] = (255, 255, 255, alpha)
    sheen_masked = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    sheen_masked.paste(sheen, (0, 0), bg_mask)
    base = Image.alpha_composite(base, sheen_masked)

    # Translucent glass border rim
    rim_layer = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    ImageDraw.Draw(rim_layer).rounded_rectangle(
        [s(7), s(7), s(121), s(121)],
        radius=s(27),
        outline=(255, 255, 255, 92),
        width=int(round(s(2))),
    )
    base = Image.alpha_composite(base, rim_layer)

    # Back frosted-glass deck silhouette
    back_mask = d_shape_mask(left=34, top=22, bowl_cx=68, radius=34, corner=4)
    back_layer = Image.new("RGBA", (SIZE, SIZE), (255, 255, 255, 92))
    back_comp = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    back_comp.paste(back_layer, (0, 0), back_mask)
    base = Image.alpha_composite(base, back_comp)

    # Front sculpted pure-white D with hollow cutout revealing the frosted-glass deck silhouette
    outer_mask = d_shape_mask(left=25, top=32, bowl_cx=61, radius=34, corner=6)
    inner_mask = d_shape_mask(left=46, top=50, bowl_cx=62, radius=16, corner=0)
    front_mask = ImageChops.subtract(outer_mask, inner_mask)

    front_grad = linear_gradient_rgba(
        SIZE,
        (26, 30),
        (90, 98),
        [
            (0.0, (255, 255, 255, 255)),
            (1.0, (224, 242, 254, 255)),
        ],
        y_min=int(s(30)),
        y_max=int(s(102)),
    )
    front_comp = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    front_comp.paste(front_grad, (0, 0), front_mask)
    base = Image.alpha_composite(base, front_comp)

    return base


def main() -> None:
    assets_dir = ROOT / "assets"
    public_dir = ROOT / "web" / "public"
    assets_dir.mkdir(parents=True, exist_ok=True)
    public_dir.mkdir(parents=True, exist_ok=True)

    master = render_icon()

    ico_path = assets_dir / "devdeck.ico"
    master.save(ico_path, format="ICO", sizes=[(dim, dim) for dim in ICON_SIZES])
    for dim in ICON_SIZES:
        master.resize((dim, dim), Image.Resampling.LANCZOS).save(
            assets_dir / f"icon-{dim}.png", format="PNG"
        )

    master.resize((192, 192), Image.Resampling.LANCZOS).save(public_dir / "icon-192.png", format="PNG")
    master.resize((512, 512), Image.Resampling.LANCZOS).save(public_dir / "icon-512.png", format="PNG")
    print(f"Generated {ico_path}, icon-{{16..256}}.png, icon-192.png, icon-512.png")


if __name__ == "__main__":
    main()
