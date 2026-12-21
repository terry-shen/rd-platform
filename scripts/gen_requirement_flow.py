#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""生成「项目维度：需求分解链（客户需求 → OR → IR → SR → AR）」图。

设计坐标 2600x1340，S=2 超采样后 LANCZOS 下采样。
内置布局自检：文字溢出、文字重叠都会打印警告。
"""
import os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "docs", "assets", "requirement-decomposition.png")
W, H = 2600, 1380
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

def rr(x, y, w, h, fill, edge, width=2, r=12):
    d.rounded_rectangle([P(x), P(y), P(x + w), P(y + h)], radius=P(r),
                        fill=fill, outline=edge, width=P(width))

def measure(s, size, bold=False):
    x0, y0, x1, y1 = F(size, bold).getbbox(s)
    return (x1 - x0) / S, (y1 - y0) / S

def txt(x, y, s, size=20, color="#1B1F24", bold=False, anchor="mm", track=True):
    d.text((P(x), P(y)), s, font=F(size, bold), fill=color, anchor=anchor)
    if track:
        w, h = measure(s, size, bold)
        if anchor == "mm":
            r = (x - w / 2, y - h / 2, x + w / 2, y + h / 2)
        elif anchor == "lm":
            r = (x, y - h / 2, x + w, y + h / 2)
        elif anchor == "rm":
            r = (x - w, y - h / 2, x, y + h / 2)
        else:
            r = (x, y, x + w, y + h)
        TR.append((*r, s[:20]))

def check_w(s, size, limit, bold=False, tag=""):
    w, _ = measure(s, size, bold)
    if w > limit:
        WARN.append(f"{tag} 溢宽 {w:.0f}>{limit:.0f}: {s}")

def arrow(x1, y1, x2, y2, color="#2B6CB0", width=2, dashed=False, head=9):
    if dashed:
        n = max(2, int((((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5) / 10))
        for i in range(n):
            if i % 2:
                continue
            ax, ay = x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n
            bx, by = x1 + (x2 - x1) * (i + 1) / n, y1 + (y2 - y1) * (i + 1) / n
            d.line([P(ax), P(ay), P(bx), P(by)], fill=color, width=P(width))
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
txt(56, 42, "项目维度：需求分解链与追溯", 34, "#101820", True, "lm")
txt(2544, 44, "客户需求 → OR → IR → SR → AR → 实现/验证　·　角色 / 产出物 / 退出条件", 17, "#7A8794", False, "rm")
d.line([P(40), P(76), P(2560), P(76)], fill="#E3E6EA", width=P(2))

# ---------- A. 分解链 ----------
CW, GAPC, NY = 380, 26, 150
CH = 440
levels = [
    dict(chip="L0", name="客户需求 CR", color="#4A5568", fill="#F2F4F7",
         role="客户 / 市场", out=["客户原话、合同、招标", "客户需求单（原始记录）"],
         exit_=["来源可追溯", "客户签字/确认"], rel="1"),
    dict(chip="L1", name="OR 产品包需求", color="#6B46C1", fill="#F4F1FC",
         role="研发产品管理工程师", out=["OR：价值主张、范围边界", "验收标准、目标版本"],
         exit_=["验收标准可测", "客户可确认"], rel="1 → N"),
    dict(chip="L2", name="IR 初始需求", color="#2B6CB0", fill="#EDF4FC",
         role="研发 SE", out=["IR：技术解读、影响面", "约束、可行性结论"],
         exit_=["依赖与风险已列", "SE 分析完成"], rel="1 → N"),
    dict(chip="L3", name="SR 系统需求", color="#2F855A", fill="#E9F6F1",
         role="研发 SE", out=["SR：系统功能 / 非功能", "接口 / 数据要求"],
         exit_=["可测试、可分配", "每条有验证方式"], rel="1 → N"),
    dict(chip="L4", name="AR 分配需求", color="#B7791F", fill="#FFF8E8",
         role="设计师", out=["AR：分配到模块 / 组件", "详细设计（接口 + 验收）"],
         exit_=["可独立开发与单测", "有明确接口"], rel="1 → N"),
    dict(chip="V", name="实现与验证", color="#C53030", fill="#FFF5F5",
         role="开发 / 测试工程师", out=["代码变更 + 单测", "SR 验证报告 + SIT"],
         exit_=["门禁全绿", "追溯完整"], rel="—"),
]
xs = [60 + i * (CW + GAPC) for i in range(6)]
for i, lv in enumerate(levels):
    x = xs[i]
    rr(x, NY, CW, CH, lv["fill"], lv["color"], 2, 14)
    # 头部
    d.rounded_rectangle([P(x), P(NY), P(x + CW), P(NY + 58)], radius=P(14), fill=lv["color"])
    d.rectangle([P(x), P(NY + 44), P(x + CW), P(NY + 58)], fill=lv["color"])
    txt(x + 22, NY + 29, lv["chip"], 17, "#FFFFFF", True, "lm")
    txt(x + 62, NY + 29, lv["name"], 19, "#FFFFFF", True, "lm")
    check_w(lv["name"], 19, CW - 80, True, "卡头")
    # 责任角色
    yy = NY + 84
    txt(x + 22, yy, "责任角色", 13, "#8A94A0", False, "lm")
    txt(x + 22, yy + 24, lv["role"], 16, "#1B1F24", True, "lm")
    check_w(lv["role"], 16, CW - 44, True, "角色")
    # 产出物
    yy += 62
    txt(x + 22, yy, "产出物", 13, "#8A94A0", False, "lm")
    for j, s in enumerate(lv["out"]):
        txt(x + 22, yy + 24 + j * 24, s, 15, "#334155", False, "lm")
        check_w(s, 15, CW - 44, False, "产出")
    # 退出条件
    yy += 96
    txt(x + 22, yy, "退出条件（门禁）", 13, "#8A94A0", False, "lm")
    for j, s in enumerate(lv["exit_"]):
        txt(x + 22, yy + 24 + j * 24, "· " + s, 15, lv["color"], False, "lm")
        check_w("· " + s, 15, CW - 44, False, "退出")
    # 数量关系
    txt(x + CW - 22, NY + CH - 26, lv["rel"], 15, "#8A94A0", False, "rm")

# 箭头
for i in range(5):
    x1, x2 = xs[i] + CW + 3, xs[i + 1] - 3
    y = NY + CH / 2
    c = levels[i + 1]["color"]
    arrow(x1, y, x2, y, c, 3)
    label = ["沟通", "分析", "设计", "分配", "实现 / 验证"][i]
    txt((x1 + x2) / 2, y - 46, label, 14, c, True)
    txt((x1 + x2) / 2, y + 40, "1:N", 13, "#8A94A0")

# ---------- B. 追溯矩阵 ----------
BY = 640
txt(56, BY - 12, "B  追溯矩阵（RTM）：行 → 列 覆盖数 / 总数", 20, "#101820", True, "lm")
MX, MW = 60, 1140
cols = ["→ IR", "→ SR", "→ AR", "→ 变更", "→ 用例"]
rows = ["OR", "IR", "SR", "AR"]
cells = {
    ("OR", 0): ("3 / 3", "g"), ("IR", 1): ("5 / 5", "g"), ("SR", 2): ("12 / 14", "a"),
    ("SR", 4): ("11 / 12", "a"), ("AR", 3): ("12 / 12", "g"),
}
rowh, colh = 62, 56
c0 = MX + 150
cwid = (MW - 150) / 5
rr(MX, BY + 16, MW, 16 + colh + rowh * 4, "#FFFFFF", "#DDE2E7", 1, 10)
for j, c in enumerate(cols):
    txt(c0 + cwid * (j + .5), BY + 16 + colh / 2, c, 16, "#5A6B7C", True)
for i, r in enumerate(rows):
    y = BY + 16 + colh + rowh * i
    if i:
        d.line([P(MX), P(y), P(MX + MW), P(y)], fill="#EDF0F3", width=P(1))
    txt(MX + 75, y + rowh / 2, r, 18, "#101820", True)
    for j in range(5):
        key = (r, j)
        cx = c0 + cwid * j
        if key in cells:
            val, tone = cells[key]
            fill = {"g": "#E9F6F1", "a": "#FFF8E8"}[tone]
            edge = {"g": "#7CC0A6", "a": "#E0B978"}[tone]
            d.rounded_rectangle([P(cx + 10), P(y + 12), P(cx + cwid - 10), P(y + rowh - 12)],
                                radius=P(8), fill=fill, outline=edge, width=P(1))
            txt(cx + cwid / 2, y + rowh / 2, val, 15, "#1B1F24", True)
        else:
            txt(cx + cwid / 2, y + rowh / 2, "—", 15, "#C3C9D0")

# 右侧：覆盖率 + 流动时长
PXS = 1240
txt(PXS, BY - 12, "C  覆盖率与需求流动效率", 20, "#101820", True, "lm")
covs = [("OR→IR 分解率", "100%", "g"), ("IR→SR 分配率", "100%", "g"),
        ("SR→AR 分配率", "86%", "a"), ("SR→用例覆盖", "92%", "a"),
        ("AR→变更覆盖", "100%", "g"), ("孤儿需求", "2", "r"),
        ("悬挂需求", "1", "r")]
for i, (n, v, tone) in enumerate(covs):
    cx_, cy_ = PXS + (i % 2) * 620, BY + 16 + (i // 2) * 60
    rr(cx_, cy_, 600, 52, "#FFFFFF", "#DDE2E7", 1, 10)
    dot = {"g": "#2F855A", "a": "#B7791F", "r": "#C53030"}[tone]
    d.ellipse([P(cx_ + 18), P(cy_ + 20), P(cx_ + 30), P(cy_ + 32)], fill=dot)
    txt(cx_ + 42, cy_ + 26, n, 15, "#334155", False, "lm")
    txt(cx_ + 578, cy_ + 26, v, 17, "#101820", True, "rm")

txt(PXS, BY + 262, "各层平均停留（瓶颈：SR 3.2 天）", 15, "#5A6B7C", False, "lm")
flow = [("OR", 2.1, "#6B46C1"), ("IR", 1.4, "#2B6CB0"), ("SR", 3.2, "#C53030"), ("AR", 2.8, "#B7791F")]
for i, (n, v, c) in enumerate(flow):
    y = BY + 280 + i * 36
    txt(PXS + 10, y + 14, n, 15, "#334155", True, "lm")
    d.rounded_rectangle([P(PXS + 52), P(y + 4), P(PXS + 52 + 520), P(y + 24)], radius=P(8), fill="#F2F4F7")
    d.rounded_rectangle([P(PXS + 52), P(y + 4), P(PXS + 52 + 520 * v / 3.4), P(y + 24)],
                        radius=P(8), fill=c)
    txt(PXS + 600, y + 14, f"{v} 天", 15, "#101820", True, "lm")

# ---------- D. 阶段门 ----------
DY = 1100
txt(56, DY - 14, "D  项目阶段与阶段门（IPD 轻量版：5 阶段 / 5 门）", 20, "#101820", True, "lm")
stages = [("概念", "D1 需求承诺", False), ("计划", "D2 方案基线", False),
          ("开发", "D3 开发完成", True), ("验证", "D4 验证通过", False),
          ("发布", "D5 发布", False)]
sw = (2520 - 4 * 20) / 5
for i, (n, g, now) in enumerate(stages):
    x = 60 + i * (sw + 20)
    rr(x, DY + 14, sw, 74, "#E9F6F1" if now else "#FFFFFF",
       "#2F855A" if now else "#DDE2E7", 2 if now else 1, 12)
    txt(x + 22, DY + 44, n, 19, "#101820", True, "lm")
    txt(x + sw - 22, DY + 44, g, 15, "#2F855A" if now else "#8A94A0", True, "rm")
    if now:
        txt(x + sw / 2, DY + 84, "当前阶段", 12, "#2F855A", True)

# ---------- 注记 ----------
NY2 = 1230
d.line([P(40), P(NY2 - 12), P(2560), P(NY2 - 12)], fill="#E3E6EA", width=P(2))
notes = [
    "① 分解三原则：不可跨层（SR 不能直接从客户需求来）· 可验证（每条 SR/AR 自带验证方式）· 单一真相（需求树主数据只在一处，禁止 Jira 与平台双写）。",
    "② 阶段门 vs 作业门禁：阶段门管「能不能进入下一阶段」，作业门禁管「这次变更能不能合入」；混用会互相卡死。",
    "③ 追溯必须自动：分支名与 commit trailer（X-DSH-Requirement: AR-xxx）自动挂接，人只做确认；靠人填表两周就烂。",
    "④ 快速通道：小需求允许 OR/IR、SR/AR 合并，但必须显式标记合并原因，并在看板上单列，防止「合并」变成「跳过」。",
]
for i, s in enumerate(notes):
    txt(56, NY2 + 20 + i * 32, s, 15, "#5A6B7C", False, "lm")

# ---------- 自检 ----------
def ov(a, b):
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])

bad = 0
for i in range(len(TR)):
    for j in range(i + 1, len(TR)):
        a, b = TR[i], TR[j]
        if ov(a, b):
            ix = min(a[2], b[2]) - max(a[0], b[0])
            iy = min(a[3], b[3]) - max(a[1], b[1])
            if ix > 1 and iy > 1:
                bad += 1
                if bad <= 10:
                    WARN.append(f"文字重叠: 「{a[4]}」×「{b[4]}」({ix:.0f}x{iy:.0f})")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
img.resize((W, H), Image.LANCZOS).save(OUT, "PNG", optimize=True)
print("saved:", OUT, os.path.getsize(OUT))
print("texts:", len(TR), "overlaps:", bad, "warnings:", len(WARN))
for w in WARN[:15]:
    print("  !", w)
