"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.calculateImageFitFrame = calculateImageFitFrame;
exports.generatePptxFile = generatePptxFile;
const pptxgenjs_1 = __importDefault(require("pptxgenjs"));
const fs_2 = __importDefault(require("fs"));
const path_2 = __importDefault(require("path"));
const pptxThemes_1 = require("./pptxThemes");
const GENERATED_DIR = process.env.PPTX_OUTPUT_DIR || path_2.default.resolve(__dirname, '../../data/generated');
async function ensureDir(dir) {
    if (!fs_2.default.existsSync(dir)) {
        fs_2.default.mkdirSync(dir, { recursive: true });
    }
}
function calculateImageFitFrame(input) {
    const { box, image } = input;
    const fit = input.fit ?? 'contain';
    if (image.width <= 0 || image.height <= 0 || box.w <= 0 || box.h <= 0) {
        return box;
    }
    const imageRatio = image.width / image.height;
    const boxRatio = box.w / box.h;
    const shouldMatchWidth = fit === 'contain'
        ? imageRatio >= boxRatio
        : imageRatio < boxRatio;
    const w = shouldMatchWidth ? box.w : box.h * imageRatio;
    const h = shouldMatchWidth ? box.w / imageRatio : box.h;
    return {
        x: box.x + (box.w - w) / 2,
        y: box.y + (box.h - h) / 2,
        w,
        h,
    };
}
function resolveImageUrl(image) {
    const raw = image.url || image.path;
    if (!raw)
        return undefined;
    if (raw.startsWith('/api/ai/generated-image?')) {
        try {
            const urlObj = new URL(raw, 'http://localhost');
            const realUrl = urlObj.searchParams.get('url');
            if (realUrl)
                return realUrl;
        }
        catch {
        }
    }
    return raw;
}
function buildImageConfig(image, box) {
    const naturalWidth = image.naturalWidth || 1600;
    const naturalHeight = image.naturalHeight || 900;
    const fittedBox = calculateImageFitFrame({
        box,
        image: { width: naturalWidth, height: naturalHeight },
        fit: image.fit ?? 'contain',
    });
    const config = {
        x: fittedBox.x,
        y: fittedBox.y,
        w: fittedBox.w,
        h: fittedBox.h,
    };
    if (image.base64) {
        config.data = image.base64;
    }
    else {
        const resolvedUrl = resolveImageUrl(image);
        if (resolvedUrl) {
            config.path = resolvedUrl;
        }
    }
    return config;
}
function hasRenderableImage(image) {
    return !!(image && (image.url || image.path || image.base64));
}
function containsCJK(text) {
    return /[\u4e00-\u9fff\u3400-\u4dbf\u{20000}-\u{2a6df}]/u.test(text);
}
function resolveFontFace(text, theme, type) {
    const hasCJK = containsCJK(text);
    if (type === 'heading') {
        return hasCJK && theme.fontFaceHeadingCJK ? theme.fontFaceHeadingCJK : theme.fontFaceHeading;
    }
    return hasCJK && theme.fontFaceCJK ? theme.fontFaceCJK : theme.fontFace;
}
async function generatePptxFile(params) {
    try {
        const pptx = new pptxgenjs_1.default();
        const theme = (0, pptxThemes_1.getThemePreset)(params.theme?.preset, {
            primaryColor: params.theme?.primaryColor,
            secondaryColor: params.theme?.secondaryColor,
            accentColor: params.theme?.accentColor,
            backgroundColor: params.theme?.backgroundColor,
            fontFace: params.theme?.fontFace,
            fontFaceCJK: params.theme?.fontFaceCJK,
            fontFaceHeading: params.theme?.fontFaceHeading,
            fontFaceHeadingCJK: params.theme?.fontFaceHeadingCJK,
        });
        pptx.layout = params.layout ?? 'LAYOUT_16x9';
        pptx.title = params.title;
        pptx.author = params.author ?? 'NexusGen AI';
        pptx.subject = params.subject ?? params.title;
        pptx.defineSlideMaster({
            title: 'TITLE_SLIDE',
            background: { color: theme.backgroundColor },
            objects: [
                { rect: { x: 0, y: 0, w: '100%', h: 0.08, fill: { color: theme.primaryColor } } },
                { rect: { x: 0, y: '96%', w: '100%', h: 0.08, fill: { color: theme.primaryColor } } },
            ],
        });
        pptx.defineSlideMaster({
            title: 'CONTENT_SLIDE',
            background: { color: theme.backgroundColor },
            objects: [
                { rect: { x: 0, y: 0, w: '100%', h: 0.10, fill: { color: theme.primaryColor } } },
                { rect: { x: 0, y: 0.10, w: '100%', h: 0.04, fill: { color: theme.primaryColor, transparency: 60 } } },
                { rect: { x: 0, y: 0, w: 0.06, h: '100%', fill: { color: theme.primaryColor } } },
            ],
        });
        pptx.defineSlideMaster({
            title: 'SECTION_SLIDE',
            background: { color: theme.primaryColor },
            objects: [
                { rect: { x: 0, y: '85%', w: '100%', h: 0.06, fill: { color: theme.accentColor } } },
            ],
        });
        const titleSlide = pptx.addSlide({ masterName: 'TITLE_SLIDE' });
        switch (theme.coverStyle) {
            case 'centered':
                renderCoverCentered(titleSlide, params, theme, pptx);
                break;
            case 'dark-tech':
                renderCoverDarkTech(titleSlide, params, theme, pptx);
                break;
            case 'ink-wash':
                renderCoverInkWash(titleSlide, params, theme, pptx);
                break;
            case 'minimal-clean':
                renderCoverMinimal(titleSlide, params, theme, pptx);
                break;
            case 'bold-dynamic':
                renderCoverBold(titleSlide, params, theme, pptx);
                break;
            case 'classic':
            default:
                renderCoverClassic(titleSlide, params, theme, pptx);
                break;
        }
        for (let i = 0; i < params.slides.length; i++) {
            const slide = params.slides[i];
            const slideLayout = slide.layout ?? 'content';
            let s;
            if (slideLayout === 'title') {
                s = pptx.addSlide({ masterName: 'SECTION_SLIDE' });
            }
            else {
                s = pptx.addSlide({ masterName: 'CONTENT_SLIDE' });
            }
            if (slide.background) {
                if (slide.background.type === 'solid' && slide.background.color) {
                    s.background = { color: slide.background.color };
                }
                else if (slide.background.type === 'image') {
                    if (slide.background.imageBase64) {
                        s.background = { data: slide.background.imageBase64 };
                    }
                    else if (slide.background.imageUrl || slide.background.imagePath) {
                        s.background = { path: slide.background.imageUrl || slide.background.imagePath };
                    }
                }
            }
            if (slideLayout === 'title' && slide.title) {
                const sectionNum = i + 1;
                s.addText(`0${sectionNum}`, {
                    x: 0.8, y: 0.6, w: 2.0, h: 0.8,
                    fontSize: 48, bold: true, color: theme.lightTextColor,
                    fontFace: resolveFontFace('01', theme, 'heading'),
                    align: 'left',
                    transparency: 30,
                });
                s.addText(slide.title, {
                    x: 1.0, y: 1.8, w: 8.0, h: 1.0,
                    fontSize: 32, bold: true, color: theme.lightTextColor,
                    fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    align: 'left',
                });
                if (slide.content) {
                    const subtitleText = Array.isArray(slide.content)
                        ? slide.content.map(c => c.text).join(' · ')
                        : slide.content.replace(/\n/g, ' · ');
                    s.addText(subtitleText, {
                        x: 1.0, y: 3.2, w: 7.0, h: 0.6,
                        fontSize: 16, color: theme.lightTextColor,
                        fontFace: resolveFontFace(subtitleText, theme, 'body'),
                        align: 'left',
                        transparency: 70,
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            if (slideLayout === 'quote') {
                if (slide.title) {
                    s.addText(slide.title, {
                        x: 0.8, y: 0.35, w: 8.8, h: 1.0,
                        fontSize: 24, bold: true, color: theme.primaryColor,
                        fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    });
                }
                if (slide.content) {
                    const quoteText = Array.isArray(slide.content)
                        ? slide.content.map(c => c.text).join('\n')
                        : slide.content;
                    s.addShape(pptx.shapes.ROUNDED_RECTANGLE, {
                        x: 0.8, y: 1.5, w: 8.4, h: 3.2,
                        rectRadius: 0.3,
                        fill: { color: theme.primaryColor, transparency: 92 },
                        line: { color: theme.primaryColor, width: 0.5, transparency: 60 },
                    });
                    s.addShape(pptx.shapes.RECTANGLE, {
                        x: 0.8, y: 1.5, w: 0.08, h: 3.2,
                        fill: { color: theme.accentColor },
                    });
                    s.addText(quoteText, {
                        x: 1.2, y: 1.8, w: 7.6, h: 2.6,
                        fontSize: 18, color: theme.textColor,
                        fontFace: resolveFontFace(quoteText, theme, 'body'),
                        italic: true,
                        lineSpaceMult: 1.4,
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            if (slideLayout === 'blank') {
                if (slide.title) {
                    s.addText(slide.title, {
                        x: 0.8, y: 0.35, w: 8.8, h: 1.0,
                        fontSize: 24, bold: true, color: theme.primaryColor,
                        fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    });
                }
                if (slide.content) {
                    const contentText = Array.isArray(slide.content)
                        ? slide.content.map(c => c.text).join('\n')
                        : slide.content;
                    s.addText(contentText, {
                        x: 0.8, y: 1.5, w: 8.4, h: 4.8,
                        fontSize: 16, color: theme.textColor,
                        fontFace: resolveFontFace(contentText, theme, 'body'),
                        lineSpaceMult: 1.3,
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            if (slideLayout === 'two-column' && slide.content) {
                if (slide.title) {
                    s.addText(slide.title, {
                        x: 0.6, y: 0.35, w: 8.8, h: 1.0,
                        fontSize: 24, bold: true, color: theme.primaryColor,
                        fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    });
                }
                s.addShape(pptx.shapes.LINE, {
                    x: 0.6, y: 1.15, w: 8.8, h: 0,
                    line: { color: theme.secondaryColor, width: 0.5, transparency: 50 },
                });
                const contentArray = Array.isArray(slide.content)
                    ? slide.content
                    : slide.content.split('\n').map(text => ({ text: text.replace(/^[-*•]\s*/, '').trim(), level: 0 }));
                const colW = (8.4 - 0.4) / 2;
                const col1Items = contentArray.filter((_, idx) => idx % 2 === 0);
                const col2Items = contentArray.filter((_, idx) => idx % 2 === 1);
                const bulletOpts = slide.bulletStyle && slide.bulletStyle.code
                    ? { bullet: { code: slide.bulletStyle.code }, color: slide.bulletStyle.color }
                    : { bullet: true };
                if (col1Items.length > 0) {
                    s.addText(col1Items.map((item, idx, arr) => ({
                        text: item.text,
                        options: { ...bulletOpts, breakLine: idx < arr.length - 1 }
                    })), {
                        x: 0.8, y: 1.4, w: colW, h: 4.8,
                        fontSize: 15, color: theme.textColor,
                        fontFace: resolveFontFace(col1Items.map((i) => i.text).join(''), theme, 'body'),
                        paraSpaceBefore: 10, paraSpaceAfter: 10, lineSpaceMult: 1.3,
                    });
                }
                if (col2Items.length > 0) {
                    s.addText(col2Items.map((item, idx, arr) => ({
                        text: item.text,
                        options: { ...bulletOpts, breakLine: idx < arr.length - 1 }
                    })), {
                        x: 0.8 + colW + 0.4, y: 1.4, w: colW, h: 4.8,
                        fontSize: 15, color: theme.textColor,
                        fontFace: resolveFontFace(col2Items.map((i) => i.text).join(''), theme, 'body'),
                        paraSpaceBefore: 10, paraSpaceAfter: 10, lineSpaceMult: 1.3,
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            if (slideLayout === 'stat') {
                if (slide.title) {
                    s.addText(slide.title, {
                        x: 0.6, y: 0.35, w: 8.8, h: 1.0,
                        fontSize: 24, bold: true, color: theme.primaryColor,
                        fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    });
                }
                s.addShape(pptx.shapes.LINE, {
                    x: 0.6, y: 1.15, w: 8.8, h: 0,
                    line: { color: theme.secondaryColor, width: 0.5, transparency: 50 },
                });
                if (slide.content) {
                    const items = Array.isArray(slide.content)
                        ? slide.content.map(c => c.text)
                        : slide.content.split('\n').map(l => l.replace(/^[-*•]\s*/, '').trim());
                    items.forEach((text, idx) => {
                        const match = text.match(/^(.+?)[:：]\s*(.+)$/);
                        if (match) {
                            const label = match[1];
                            const value = match[2];
                            const yPos = 1.5 + idx * 1.2;
                            s.addText(value, {
                                x: 0.8, y: yPos, w: 8.0, h: 0.7,
                                fontSize: 36, bold: true, color: theme.accentColor,
                                fontFace: resolveFontFace(value, theme, 'heading'),
                            });
                            s.addText(label, {
                                x: 0.8, y: yPos + 0.65, w: 8.0, h: 0.4,
                                fontSize: 14, color: theme.secondaryColor,
                                fontFace: resolveFontFace(label, theme, 'body'),
                            });
                        }
                        else {
                            s.addText(text, {
                                x: 0.8, y: 1.5 + idx * 0.8, w: 8.0, h: 0.6,
                                fontSize: 16, color: theme.textColor,
                                fontFace: resolveFontFace(text, theme, 'body'),
                            });
                        }
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            if (slideLayout === 'two-images') {
                if (slide.title) {
                    s.addText(slide.title, {
                        x: 0.6, y: 0.35, w: 8.8, h: 1.0,
                        fontSize: 24, bold: true, color: theme.primaryColor,
                        fontFace: resolveFontFace(slide.title, theme, 'heading'),
                    });
                }
                s.addShape(pptx.shapes.LINE, {
                    x: 0.6, y: 1.15, w: 8.8, h: 0,
                    line: { color: theme.secondaryColor, width: 0.5, transparency: 50 },
                });
                const renderableImages = (slide.images || []).filter(hasRenderableImage).slice(0, 2);
                const imageY = slide.title ? 1.4 : 0.8;
                const imageBoxH = slide.content ? 2.8 : 4.2;
                const imageBoxes = [
                    { x: 0.8, y: imageY, w: 3.2, h: imageBoxH },
                    { x: 4.6, y: imageY, w: 3.2, h: imageBoxH },
                ];
                for (let imageIdx = 0; imageIdx < renderableImages.length; imageIdx++) {
                    try {
                        const image = renderableImages[imageIdx];
                        const box = imageBoxes[imageIdx];
                        const imgConfig = buildImageConfig(image, box);
                        s.addImage(imgConfig);
                    }
                    catch (imgErr) {
                        console.warn('[PptxService] 图片添加失败:', imgErr);
                    }
                }
                if (slide.content) {
                    const contentText = Array.isArray(slide.content)
                        ? slide.content.map(c => c.text).join('\n')
                        : slide.content;
                    s.addText(contentText, {
                        x: 0.9, y: imageY + imageBoxH + 0.3, w: 8.0, h: 0.8,
                        fontSize: 13, color: theme.secondaryColor,
                        fontFace: resolveFontFace(contentText, theme, 'body'),
                        align: 'center',
                        fit: 'shrink',
                    });
                }
                if (slide.notes)
                    s.addNotes(slide.notes);
                continue;
            }
            const renderableImage = hasRenderableImage(slide.image) ? slide.image : undefined;
            const hasImage = !!renderableImage;
            const imagePosition = slide.image?.position ?? (slideLayout === 'image-left' ? 'left' : slideLayout === 'image-right' ? 'right' : undefined);
            let contentX = 0.8;
            let contentW = 8.4;
            let imageX = 0;
            let imageW = 0;
            if (hasImage && (imagePosition === 'left' || imagePosition === 'right')) {
                imageW = Math.min(slide.image?.width ?? 2.5, 2.5);
                const gap = 0.4;
                if (imagePosition === 'left') {
                    imageX = 0.8;
                    contentX = imageX + imageW + gap;
                    contentW = 9.2 - contentX;
                }
                else {
                    contentX = 0.8;
                    contentW = 9.2 - contentX - imageW - gap;
                    imageX = contentX + contentW + gap;
                }
            }
            if (slide.cardBackground) {
                const cardX = contentX - 0.12;
                const cardY = slide.title ? 1.3 : 0.7;
                const cardW = contentW + 0.24;
                const cardH = slide.title ? 3.8 : 4.4;
                s.addShape(pptx.shapes.ROUNDED_RECTANGLE, {
                    x: cardX, y: cardY, w: cardW, h: cardH,
                    rectRadius: 0.2,
                    fill: {
                        color: slide.cardBackground.color,
                        transparency: slide.cardBackground.transparency ?? 60,
                    },
                    line: { color: theme.secondaryColor, width: 0.5, transparency: 50 },
                    shadow: {
                        type: 'outer',
                        color: '000000',
                        blur: 6,
                        offset: 2,
                        angle: 135,
                        opacity: 0.1,
                    },
                });
            }
            if (slide.highlight) {
                const barY = slide.title ? 1.3 : 0.7;
                const barH = slide.title ? 3.8 : 4.4;
                s.addShape(pptx.shapes.RECTANGLE, {
                    x: contentX - 0.1, y: barY, w: 0.05, h: barH,
                    fill: { color: theme.accentColor },
                });
            }
            if (slide.title) {
                s.addText(slide.title, {
                    x: 0.6, y: 0.35, w: 8.8, h: 1.0,
                    fontSize: 24, bold: true, color: theme.primaryColor,
                    fontFace: resolveFontFace(slide.title, theme, 'heading'),
                });
            }
            s.addShape(pptx.shapes.LINE, {
                x: 0.6, y: 1.15, w: 8.8, h: 0,
                line: { color: theme.secondaryColor, width: 0.5, transparency: 50 },
            });
            if (hasImage && imagePosition && imagePosition !== 'background') {
                const image = renderableImage;
                const imgY = slide.title ? 1.4 : 0.8;
                const imgH = Math.min(image.height ?? 3.0, 3.5);
                try {
                    const box = { x: imageX, y: imgY, w: imageW, h: imgH };
                    const imgConfig = buildImageConfig(image, box);
                    s.addImage(imgConfig);
                }
                catch (imgErr) {
                    console.warn('[PptxService] 图片添加失败:', imgErr);
                }
            }
            if (slide.content) {
                const contentY = slide.title ? 1.4 : 0.8;
                const hasBulletStyle = slide.bulletStyle && slide.bulletStyle.code;
                const bulletColor = slide.bulletStyle?.color;
                const contentArray = Array.isArray(slide.content)
                    ? slide.content.map((item, idx, arr) => {
                        const options = {
                            indentLevel: (item.level ?? 0) > 0 ? Math.min(item.level ?? 0, 3) : 0,
                            breakLine: idx < arr.length - 1,
                        };
                        if (hasBulletStyle) {
                            options.bullet = { code: slide.bulletStyle.code };
                            if (bulletColor)
                                options.color = bulletColor;
                        }
                        else {
                            options.bullet = true;
                        }
                        return { text: item.text, options };
                    })
                    : slide.content.split('\n').map((line, idx, arr) => {
                        const options = { breakLine: idx < arr.length - 1 };
                        if (hasBulletStyle) {
                            options.bullet = { code: slide.bulletStyle.code };
                            if (bulletColor)
                                options.color = bulletColor;
                        }
                        else {
                            options.bullet = true;
                        }
                        return { text: line.replace(/^[-*•]\s*/, '').trim(), options };
                    });
                const hasIndividualColors = contentArray.some((item) => item.options?.color);
                const contentTextForFontCheck = Array.isArray(slide.content)
                    ? slide.content.map(c => c.text).join('')
                    : slide.content;
                const textOptions = {
                    x: contentX, y: contentY,
                    w: contentW, h: 4.5,
                    fontSize: 15,
                    fontFace: resolveFontFace(contentTextForFontCheck, theme, 'body'),
                    paraSpaceBefore: 6,
                    paraSpaceAfter: 6,
                    lineSpaceMult: 1.3,
                };
                if (!hasIndividualColors) {
                    textOptions.color = theme.textColor;
                }
                s.addText(contentArray, textOptions);
            }
            if (slide.chart && slide.chart.data.length > 0) {
                const chartTypeMap = {
                    bar: pptx.charts.BAR,
                    line: pptx.charts.LINE,
                    pie: pptx.charts.PIE,
                    doughnut: pptx.charts.DOUGHNUT,
                    area: pptx.charts.AREA,
                };
                const chartType = chartTypeMap[slide.chart.type] || pptx.charts.BAR;
                const chartData = slide.chart.data.map((series) => ({
                    name: series.name,
                    labels: series.labels,
                    values: series.values,
                }));
                const chartColors = slide.chart.colors || [theme.primaryColor, theme.accentColor, theme.secondaryColor];
                const chartX = contentX;
                const chartW = contentW;
                const chartY = slide.title ? 1.4 : 0.8;
                const chartH = 4.0;
                s.addChart(chartType, chartData, {
                    x: chartX, y: chartY, w: chartW, h: chartH,
                    chartColors: chartColors.slice(0, chartData.length),
                    showTitle: !!slide.chart.title,
                    title: slide.chart.title || '',
                    showLegend: slide.chart.showLegend ?? true,
                    barDir: slide.chart.barDir || 'col',
                    barGrouping: slide.chart.barGrouping || 'clustered',
                    showValue: true,
                    dataLabelPosition: 'outEnd',
                    dataLabelColor: theme.textColor,
                });
            }
            if (slide.notes) {
                s.addNotes(slide.notes);
            }
        }
        await ensureDir(GENERATED_DIR);
        const safeTitle = params.title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '_').substring(0, 30);
        const timestamp = Date.now();
        const filename = `${safeTitle}_${timestamp}.pptx`;
        const filePath = path_2.default.join(GENERATED_DIR, filename);
        await pptx.writeFile({ fileName: filePath });
        const stat = fs_2.default.statSync(filePath);
        const downloadUrl = `/api/pptx/download/${encodeURIComponent(filename)}`;
        return {
            success: true,
            filePath,
            downloadUrl,
            filename,
            fileSize: stat.size,
            message: `PPT 已生成：${filename}（${(stat.size / 1024).toFixed(1)}KB）`,
        };
    }
    catch (error) {
        console.error('[PptxService] 生成失败:', error);
        return {
            success: false,
            message: `PPT 生成失败: ${error.message}`,
        };
    }
}
function renderCoverClassic(slide, params, theme, pptx) {
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: 0.08,
        fill: { color: theme.primaryColor },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: '96%', w: '100%', h: 0.08,
        fill: { color: theme.primaryColor },
    });
    slide.addShape(pptx.shapes.OVAL, {
        x: 7.2, y: -1.5, w: 4.5, h: 4.5,
        fill: { color: theme.primaryColor, transparency: 88 },
        line: { color: theme.primaryColor, width: 0 },
    });
    slide.addShape(pptx.shapes.OVAL, {
        x: 8.5, y: 4.0, w: 2.0, h: 2.0,
        fill: { color: theme.accentColor, transparency: 85 },
        line: { color: theme.accentColor, width: 0 },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0.8, y: 1.8, w: 0.18, h: 3.0,
        fill: { color: theme.accentColor },
    });
    slide.addText(params.title, {
        x: 1.3, y: 1.8, w: 6.5, h: 1.4,
        fontSize: 48, bold: true, color: theme.primaryColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'left',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 1.3, y: 3.3, w: 5.5, h: 0.8,
            fontSize: 22, color: theme.secondaryColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'left',
        });
    }
    slide.addShape(pptx.shapes.LINE, {
        x: 1.3, y: 4.6, w: 7.0, h: 0,
        line: { color: theme.secondaryColor, width: 0.5, transparency: 40 },
    });
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 1.3, y: 4.8, w: 5.0, h: 0.4,
        fontSize: 11, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
    });
}
function renderCoverCentered(slide, params, theme, pptx) {
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: '100%',
        fill: { color: theme.backgroundColor },
    });
    slide.addText(params.title, {
        x: 1.0, y: 2.2, w: 8.0, h: 1.2,
        fontSize: 52, bold: true, color: theme.primaryColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'center',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 1.0, y: 3.6, w: 8.0, h: 0.8,
            fontSize: 24, color: theme.secondaryColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'center',
        });
    }
    slide.addShape(pptx.shapes.LINE, {
        x: 3.5, y: 4.5, w: 3.0, h: 0,
        line: { color: theme.accentColor, width: 2 },
    });
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 1.0, y: 4.8, w: 8.0, h: 0.4,
        fontSize: 12, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
        align: 'center',
    });
}
function renderCoverDarkTech(slide, params, theme, pptx) {
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: '100%',
        fill: { color: theme.backgroundColor },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0.5, y: 0.5, w: 9.0, h: 5.5,
        fill: { color: '000000', transparency: 40 },
        line: { color: theme.primaryColor, width: 1 },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: 0.05,
        fill: { color: theme.primaryColor },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: '98%', w: '100%', h: 0.05,
        fill: { color: theme.primaryColor },
    });
    slide.addText(params.title, {
        x: 1.0, y: 2.0, w: 8.0, h: 1.2,
        fontSize: 50, bold: true, color: theme.primaryColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'center',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 1.0, y: 3.4, w: 8.0, h: 0.8,
            fontSize: 22, color: theme.textColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'center',
        });
    }
    slide.addShape(pptx.shapes.LINE, {
        x: 3.0, y: 4.4, w: 4.0, h: 0,
        line: { color: theme.accentColor, width: 1.5 },
    });
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 1.0, y: 4.7, w: 8.0, h: 0.4,
        fontSize: 11, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
        align: 'center',
    });
}
function renderCoverInkWash(slide, params, theme, pptx) {
    slide.background = { color: theme.backgroundColor };
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: 0.04,
        fill: { color: theme.primaryColor, transparency: 30 },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: '98%', w: '100%', h: 0.04,
        fill: { color: theme.primaryColor, transparency: 30 },
    });
    slide.addText(params.title, {
        x: 1.0, y: 2.0, w: 8.0, h: 1.4,
        fontSize: 56, bold: true, color: theme.primaryColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'center',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 1.0, y: 3.5, w: 8.0, h: 0.8,
            fontSize: 24, color: theme.secondaryColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'center',
        });
    }
    slide.addShape(pptx.shapes.LINE, {
        x: 4.0, y: 4.5, w: 2.0, h: 0,
        line: { color: theme.accentColor, width: 1 },
    });
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 1.0, y: 4.8, w: 8.0, h: 0.4,
        fontSize: 12, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
        align: 'center',
    });
}
function renderCoverMinimal(slide, params, theme, pptx) {
    slide.background = { color: theme.backgroundColor };
    slide.addText(params.title, {
        x: 1.0, y: 2.4, w: 8.0, h: 1.2,
        fontSize: 54, bold: true, color: theme.primaryColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'left',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 1.0, y: 3.7, w: 8.0, h: 0.8,
            fontSize: 20, color: theme.secondaryColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'left',
        });
    }
    slide.addShape(pptx.shapes.LINE, {
        x: 1.0, y: 4.6, w: 2.0, h: 0,
        line: { color: theme.accentColor, width: 2 },
    });
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 1.0, y: 4.9, w: 5.0, h: 0.4,
        fontSize: 10, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
    });
}
function renderCoverBold(slide, params, theme, pptx) {
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '100%', h: '100%',
        fill: { color: theme.backgroundColor },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: 0, y: 0, w: '45%', h: '100%',
        fill: { color: theme.primaryColor },
    });
    slide.addShape(pptx.shapes.RECTANGLE, {
        x: '45%', y: 0, w: '5%', h: '100%',
        fill: { color: theme.accentColor },
    });
    slide.addText(params.title, {
        x: 0.8, y: 2.0, w: 3.8, h: 1.6,
        fontSize: 44, bold: true, color: theme.lightTextColor,
        fontFace: resolveFontFace(params.title, theme, 'heading'),
        align: 'left',
    });
    if (params.subtitle) {
        slide.addText(params.subtitle, {
            x: 0.8, y: 3.7, w: 3.8, h: 0.8,
            fontSize: 18, color: theme.lightTextColor,
            fontFace: resolveFontFace(params.subtitle, theme, 'body'),
            align: 'left',
        });
    }
    slide.addText(params.author ?? 'NexusGen AI', {
        x: 5.5, y: 4.8, w: 4.0, h: 0.4,
        fontSize: 11, color: theme.secondaryColor,
        fontFace: resolveFontFace(params.author ?? 'NexusGen AI', theme, 'body'),
        align: 'right',
    });
}
//# sourceMappingURL=pptxService.js.map