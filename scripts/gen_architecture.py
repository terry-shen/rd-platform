#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""生成「控制面 / 数据面」架构图（Pillow，无外部依赖）。

设计坐标 2600x1640，按 S=2 超采样后 LANCZOS 下采样。
脚本内置布局自检：文字溢出容器、文字相互重叠都会打印警告，便于无人眼校对时兜底。
"""
import os
from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "docs", "assets", "architecture-control-data-plane.png")
W, H = 2600, 1640
S = 2

FONT_DIR = r"C:\Windows\Fonts"
REG = os.path.join(FONT_DIR, "msyh.ttc")
_bold = os.path.join(FONT_DIR, "msyhbd.ttc")
BOLD = _bold if os.path.exists(_bold) else REG

_fc = {}
def F(size, bold=False):
    k = (size, bold)
    if k not in _fc:
        _fc[k] = ImageFont.truetype(BOLD if bold else REG, size * S)
    return _fc[k]

img = Image.new("RGB", (W * S, H * S), "#FFFFFF")
d = ImageDraw.Draw(img)

TEXT_RECTS = []   # (x0,y0,x1,y1,preview)
WARN = []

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
            rect = (x - w / 2, y - h / 2, x + w / 2, y + h / 2)
        elif anchor == "lm":
            rect = (x, y - h / 2, x + w, y + h / 2)
        elif anchor == "rm":
            rect = (x - w, y - h / 2, x, y + h / 2)
        else:
            rect = (x, y, x + w, y + h)
        TEXT_RECTS.append((*rect, s[:22]))

def box(x, y, w, h, title, lines, fill="#FFFFFF", edge="#7EA6D6", tsize=23, lsize=17,
        tcolor="#12243A", lcolor="#5A6B7C", pad=18):
    rr(x, y, w, h, fill, edge)
    tw, _ = measure(title, tsize, True)
    if tw > w - pad:
        WARN.append(f"标题溢宽 {tw:.0f}>{w-pad:.0f}: {title}")
    n = len(lines)
    cy = y + h / 2 - (n * 24) / 2
    txt(x + w / 2, cy, title, tsize, tcolor, True)
    for i, s in enumerate(lines):
        lw, _ = measure(s, lsize, False)
        if lw > w - pad:
            WARN.append(f"正文溢宽 {lw:.0f}>{w-pad:.0f}: {s}")
        txt(x + w / 2, cy + 30 + i * 25, s, lsize, lcolor)

def arrow(x1, y1, x2, y2, color="#2B6CB0", width=2, dashed=False, head=10):
    if dashed:
        n = max(2, int((((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5) / 12))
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
    pts = [(x2, y2),
           (x2 - ux * head + qx * head * 0.55, y2 - uy * head + qy * head * 0.55),
           (x2 - ux * head - qx * head * 0.55, y2 - uy * head - qy * head * 0.55)]
    d.polygon([(P(a), P(b)) for a, b in pts], fill=color)

# ---------- 标题 ----------
txt(56, 44, "AI 研发作业平台 · 控制面 / 数据面架构", 34, "#101820", True, "lm")
txt(2544, 46, "ADR-009 · 2026-12-14 · 控制面自研，数据面复用 DSH", 17, "#7A8794", False, "rm")
d.line([P(40), P(78), P(2560), P(78)], fill="#E3E6EA", width=P(2))

# ---------- L4 ----------
L4Y, L4H = 100, 160
rr(40, L4Y, 2520, L4H, "#F4F1FC", "#6B46C1", 2, 14)
txt(62, L4Y + 22, "L4  门户与运营", 21, "#4C2E9E", True, "lm")
l4 = [("角色桌面", "我的作业 · 待评审 · 待审批 · 失败待处理"),
      ("运营看板 L0–L3", "总览 · 段位 · 小类 · 明细（下钻 ≤ 3 次）"),
      ("问题 / 风险 / 动作台账", "问题已发生；风险靠触发信号"),
      ("审计查询（六问）", "谁触发 · 模板版本 · 工具 · diff · 谁批")]
bw, gap = 592, 20
for i, (t, sub) in enumerate(l4):
    x = 60 + i * (bw + gap)
    box(x, 162, bw, 84, t, [sub], "#FFFFFF", "#9F8BD6", 19, 14, lcolor="#6B5B95")

# ---------- 双面板 ----------
PY, PH = 300, 690
CX, CW = 40, 1160
DX, DW = 1400, 1160

rr(CX, PY, CW, PH, "#EDF4FC", "#2B6CB0", 2, 14)
txt(CX + 22, PY + 24, "L2  作业层 · 控制面（自研）", 21, "#1A4E86", True, "lm")
txt(CX + CW - 22, PY + 24, "作业定义 · 状态 · 门禁 · 资产治理 · 度量", 15, "#5B7FA6", False, "rm")

rr(DX, PY, DW, PH, "#E9F6F1", "#2F855A", 2, 14)
txt(DX + 22, PY + 24, "L1  DSH 运行时 · 数据面（复用，不重造）", 21, "#1E5B44", True, "lm")
txt(DX + DW - 22, PY + 24, "Agent 循环 · 工具执行 · 沙箱 · 会话日志 · 模型接入", 15, "#4E7F6A", False, "rm")

cw2 = (CW - 44 - 16) / 2
dw2 = (DW - 44 - 16) / 2
ry = [PY + 62, PY + 212, PY + 362, PY + 512]
BH = 138

ctrl = [
    ("作业模板库", ["Git YAML · 版本不可变", "inputs / gates / knowledge / pk"]),
    ("作业服务", ["Run 状态机 · 重试策略", "一个 Run ↔ 多个 Session"]),
    ("门禁引擎", ["pre_push / post_push 两段式", "findings 归一 · 豁免留痕"]),
    ("知识服务", ["条目 schema · 冲突 · 过期", "FTS5 + 文件引用（P0 无向量）"]),
    ("Skill Registry", ["固定版本 · 评测 ≥ 90%", "权限 · 供应链安全"]),
    ("PK 编排与裁判", ["claim 证据强制 · 裁判含人", "轮次与成本闸 ≤ 2.5×"]),
]
for i, (t, ls) in enumerate(ctrl):
    r, c = divmod(i, 2)
    box(CX + 22 + c * (cw2 + 16), ry[r], cw2, BH, t, ls, "#FFFFFF", "#7EA6D6", 21, 15)
box(CX + 22, ry[3], CW - 44, BH, "度量语义层",
    ["fact_* → metric_snapshot → 指标 × 维度 × 时间（口径版本化，可重算）"], "#FFFFFF", "#2B6CB0", 21, 15)

data = [
    ("Agent 循环 & Session", ["一次执行 = 一个 Session", "会话日志 = 审计源"]),
    ("AgentPreset + Skills", ["一个作业类型 = 一个 preset", "skills 固定 name@version"]),
    ("Subagent / AgentTeam", ["作业分解 · DAG · 并行", "红蓝军双 preset 编排"]),
    ("审批 · 权限 · 沙箱", ["审批 / 只读 / workspace-write", "push 前的即时拦截点"]),
    ("工具集 & MCP", ["文件 / 终端 / Git / LSP / Web", "外部系统一律走 MCP"]),
    ("多模型路由", ["DeepSeek 主用 + 备用", "红蓝军不同路由（防共谋）"]),
]
for i, (t, ls) in enumerate(data):
    r, c = divmod(i, 2)
    box(DX + 22 + c * (dw2 + 16), ry[r], dw2, BH, t, ls, "#FFFFFF", "#7CC0A6", 21, 15)
box(DX + 22, ry[3], DW - 44, BH, "Session 日志 / tokenMeter / OTel",
    ["事件源：工具调用 · 耗时 · Token · 产物差异 · 审批结果"], "#FFFFFF", "#2F855A", 21, 15)

# ---------- 中间通道 ----------
MX1, MX2 = CX + CW + 14, DX - 14
MXC = (MX1 + MX2) / 2
forms = [("① 进程内插件", "Host 插件 · P0"), ("② dsh-headless", "批量 / 影子"),
         ("③ ACP / SDK", "进程外解耦"), ("④ webhook", "事件 / 定时")]
for (label, sub), y in zip(forms, [PY + 130, PY + 240, PY + 350, PY + 460]):
    arrow(MX1, y, MX2, y, "#2B6CB0", 3)
    txt(MXC, y - 19, label, 17, "#1A4E86", True)
    txt(MXC, y + 19, sub, 14, "#6B8CAE")

arrow(MX2, PY + 566, MX1, PY + 566, "#2F855A", 3)
txt(MXC, PY + 544, "事件 / 产物回流", 17, "#1E5B44", True)
txt(MXC, PY + 588, "回流给作业与运营", 14, "#5E8C79")

# ---------- 跨层连线（面板 → L3） ----------
GAP_LABEL_Y = PY + PH + 40
arrow(1760, PY + PH, 1760, 1120 - 4, "#2F855A", 2)
txt(1778, GAP_LABEL_Y, "工具调用", 14, "#2F855A", False, "lm")
arrow(2200, PY + PH, 2200, 1120 - 4, "#2F855A", 2)
txt(2218, GAP_LABEL_Y, "MR / CI 操作", 14, "#2F855A", False, "lm")
arrow(1000, 1120 - 4, 1000, PY + PH, "#B7791F", 2, True)
txt(982, GAP_LABEL_Y, "CI / 门禁结果回写", 14, "#B7791F", False, "rm")

# ---------- L4 ↔ 控制面 ----------
arrow(520, L4Y + L4H, 520, PY - 4, "#6B46C1", 2, True)
txt(502, L4Y + L4H + 24, "操作 / 查询", 14, "#6B46C1", False, "rm")
arrow(880, PY - 4, 880, L4Y + L4H, "#6B46C1", 2, True)
txt(898, L4Y + L4H + 24, "指标 / 台账供给", 14, "#6B46C1", False, "lm")

# ---------- L3 ----------
L3Y, L3H = 1120, 140
rr(40, L3Y, 2520, L3H, "#FFF8E8", "#B7791F", 2, 14)
txt(62, L3Y + 22, "L3  工具链与既有系统（通过 MCP / 原生适配接入，平台不重造）", 20, "#8A5A12", True, "lm")
l3 = [("GitHub", "PR / MR / 分支保护"), ("CI / CD", "构建 · 测试 · 部署"),
      ("制品库", "包 · 镜像 · SBOM"), ("需求系统", "Jira / 禅道 / 飞书"),
      ("IM", "飞书 / 企微 / 钉钉")]
bw3 = (2520 - 44 - 4 * 16) / 5
for i, (t, sub) in enumerate(l3):
    x = 62 + i * (bw3 + 16)
    box(x, L3Y + 46, bw3, 80, t, [sub], "#FFFFFF", "#E0B978", 19, 13, lcolor="#8A6A2F")

# ---------- L0 ----------
L0Y, L0H = 1290, 130
rr(40, L0Y, 2520, L0H, "#F2F4F7", "#4A5568", 2, 14)
txt(62, L0Y + 22, "L0  基础设施", 20, "#2D3748", True, "lm")
l0 = [("模型路由", "云端 API + 仓库级回退"), ("执行器 / 沙箱", "本地或远端，按策略"),
      ("存储", "SQLite：会话 / 作业 / 知识"), ("可观测", "OTel · 日志 · 审计导出")]
bw0 = (2520 - 44 - 3 * 16) / 4
for i, (t, sub) in enumerate(l0):
    x = 62 + i * (bw0 + 16)
    box(x, L0Y + 42, bw0, 74, t, [sub], "#FFFFFF", "#A0AEC0", 19, 13, lcolor="#5A6B7C")

# L3 ↔ L0（用文字标注，不画短箭头）
txt(700, 1275, "↑ 算力 / 模型 / 存储", 14, "#4A5568", False, "mm")
txt(1900, 1275, "↑ 运行时托管", 14, "#4A5568", False, "mm")

# ---------- 图例（置底，避免与跨层连线交叉） ----------
LY = 1448
d.line([P(40), P(LY - 10), P(2560), P(LY - 10)], fill="#E3E6EA", width=P(2))
txt(56, LY + 12, "调用形态：① 进程内插件（P0，可即时拦截 git push）　② dsh-headless（批量 / 影子）　③ ACP / SDK（进程外解耦）　④ webhook / schedule（需求与 MR 事件）",
    15, "#4A5568", False, "lm")
txt(56, LY + 40, "回流：Session 日志 · 门禁结果 · Token · PK claim · 知识 / Skill 埋点　｜　段位（设计 / 开发 / 测试 / 发布）是模板层概念，运行时只认识 Session",
    15, "#4A5568", False, "lm")
txt(56, LY + 74, "判据：把 DSH 换掉，平台剩下的必须是资产与规则（模板 / 门禁 / 知识 / Skill / 度量 / 风险台账）；只剩转发层，就不该建这个平台。",
    15, "#8A5A12", False, "lm")
txt(56, LY + 102, "重试：一个作业实例 = 一个 Run；一次执行 = 一个 Session。重试开新 Session，Run 不变 —— 执行尝试与业务实例分离，审计口径才稳定。",
    15, "#4A5568", False, "lm")
txt(56, LY + 130, "红蓝军：DSH 提供双 preset 与多模型编排；裁判规则、证据强制与成本闸由平台裁定（P0 关 / P1 advisory / P2 高风险 blocking）。",
    15, "#4A5568", False, "lm")

# ---------- 自检 ----------
def overlap(a, b):
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])

bad = 0
for i in range(len(TEXT_RECTS)):
    for j in range(i + 1, len(TEXT_RECTS)):
        a, b = TEXT_RECTS[i], TEXT_RECTS[j]
        if overlap(a, b):
            ix = min(a[2], b[2]) - max(a[0], b[0])
            iy = min(a[3], b[3]) - max(a[1], b[1])
            if ix > 1 and iy > 1:
                bad += 1
                if bad <= 12:
                    WARN.append(f"文字重叠: 「{a[4]}」 × 「{b[4]}」 ({ix:.0f}x{iy:.0f})")

os.makedirs(os.path.dirname(OUT), exist_ok=True)
img.resize((W, H), Image.LANCZOS).save(OUT, "PNG", optimize=True)
print("saved:", OUT, os.path.getsize(OUT), "bytes")
print("texts:", len(TEXT_RECTS), "overlaps:", bad, "warnings:", len(WARN))
for w in WARN[:20]:
    print("  !", w)
