# mupdf-bold-poc — PDF → 文字排版型 HTML / Markdown 转换器

基于 **mupdf.js**（MuPDF WASM）的 PDF 转换管线，输出**文字排版型**（text-layout）结果：绝对定位的 HTML 文本层 + SVG 矢量背景层，或带加粗/颜色/标题的 Markdown。**可直接选中复制、与 PDF 版式逐像素对照**——不是图片型 PDF。

核心价值： 视觉加粗的pdf是 **Tr2 描边伪粗体**（`2 Tr` 渲染模式，非 Bold 字体族），通用文本提取 API 全部丢失该信息。本管线用 mupdf.js 的 **Device 回调**识别 Tr2 → 加粗；用 **StructuredText**（渲染层权威）做位置/字号/颜色/内容；用 **quad** 做旋转水印识别。

---

## 核心能力

| 能力                          | 实现方式                                  | 说明                                                                              |
| ----------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
| **Tr2 加粗识别**        | `Device` fillText+strokeText 双回调匹配 | 电信 PDF 的描边伪粗体（0.36pt 线宽）→ 视觉加粗                                   |
| **渲染层权威坐标**      | `StructuredText.walk({onChar})`         | 位置/字号/颜色/内容全部来自渲染层，天然正确（免三态坐标归一化）                   |
| **嵌入字体 @font-face** | PDF 对象 API 提取 FontFile2 流            | 浏览器字宽与 PDF 完全一致，消除"加粗压字/溢出"                                    |
| **加粗 = text-stroke**  | `-webkit-text-stroke:0.36px`            | 模拟 PDF 的 Tr2 描边效果；**不用 font-weight:800**（合成粗体膨胀 13% 压字） |
| **旋转水印识别**        | onChar`quad` 上边斜率 + 同内容重复≥3   | 任意角度水印（"仅电信业务办理使用"），零角度假设                                  |
| **SVG 背景层**          | Device fillPath/strokePath/fillImage      | 表格线/边框/印章/图片，矢量放大不模糊；图片 SMask 真透明                          |
| **颜色保留**            | onChar color → hex                       | 非黑彩色`<span style="color:#hex">`，纯黑不加色                                 |
| **Markdown 输出**       | ST 段 → 块聚类 → 标题/段落              | `#`/`##` 标题、`**加粗**`、`<span>` 彩色、页间 `---`                    |
| **XFA 字段值**          | 已知限制                                  | mupdf 渲染引擎不画字段值（阅读器会画），HTML/MD 不包含                            |

## 双引擎架构（V2 主版本）

```
主数据源 = StructuredText onChar      ← 每字符: 内容/显示坐标/字号/颜色/quad/字体名
样式层   = Device 回调（Tr2）         ← fillText+strokeText 匹配 → 加粗标注（带线宽）
水印     = onChar quad 旋转 + 重复≥3  ← 渲染层物理数据，无角度假设
背景层   = Device fillPath/fillImage  ← SVG（表格线/印章/图片）
字体     = PDF 对象 API 提取 FontFile → @font-face base64 嵌入 + Type3 字体族映射
```

单管线架构（无 V1 旧版）：ST 渲染层权威数据源，天然正确的坐标/字号/内容，无坐标归一化/补全/修正逻辑。

## 安装

```bash
npm install    # mupdf、marked
# 无原生依赖（WASM 自包含），Node 14+（推荐 18+）
```

## 用法

```bash
# HTML（默认，V2 主版本）
node src/pdf2md.mjs "输入.pdf" -o "输出.html"

# Markdown
node src/pdf2md.mjs "输入.pdf" -o "输出.md"

# 指定页码范围
node src/pdf2md.mjs "输入.pdf" -o "输出.html" --pages 1-5

# 缩放 / 无背景层
node src/pdf2md.mjs "输入.pdf" -o "输出.html" --scale 2
node src/pdf2md.mjs "输入.pdf" -o "输出.html" --no-bg
```

### 可选参数（均可不带，用默认）

| 参数                | 默认 | 说明                        |
| ------------------- | ---- | --------------------------- |
| `--scale N`       | 1    | 输出缩放（2 = 2 倍尺寸）    |
| `--no-bg`         | 开   | 不要 SVG 背景层（仅文本层） |
| `--space-ratio N` | 0.35 | 段内插空格阈值（em）        |
| `--line-eps N`    | 0.55 | 行聚类容差（×字号）        |
| `--block-gap N`   | 1.35 | 块聚类行距阈值（×字号）    |
| `--title-ratio N` | 1.15 | 标题判定（字号/基准）       |
| `--pages N-M`     | 全部 | 页码范围                    |
| `--v1`            | V2   | 旧管线回滚                  |

## HTML 输出结构

```
<body>
  <div class="pageno">第 N 页 / 共 M 页</div>
  <div class="page" style="position:relative;width:…px;height:…px">
    <svg>…表格线/印章/图片…</svg>            ← 背景层（矢量）
    <span style="position:absolute;left:…;top:…;
                 font-size:…;font-family:'嵌入字体';
                 -webkit-text-stroke:0.36px">…</span>  ← 文本层（可选中复制）
  </div>
</body>
```

- **文本层**：绝对定位 span，每行按样式切段（加粗/颜色/字号/字体），`white-space:pre` 保空格
- **背景层**：SVG（表格线/色块/印章），与文本层分离——矢量放大不模糊、无叠影
- **字体**：TrueType 嵌入字体提取为 base64 @font-face（字宽 100% 一致）；Type3（PD4MLSimHei）映射系统黑体 SimHei
- **加粗**：`-webkit-text-stroke:线宽px`（模拟 PDF Tr2 描边，不改变布局宽度）

