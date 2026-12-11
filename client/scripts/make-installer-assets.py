"""生成安装器用的位图资源（NSIS / WiX 对尺寸有硬性要求）。

输出：
  installer/header.bmp      150x57   NSIS 页面顶部条
  installer/sidebar.bmp     164x314  NSIS 欢迎/完成页侧栏
  installer/banner.bmp      493x58   WiX 顶部横幅
  installer/dialog.bmp      493x312  WiX 左侧图

NSIS 要求 24 位 BMP（无 alpha），所以统一转 RGB。
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(r"E:\本地AI模型\client")
# 注意：tauri.conf.json 里的资源路径是相对 src-tauri/ 解析的
OUT = ROOT / "src-tauri" / "installer"
OUT.mkdir(parents=True, exist_ok=True)
LOGO = ROOT / "src-tauri" / "app-icon.png"

BG = (14, 17, 23)          # #0e1116
BG2 = (22, 27, 38)
ACCENT = (74, 158, 255)    # #4a9eff
ACCENT2 = (123, 92, 240)   # #7b5cf0
TEXT = (232, 235, 241)
MUTED = (140, 150, 168)

FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_REG = r"C:\Windows\Fonts\msyh.ttc"


def font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    path = FONT_BOLD if bold else FONT_REG
    try:
        return ImageFont.truetype(path, size)
    except OSError:
        return ImageFont.load_default()


def gradient(size, top, bottom) -> Image.Image:
    w, h = size
    img = Image.new("RGB", size, top)
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(1, h - 1)
        c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        d.line([(0, y), (w, y)], fill=c)
    return img


def paste_logo(img: Image.Image, box_h: int, x: int, y: int) -> int:
    logo = Image.open(LOGO).convert("RGBA")
    logo = logo.resize((box_h, box_h), Image.LANCZOS)
    img.paste(logo, (x, y), logo)
    return box_h


def make_header() -> Image.Image:
    img = gradient((150, 57), BG2, BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 55, 150, 57], fill=ACCENT)
    paste_logo(img, 34, 9, 11)
    d.text((50, 13), "Aeback", font=font(17), fill=TEXT)
    d.text((50, 34), "本地推理", font=font(10, bold=False), fill=MUTED)
    return img


def center_text(d: ImageDraw.ImageDraw, y: int, text: str, f: ImageFont.FreeTypeFont,
                fill, width: int = 164) -> None:
    left, top, right, bottom = d.textbbox((0, 0), text, font=f)
    x = (width - (right - left)) / 2
    d.text((x, y - top), text, font=f, fill=fill)


def make_sidebar() -> Image.Image:
    img = gradient((164, 314), BG2, BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 164, 3], fill=ACCENT)

    # logo 居中
    paste_logo(img, 68, (164 - 68) // 2, 46)

    center_text(d, 132, "Aeback", font(26), TEXT)
    center_text(d, 168, "本地推理控制台", font(11, bold=False), MUTED)

    d.line([(30, 196), (134, 196)], fill=(45, 52, 66), width=1)
    center_text(d, 210, "内置 llama.cpp 引擎", font(10, bold=False), MUTED)
    center_text(d, 228, "OpenAI / Claude Code", font(10, bold=False), MUTED)

    d.rectangle([0, 311, 164, 314], fill=ACCENT2)
    return img


def make_banner() -> Image.Image:
    img = gradient((493, 58), BG2, BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 55, 493, 58], fill=ACCENT)
    paste_logo(img, 36, 16, 11)
    d.text((62, 10), "Aeback", font=font(20), fill=TEXT)
    d.text((62, 36), "本地推理控制台 · Local inference console", font=font(10, bold=False), fill=MUTED)
    return img


def make_dialog() -> Image.Image:
    img = gradient((493, 312), BG2, BG)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 493, 4], fill=ACCENT)
    paste_logo(img, 92, 200, 60)
    d.text((176, 168), "Aeback", font=font(30), fill=TEXT)
    d.text((150, 212), "本地推理控制台", font=font(12, bold=False), fill=MUTED)
    d.line([(140, 244), (352, 244)], fill=(45, 52, 66), width=1)
    d.text((128, 258), "内置引擎 · 模型管理 · API 网关", font=font(10, bold=False), fill=MUTED)
    d.rectangle([0, 308, 493, 312], fill=ACCENT2)
    return img


targets = {
    "header.bmp": (make_header(), (150, 57)),
    "sidebar.bmp": (make_sidebar(), (164, 314)),
    "banner.bmp": (make_banner(), (493, 58)),
    "dialog.bmp": (make_dialog(), (493, 312)),
}

for name, (img, size) in targets.items():
    assert img.size == size, f"{name} 尺寸不对: {img.size}"
    img.convert("RGB").save(OUT / name, format="BMP")
    img.convert("RGB").save(OUT / name.replace(".bmp", "-preview.png"))
    print(f"{name} {size[0]}x{size[1]} ok")
