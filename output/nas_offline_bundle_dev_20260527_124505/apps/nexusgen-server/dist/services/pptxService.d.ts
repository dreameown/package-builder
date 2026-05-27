export interface PptxSlideImage {
    url?: string;
    path?: string;
    base64?: string;
    position?: 'left' | 'right' | 'top' | 'bottom' | 'center' | 'background';
    width?: number;
    height?: number;
    fit?: 'contain' | 'cover';
    naturalWidth?: number;
    naturalHeight?: number;
}
export interface PptxSlideBackground {
    type: 'solid' | 'image';
    color?: string;
    imageUrl?: string;
    imagePath?: string;
    imageBase64?: string;
}
export interface PptxSlideChartSeries {
    name: string;
    labels: string[];
    values: number[];
}
export interface PptxSlideChart {
    type: 'bar' | 'line' | 'pie' | 'doughnut' | 'area';
    data: PptxSlideChartSeries[];
    title?: string;
    colors?: string[];
    showLegend?: boolean;
    barDir?: 'col' | 'bar';
    barGrouping?: 'clustered' | 'stacked' | 'percentStacked';
}
export interface PptxSlideBulletStyle {
    code: string;
    color?: string;
}
export interface PptxSlideCardBackground {
    color: string;
    transparency?: number;
}
export interface PptxSlideData {
    title?: string;
    content?: string | Array<{
        text: string;
        level?: number;
    }>;
    notes?: string;
    layout?: 'content' | 'title' | 'image-left' | 'image-right' | 'blank' | 'quote' | 'two-column' | 'stat' | 'two-images';
    background?: PptxSlideBackground;
    image?: PptxSlideImage;
    images?: PptxSlideImage[];
    chart?: PptxSlideChart;
    bulletStyle?: PptxSlideBulletStyle;
    cardBackground?: PptxSlideCardBackground;
    highlight?: boolean;
}
export interface PptxGenerateParams {
    title: string;
    subtitle?: string;
    author?: string;
    subject?: string;
    slides: PptxSlideData[];
    theme?: {
        preset?: string;
        primaryColor?: string;
        secondaryColor?: string;
        accentColor?: string;
        backgroundColor?: string;
        fontFace?: string;
        fontFaceCJK?: string;
        fontFaceHeading?: string;
        fontFaceHeadingCJK?: string;
    };
    layout?: 'LAYOUT_16x9' | 'LAYOUT_WIDE' | 'LAYOUT_4x3';
}
export interface PptxGenerateResult {
    success: boolean;
    filePath?: string;
    downloadUrl?: string;
    filename?: string;
    fileSize?: number;
    message?: string;
}
interface FitBox {
    x: number;
    y: number;
    w: number;
    h: number;
}
interface ImageSize {
    width: number;
    height: number;
}
export declare function calculateImageFitFrame(input: {
    box: FitBox;
    image: ImageSize;
    fit?: 'contain' | 'cover';
}): FitBox;
export declare function generatePptxFile(params: PptxGenerateParams): Promise<PptxGenerateResult>;
export {};
//# sourceMappingURL=pptxService.d.ts.map