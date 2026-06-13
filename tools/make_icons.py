"""Generate Muke Radio PWA icons (synthwave sun over a retro grid).

Usage: python tools/make_icons.py
Writes icon-192/512 and maskable variants into icons/.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parent.parent / "icons"

BG_TOP = (11, 2, 24)
BG_BOTTOM = (42, 10, 74)
MAGENTA = (255, 43, 214)
CYAN = (25, 227, 255)
SUN_TOP = (255, 211, 77)
SUN_MID = (255, 43, 214)
SUN_BOTTOM = (123, 47, 247)


def lerp(c1, c2, t):
    return tuple(int(a + (b - a) * t) for a, b in zip(c1, c2))


def vertical_gradient(size, top, bottom):
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        row = lerp(top, bottom, y / (size - 1))
        for x in range(size):
            px[x, y] = row
    return img


def draw_grid(img, horizon_frac=0.62):
    """Perspective floor grid below the horizon."""
    size = img.width
    horizon = int(size * horizon_frac)
    draw = ImageDraw.Draw(img, "RGBA")
    color = MAGENTA + (110,)
    vanish_x = size // 2
    # radiating verticals
    for i in range(-8, 9):
        x_bottom = vanish_x + i * size // 6
        draw.line([(vanish_x, horizon), (x_bottom, size)], fill=color, width=max(2, size // 256))
    # horizontals, denser near the horizon
    y = horizon
    step = size // 60
    while y < size:
        draw.line([(0, y), (size, y)], fill=color, width=max(2, size // 256))
        step = int(step * 1.55) + 1
        y += step
    return img


def draw_sun(img, horizon_frac=0.62):
    size = img.width
    sun_r = int(size * 0.30)
    cx, cy = size // 2, int(size * horizon_frac) - int(sun_r * 0.25)

    sun = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    spx = sun.load()
    for y in range(cy - sun_r, cy + sun_r + 1):
        if not (0 <= y < size):
            continue
        t = (y - (cy - sun_r)) / (2 * sun_r)
        color = lerp(SUN_TOP, SUN_MID, t * 2) if t < 0.5 else lerp(SUN_MID, SUN_BOTTOM, (t - 0.5) * 2)
        for x in range(cx - sun_r, cx + sun_r + 1):
            if not (0 <= x < size):
                continue
            if (x - cx) ** 2 + (y - cy) ** 2 <= sun_r * sun_r:
                spx[x, y] = color + (255,)

    # classic horizontal stripe cuts in the lower half
    cut = ImageDraw.Draw(sun)
    stripe_y = cy + int(sun_r * 0.05)
    gap = int(size * 0.018)
    while stripe_y < cy + sun_r:
        cut.rectangle([(0, stripe_y), (size, stripe_y + gap)], fill=(0, 0, 0, 0))
        stripe_y += gap * 3
        gap = int(gap * 1.3) + 1

    # glow
    glow = sun.filter(ImageFilter.GaussianBlur(size // 28))
    img.paste(glow, (0, 0), glow)
    img.paste(sun, (0, 0), sun)
    return img


def draw_antenna(img):
    """Small radio-wave arcs above the sun to say 'radio'."""
    size = img.width
    draw = ImageDraw.Draw(img, "RGBA")
    cx, cy = size // 2, int(size * 0.30)
    w = max(3, size // 110)
    for i, r in enumerate((size * 0.085, size * 0.14, size * 0.195)):
        alpha = 235 - i * 50
        draw.arc(
            [cx - r, cy - r, cx + r, cy + r],
            start=215, end=325, fill=CYAN + (alpha,), width=w,
        )
    draw.ellipse(
        [cx - size * 0.018, cy - size * 0.018, cx + size * 0.018, cy + size * 0.018],
        fill=CYAN + (255,),
    )
    return img


def make_icon(size, maskable=False):
    base = 1024  # render large, downscale for crisp edges
    img = vertical_gradient(base, BG_TOP, BG_BOTTOM)
    if maskable:
        # shrink artwork into the 80% safe zone on the same full-bleed bg
        art = vertical_gradient(base, BG_TOP, BG_BOTTOM)
        art = draw_grid(art)
        art = draw_sun(art)
        art = draw_antenna(art)
        inner = int(base * 0.86)
        art = art.resize((inner, inner), Image.LANCZOS)
        off = (base - inner) // 2
        img.paste(art, (off, off))
    else:
        img = draw_grid(img)
        img = draw_sun(img)
        img = draw_antenna(img)
    return img.resize((size, size), Image.LANCZOS)


def main():
    OUT.mkdir(exist_ok=True)
    for size in (192, 512):
        make_icon(size).save(OUT / f"icon-{size}.png")
        make_icon(size, maskable=True).save(OUT / f"icon-maskable-{size}.png")
        print(f"icon-{size}.png + maskable written")


if __name__ == "__main__":
    main()
