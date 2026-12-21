#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""作业生命周期时序图：Run 状态 / G1 提交审核 / D2–D4 项目门 / 红蓝军介入点。

设计坐标 2600x1740，S=2 超采样。内置布局自检（文字溢宽 / 重叠）。
"""
import os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "docs", "assets", "work-lifecycle-sequence.png")
W, H = 2600, 1740
S = 2

FONT_DIR = r"C:\Windows\Fonts"
REG = os.path.join(FONT_DIR, "msyh.ttc")
_b = os.path.join(FONT_DIR, "msyhbd.ttc")
BOLD = _b if os.path.exists(_b) else REG

_fc = {}
def F(size, bold=False):
    k = (size, bold)
    if k not in _fc:
        _fc[k] = ImageFont.truetype(BOLD if bold else REG, size * S)
    return _fc[k]

img = Image.new("RGB", (W * S, H * S), "#FFFFFF")
d = ImageDraw.Draw(img)
TR, WARN = [], []

def P(v):
    return int(round(v * S))

def rr(x, y, w, h, fill, edge, width=2, r=10, dash=False):
    d.rounded_rectangle([P(x), P(y), P(x + w), P(y + h)], radius=P(r),
                        fill=fill, outline=None if dash else edge, width=P(width))
    if dash:
        # 用四段描边模拟虚线框
        for seg in [(x, y, x + w, y), (x, y + h, x + w, y + h), (x, y, x, y + h), (x + w, y, x + w, y + h)]:
            x1, y1, x2, y2 = seg
            L = max(2, int((((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5) / 9))
            for i in range(L):
                if i % 2:
                    continue
                d.line([P(x1 + (x2 - x1) * i / L), P(y1 + (y2 - y1) * i / L),
                        P(x1 + (x2 - x1) * (i + 1) / L), P(y1 + (y2 - y1) * (i + 1) / L)],
                       fill=edge, width=P(width))

def measure(s, size, bold=False):
    x0, y0, x1, y1 = F(size, bold).getbbox(s)
    return (x1 - x0) / S, (y1 - y0) / S

def txt(x, y, s, size=14, color="#1B1F24", bold=False, anchor="mm"):
    d.text((P(x), P(y)), s, font=F(size, bold), fill=color, anchor=anchor)
    w, h = measure(s, size, bold)
    if anchor == "mm":
        r = (x - w / 2, y - h / 2, x + w / 2, y + h / 2)
    elif anchor == "lm":
        r = (x, y - h / 2, x + w, y + h / 2)
    elif anchor == "rm":
        r = (x - w, y - h / 2, x, y + h / 2)
    else:
        r = (x, y, x + w, y + h)
    TR.append((*r, s[:22]))

def vline(x, y1, y2, color="#CBD5E1", width=1, dash=True):
    L = max(2, int(abs(y2 - y1) / 10))
    for i in range(L):
        if dash and i % 2:
            continue
        a, b = y1 + (y2 - y1) * i / L, y1 + (y2 - y1) * (i + 1) / L
        d.line([P(x), P(a), P(x), P(b)], fill=color, width=P(width))

def arrow(x1, y1, x2, y2, color="#5A6B7C", width=2, dashed=False, head=9):
    if dashed:
        L = max(2, int((((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5) / 10))
        for i in range(L):
            if i % 2:
                continue
            d.line([P(x1 + (x2 - x1) * i / L), P(y1 + (y2 - y1) * i / L),
                    P(x1 + (x2 - x1) * (i + 1) / L), P(y1 + (y2 - y1) * (i + 1) / L)],
                   fill=color, width=P(width))
    else:
        d.line([P(x1), P(y1), P(x2), P(y2)], fill=color, width=P(width))
    dx, dy = x2 - x1, y2 - y1
    L = (dx * dx + dy * dy) ** 0.5 or 1
    ux, uy = dx / L, dy / L
    qx, qy = -uy, ux
    d.polygon([(P(x2), P(y2)),
               (P(x2 - ux * head + qx * head * .55), P(y2 - uy * head + qy * head * .55)),
               (P(x2 - ux * head - qx * head * .55), P(y2 - uy * head - qy * head * .55))], fill=color)

# ---------- 标题 ----------
txt(56, 40, "作业生命周期时序：Run 状态 · G1 提交审核 · 红蓝军 · 项目门", 32, "#101820", True, "lm")
txt(2544, 42, "一次 AR 从就绪到验证通过　·　时间向下　·　①–⑳ 为时序步", 16, "#7A8794", False, "rm")
d.line([P(40), P(72), P(2560), P(72)], fill="#E3E6EA", width=P(2))

# ---------- 参与者 ----------
PARTS = [
    ("需求树 AR / SR", "approved → done → verified", "#6B46C1"),
    ("作业服务", "Run 状态机 · 重试 · SLA", "#2B6CB0"),
    ("人（提交审核 / 评审）", "G1 提交闸 · 合并 approve", "#B7791F"),
    ("DSH 运行时", "Agent · 沙箱 · 预算", "#2F855A"),
    ("质量门禁", "CI · 扫描 · 覆盖率", "#0F766E"),
    ("红蓝军", "红军 + 裁判", "#C53030"),
    ("代码托管 GitHub", "分支 · PR · 合并", "#4A5568"),
    ("运营与度量", "事件 · 指标 · 追溯", "#6D28D9"),
]
SL_X, SL_W, N = 250, 265, 8
CX = [SL_X + SL_W * (i + .5) for i in range(N)]
for i, (name, sub, color) in enumerate(PARTS):
    x = CX[i] - SL_W / 2 + 10
    rr(x, 100, SL_W - 20, 62, color, color, 0, 10)
    txt(CX[i], 120, name, 17, "#FFFFFF", True)
    txt(CX[i], 145, sub, 12, "#FFFFFF")

LIFE_TOP, LIFE_BOT = 170, 1540
for i in range(N):
    vline(CX[i], LIFE_TOP, LIFE_BOT, "#D7DEE7", 1, True)
for i in range(N + 1):
    vline(SL_X + SL_W * i, 170, LIFE_BOT, "#EEF1F4", 1, True)

# ---------- 左侧：Run 状态轨 ----------
RAIL_X, RAIL_W = 56, 150
states = [
    ("Draft", 236, 252, "#F2F4F7", "#A0AEC0", False),
    ("Ready", 252, 316, "#EAF2FB", "#7EA6D6", False),
    ("Running", 316, 846, "#EAF2FB", "#2B6CB0", False),
    ("Blocked", 846, 892, "#FFF5F5", "#C53030", True),
    ("InReview", 892, 1020, "#FFF8E8", "#B7791F", False),
    ("GateCheck", 1020, 1180, "#E9F6F1", "#2F855A", False),
    ("Done", 1180, 1310, "#F0FDF4", "#2F855A", False),
    ("留痕（只读）", 1310, 1520, "#F7F8FA", "#CBD5E1", False),
]
txt(RAIL_X + 8, 214, "Run 状态", 14, "#5A6B7C", True, "lm")
for name, y1, y2, fill, edge, dash in states:
    rr(RAIL_X, y1, RAIL_W, max(16, y2 - y1 - 4), fill, edge, 1, 8, dash)
    txt(RAIL_X + RAIL_W / 2, (y1 + y2) / 2, name, 13, edge, True)

# ---------- 右侧：项目门 ----------
GX = 2386
txt(GX, 214, "项目门", 14, "#5A6B7C", True, "lm")
gates = [("D2 方案基线", 236, "#6B46C1", "#F4F1FC"),
         ("D3 开发完成", 1112, "#6B46C1", "#F4F1FC"),
         ("D4 验证通过", 1368, "#6B46C1", "#F4F1FC"),
         ("D5 发布", 1512, "#8A94A0", "#F2F4F7")]
for name, y, edge, fill in gates:
    rr(GX, y - 16, 164, 32, fill, edge, 1, 16)
    txt(GX + 82, y, name, 12, edge, True)

# ---------- 时序步 ----------
steps = [
    (0, 1, "AR 就绪：已分配、可开发", "solid", "#5A6B7C"),
    (1, 3, "创建 Session：preset + skills@ver + 知识注入（锁模板版本）", "solid", "#5A6B7C"),
    (3, 2, "计划 plan 待确认（可选人机协作）", "dash", "#B7791F"),
    (2, 3, "确认 / 调整", "solid", "#B7791F"),
    (3, -1, "改码 + 自测（沙箱 workspace-write · 预算闸）", "solid", "#2F855A"),
    (3, 5, "蓝军产出（剥离自评）", "solid", "#C53030"),
    (5, 3, "claims（证据强制 · ≤3 轮）", "dash", "#C53030"),
    (3, 4, "pre_push 门禁：build / test / lint / secret / forbidden", "solid", "#0F766E"),
    (3, 2, "【G1 提交审核】diff + 摘要（密钥 / 红线 / 范围）", "solid", "#B7791F"),
    (2, 3, "通过 → 放行 push　｜　拒绝 → Blocked", "dash", "#B7791F"),
    (3, 6, "平台代推分支 + draft PR（凭证在平台侧）", "solid", "#4A5568"),
    (6, 4, "CI 结果回写", "dash", "#0F766E"),
    (4, 1, "post_push 判定：覆盖率 / 追溯 / 预算", "dash", "#0F766E"),
    (1, 0, "AR：in_progress → done", "solid", "#6B46C1"),
    (6, 2, "人工 approve（须非提交审核人）", "solid", "#B7791F"),
    (2, 6, "合并", "solid", "#B7791F"),
    (6, 3, "MR 事件 → 触发 review.mr / test.unit", "dash", "#6D28D9"),
    (3, 0, "SR：testing → verified（验证作业 + SIT 引用）", "solid", "#6B46C1"),
    (3, 7, "事件落库：gate_result / pk_claim / token / knowledge_usage", "dash", "#6D28D9"),
    (7, 0, "追溯更新：AR→PR 100% · SR→用例 92%", "dash", "#6D28D9"),
]
for i, (a, b, label, style, color) in enumerate(steps):
    y = 252 + 64 * i
    # 序号
    d.ellipse([P(216), P(y - 11), P(238), P(y + 11)], fill="#F1F5F9", outline="#CBD5E1", width=P(1))
    txt(227, y, str(i + 1), 11, "#64748B", True)
    if b == -1:  # self call
        x = CX[a] + 8
        arrow(x, y - 12, x, y + 12, color, 2)
        d.line([P(x), P(y - 12), P(x + 60), P(y - 12)], fill=color, width=P(2))
        txt(x + 70, y - 12, label, 14, color, False, "lm")
    else:
        x1, x2 = CX[a], CX[b]
        arrow(x1, y, x2, y, color, 2, style == "dash")
        mid = (x1 + x2) / 2
        txt(mid, y - 17, label, 14, color, style == "solid")

# Blocked 分支（拒绝路径）
arrow(CX[2], 856, RAIL_X + RAIL_W + 4, 856, "#C53030", 2, True)
txt(CX[2] - 12, 838, "拒绝：Run → Blocked（原因与审批记录入库）", 13, "#C53030", False, "rm")

# 项目门说明（右侧小注）
for name, y, edge, fill in gates[:3]:
    txt(GX + 82, y + 24, "需证据引用", 11, "#8A94A0")

# ---------- 注记 ----------
NY = 1560
d.line([P(40), P(NY - 14), P(2560), P(NY - 14)], fill="#E3E6EA", width=P(2))
notes = [
    "① 门禁两段式：pre_push（本地沙箱，决定能不能 push）与 post_push（CI 复跑，决定能不能合入）；本地结果不可作为合并依据。",
    "② G1 提交审核只做「安全与授权」判断（有没有密钥、有没有越界、范围对不对）；质量判断留给 MR 评审，两者不得是同一人。",
    "③ 红蓝军只在执行段介入一次，结论作为门禁输入；blocking 模式下未闭合 blocker 阻断合并，advisory 模式只记录。",
    "④ 项目门 D2–D4 管「能否进入下一阶段」（需证据引用），作业闸 G0–G3 管「单次变更」；两组编号不混用。",
    "⑤ 一个 Run 可对应多个 Session（重试开新 Session，Run 不变）；需求状态推进是独立事件，必须可审计。",
    "⑥ push 不是 Agent 的动作：Agent 只能发「推送请求」，审批通过后由平台持凭证代执行（ADR-012）。",
]
for i, s in enumerate(notes):
    txt(56, NY + 16 + i * 30, s, 15, "#5A6B7C", False, "lm")

# ---------- 自检 ----------
def ov(a, b):
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])

bad = 0
for i in range(len(TR)):
    for j in range(i + 1, len(TR)):
        a, b = TR[i], TR[j]
        if ov(a, b):
            ix, iy = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
            if ix > 1 and iy > 1:
                bad += 1
                if bad <= 12:
                    WARN.append(f"文字重叠 「{a[4]}」×「{b[4]}」({ix:.0f}x{iy:.0f})")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
img.resize((W, H), Image.LANCZOS).save(OUT, "PNG", optimize=True)
print("saved:", OUT, os.path.getsize(OUT))
print("texts:", len(TR), "overlaps:", bad, "warnings:", len(WARN))
for w in WARN[:15]:
    print("  !", w)
