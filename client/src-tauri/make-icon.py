"""把用户提供的 logo（192x192）放大到 1024 并生成 Tauri 全套图标源文件。"""
from PIL import Image

SRC = r"E:\本地AI模型\client\src-tauri\logo-original.png"
BIG = r"E:\本地AI模型\client\src-tauri\app-icon.png"
UI = r"E:\本地AI模型\client\src\assets\logo.png"

img = Image.open(SRC).convert("RGBA")
print("source:", img.size)

# 放大到 1024：LANCZOS 对这类平面图形效果最好
big = img.resize((1024, 1024), Image.LANCZOS)
big.save(BIG)
print("saved app-icon.png 1024x1024")

# 侧边栏用的 96px 版本（2x 显示）
small = img.resize((96, 96), Image.LANCZOS)
small.save(UI)
print("saved assets/logo.png 96x96")
