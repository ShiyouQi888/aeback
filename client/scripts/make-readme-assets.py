"""生成 README 用的品牌素材：docs/logo.png 与 docs/banner.png。"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(r"E:\本地AI模型")
DOCS = ROOT / "docs"
DOCS.mkdir(parents=True, exist_ok=True)
ICON = ROOT / "client" / "src-tauri" / "app-icon.png"

BG = (13, 16, 23)
BG2 = (24, 30, 42)
ACCENT = (74, 158, 255)
ACCENT2 = (123, 92, 240)
TEXT = (232, 235, 241)
MUTED = (150, 160, 178)
FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_REG = r"C:\Windows\Fonts\msyh.ttc"


def font(size: int, bold: bool = True):
    try:
        return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)
    except OSError:
        return ImageFont.load_default()


# ---------- logo：从 1024 图标缩到 256 ----------
icon = Image.open(ICON).convert("RGBA")
icon.resize((256, 256), Image.LANCZOS).save(DOCS / "logo.png")
print("docs/logo.png 256x256")

# ---------- banner ----------
W, H = 1280, 300
banner = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(banner)
for y in range(H):
    t = y / (H - 1)
    d.line([(0, y), (W, y)], fill=tuple(int(BG[i] + (BG2[i] - BG[i]) * t) for i in range(3)))

# 右侧装饰：同心弧
for r in range(180, 620, 46):
    d.arc([W - 260 - r, H // 2 - r, W - 260 + r, H // 2 + r], start=200, end=340,
          fill=(32, 40, 55), width=2)

# 顶部/底部强调线
d.rectangle([0, 0, W, 4], fill=ACCENT)
d.rectangle([0, H - 4, W, H], fill=ACCENT2)

# logo
logo = icon.resize((132, 132), Image.LANCZOS)
banner.paste(logo, (72, (H - 132) // 2), logo)

# 文案
d.text((236, 74), "Aeback", font=font(64), fill=TEXT)
d.text((240, 156), "本地模型推理控制台 · Local inference console", font=font(22, bold=False), fill=MUTED)

# 特性标签
tags = ["内置 llama.cpp", "OpenAI 兼容", "Claude Code", "多租户密钥"]
x = 240
for t in tags:
    w = d.textlength(t, font=font(15, bold=False))
    d.rounded_rectangle([x, 206, x + w + 28, 240], radius=17, fill=(30, 38, 52), outline=(52, 62, 80))
    d.text((x + 14, 213), t, font=font(15, bold=False), fill=(190, 200, 215))
    x += w + 40

banner.save(DOCS / "banner.png")
print("docs/banner.png 1280x300")