## Markdown 输出结构

```
**加粗标题**

普通段落，多行合并。

**加粗:标签** 正文

<span style="color:#ff0000"><strong>彩色加粗</strong></span>

---        ← 页分隔
```

- 标题：字号 > 基准(众数)×1.15 升 `#`（ratio≥1.9 用 `##`）
- 加粗：`**文本**`；彩色：`<span style="color:#hex">`（markdown 内嵌 HTML，通用渲染器显示）
- 旋转水印自动过滤；黑色文字不加色

## 能力矩阵（mupdf.js API 使用情况）

| API                                                                       | 用途                                                             |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `Document.openDocument` / `loadPage`                                  | 文档/页面加载                                                    |
| `page.toStructuredText()` + `walk({onChar})`                          | **主数据源**：字符级位置/字号/颜色/quad/字体（渲染层权威） |
| `new Device({fillText, strokeText})`                                    | **Tr2 加粗标注**（唯一能拿渲染模式的 API）                 |
| `DisplayList.run(device)`                                               | 内容流执行                                                       |
| `page.getObject()` / PDF 对象 API（`get`/`resolve`/`readStream`） | **嵌入字体提取**（FontFile2 → @font-face）                |
| `toPixmap` / `asPNG`                                                  | 渲染验证（`alpha=false` 必须）                                 |
| `toStructuredText().asJSON()`                                           | line 级坐标（无 color/Tr2，作参考）                              |
| `StructuredText.asHTML()`                                               | 官方 HTML（缺加粗/背景/水印，仅参考）                            |

## 验证（6 个测试 PDF，fitz 交叉对照 + Chrome 实测）

| 指标       | 结果                                                    |
| ---------- | ------------------------------------------------------- |
| 重叠       | 0（全部 6 PDF）                                         |
| 位置错位   | 0（fitz bbox 对照）                                     |
| 字号偏差   | 0（抽样 567 处，偏差>0.8 的 0 处）                      |
| 缺失字符   | 0（除页面外不可见水印字）                               |
| 加粗       | Tr2 描边全部识别（text-stroke 模拟，Chrome 实测无溢出） |
| 颜色       | 非黑彩色全部保留（hex）                                 |
| 内容完整性 | ST 字符数 ≥ analyzer（ToUnicode 缺失字符也完整）       |

测试集覆盖：电信 Tr2 描边（08be8749/ecd7d38a）、PD4ML 表单局部坐标（d1f347bc/f676a7d8）、显示坐标翻转（fa72c36f）、旋转水印（e3fd3f77/ecd7d38a）、XFA 字段（08be8749 日期框）、画两遍伪粗体（联通 76f2be78）。

## 已知限制

- **Type3 字体无法嵌入**（PD4MLSimHei）：映射系统黑体 SimHei，数字/标点交界可能有 1-4px 轻微溢出（视觉不可见）
- **XFA 字段值**：mupdf 渲染引擎不画（阅读器会画）
- 单字 Tr2（竖排装饰字）标注保守跳过（内容在、不加粗）
- 旋转水印识别需同内容重复≥3 次（孤例旋转字保留）

## 文件结构

```
src/
├── analyzer_st.mjs   # ST 主数据源：collectStChars（onChar）+ collectTr2Spans（Device）
├── mdrender_v2.mjs   # V2 管线：HTML（renderHtmlPositionedV2）+ Markdown（renderMarkdownV2）
├── svg_layer.mjs     # SVG 背景层：collectSvg（path/图片）+ renderPageToPng
├── font_embed.mjs    # 嵌入字体提取（@font-face）+ Type3 字体族映射
├── pdf2md.mjs        # CLI 入口
└── server.mjs        # 浏览器版（拖 PDF → 预览 → 导出 HTML/Markdown）
test/
├── smoke.test.mjs    # npm test 冒烟（Tr2 检测 + HTML/MD 管线）
├── regress_check.mjs # V2 重叠+fitz 对齐回归
├── final_audit.mjs   # V2 最终审计（重叠/内容完整性）
├── size_check.mjs    # 字号对照 fitz
└── batch/            # 运行产物（含真实数据，.gitignore 排除，不入库）
```

## 测试

```bash
npm run test        # 冒烟回归（Tr2 检测 + HTML/MD 管线 + 大文件）
node test/regress_check.mjs   # V2 重叠+fitz 对齐
node test/final_audit.mjs     # V2 最终审计（重叠/内容完整性）
node test/size_check.mjs      # 字号对照 fitz
```

## License

**AGPL-3.0**（本仓库整体）

本项目依赖 [mupdf.js](https://github.com/ArtifexSoftware/mupdf.js)，其提供双许可：

- **GNU AGPL v3** — 开源项目可免费使用。若分发使用 mupdf.js 的软件，或将其作为网络服务提供，必须按 AGPL 发布源码
- **商业许可** — 适用于无法遵守 AGPL 的专有应用 / SaaS 产品（联系 Artifex）

因本项目代码直接调用 mupdf.js（构成衍生作品），**整个仓库按 AGPL-3.0 分发**。使用/修改/网络部署本项目须遵守 AGPL v3（§13 网络条款：作为网络服务提供时须向用户提供源码）。

第三方依赖版权声明见 [THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES)；如认为本仓库内容存在侵权，请按其中的联系方式与我们联系，核实后将及时删除/修改。
