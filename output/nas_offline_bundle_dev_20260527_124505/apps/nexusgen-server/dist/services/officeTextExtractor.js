"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isOfficeDocumentFileName = isOfficeDocumentFileName;
exports.isSupportedOfficeDocumentFileName = isSupportedOfficeDocumentFileName;
exports.extractOfficeTextFromFile = extractOfficeTextFromFile;
const path_2 = __importDefault(require("path"));
const promises_1 = __importDefault(require("fs/promises"));
const zlib = __importStar(require("zlib"));
const XLSX = __importStar(require("xlsx"));
const SUPPORTED_OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx']);
const OFFICE_EXTENSIONS = new Set([...SUPPORTED_OFFICE_EXTENSIONS, 'doc', 'xls', 'ppt']);
const MAX_TEXT_CHARS = 120000;
function isOfficeDocumentFileName(fileName) {
    const ext = path_2.default.extname(fileName || '').toLowerCase().replace(/^\./, '');
    return OFFICE_EXTENSIONS.has(ext);
}
function isSupportedOfficeDocumentFileName(fileName) {
    const ext = path_2.default.extname(fileName || '').toLowerCase().replace(/^\./, '');
    return SUPPORTED_OFFICE_EXTENSIONS.has(ext);
}
async function extractOfficeTextFromFile(filePath) {
    const ext = path_2.default.extname(filePath || '').toLowerCase().replace(/^\./, '');
    if (!OFFICE_EXTENSIONS.has(ext)) {
        return { isOffice: false, supported: false, text: '' };
    }
    if (!SUPPORTED_OFFICE_EXTENSIONS.has(ext)) {
        return { isOffice: true, supported: false, text: '' };
    }
    const buffer = await promises_1.default.readFile(filePath);
    if (ext === 'xlsx') {
        return {
            isOffice: true,
            supported: true,
            text: normalizeExtractedText(extractXlsxText(buffer)),
        };
    }
    const entries = readZipEntries(buffer);
    const text = ext === 'docx'
        ? extractDocxText(entries)
        : extractPptxText(entries);
    return {
        isOffice: true,
        supported: true,
        text: normalizeExtractedText(text),
    };
}
function normalizeExtractedText(raw) {
    const normalized = raw
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    if (normalized.length <= MAX_TEXT_CHARS)
        return normalized;
    return `${normalized.slice(0, MAX_TEXT_CHARS)}\n\n（内容较长，已截断）`;
}
function extractXlsxText(buffer) {
    const workbook = XLSX.read(buffer, {
        type: 'buffer',
        cellDates: true,
    });
    const sheets = [];
    for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet)
            continue;
        const rows = XLSX.utils.sheet_to_json(sheet, {
            header: 1,
            raw: false,
            defval: '',
        });
        const lines = rows
            .map((row) => row
            .map((cell) => String(cell ?? '').trim())
            .filter(Boolean)
            .join('\t'))
            .filter(Boolean);
        if (lines.length > 0) {
            sheets.push(`【${sheetName}】\n${lines.join('\n')}`);
        }
    }
    return sheets.join('\n\n');
}
function extractDocxText(entries) {
    const docXmlNames = [...entries.keys()]
        .filter((name) => name === 'word/document.xml' ||
        /^word\/(?:header|footer|footnotes|endnotes)\d*\.xml$/.test(name))
        .sort((left, right) => {
        if (left === 'word/document.xml')
            return -1;
        if (right === 'word/document.xml')
            return 1;
        return left.localeCompare(right);
    });
    const chunks = [];
    for (const name of docXmlNames) {
        const xml = entries.get(name)?.toString('utf8') || '';
        const paragraphs = xml
            .split(/<\/w:p>/g)
            .map(extractXmlTextNodes)
            .filter(Boolean);
        if (paragraphs.length > 0) {
            chunks.push(paragraphs.join('\n'));
        }
    }
    return chunks.join('\n\n');
}
function extractPptxText(entries) {
    const slideXmlNames = [...entries.keys()]
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort(compareNaturalPath);
    const slides = [];
    for (const name of slideXmlNames) {
        const xml = entries.get(name)?.toString('utf8') || '';
        const text = extractXmlTextNodes(xml);
        if (text) {
            slides.push(text);
        }
    }
    return slides.join('\n\n');
}
function extractXmlTextNodes(xml) {
    const prepared = xml
        .replace(/<w:tab\s*\/>/g, '\t')
        .replace(/<w:br\s*\/>/g, '\n')
        .replace(/<\/a:p>/g, '\n');
    const parts = [];
    const textNodePattern = /<(?:w:t|a:t)(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:t|a:t)>/g;
    let match;
    while ((match = textNodePattern.exec(prepared)) !== null) {
        parts.push(decodeXmlEntities(match[1] || ''));
    }
    return parts.join('').trim();
}
function decodeXmlEntities(text) {
    return text
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_full, code) => String.fromCodePoint(Number(code)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_full, code) => String.fromCodePoint(parseInt(code, 16)));
}
function compareNaturalPath(left, right) {
    const leftNumber = Number(left.match(/(\d+)(?=\.xml$)/)?.[1] || 0);
    const rightNumber = Number(right.match(/(\d+)(?=\.xml$)/)?.[1] || 0);
    if (leftNumber !== rightNumber)
        return leftNumber - rightNumber;
    return left.localeCompare(right);
}
function readZipEntries(buffer) {
    const eocdOffset = findEndOfCentralDirectory(buffer);
    const entryCount = buffer.readUInt16LE(eocdOffset + 10);
    let centralOffset = buffer.readUInt32LE(eocdOffset + 16);
    const entries = new Map();
    for (let index = 0; index < entryCount && centralOffset + 46 <= buffer.length; index += 1) {
        if (buffer.readUInt32LE(centralOffset) !== 0x02014b50)
            break;
        const compressionMethod = buffer.readUInt16LE(centralOffset + 10);
        const compressedSize = buffer.readUInt32LE(centralOffset + 20);
        const fileNameLength = buffer.readUInt16LE(centralOffset + 28);
        const extraLength = buffer.readUInt16LE(centralOffset + 30);
        const commentLength = buffer.readUInt16LE(centralOffset + 32);
        const localHeaderOffset = buffer.readUInt32LE(centralOffset + 42);
        const fileNameStart = centralOffset + 46;
        const fileName = buffer.toString('utf8', fileNameStart, fileNameStart + fileNameLength);
        if (localHeaderOffset + 30 <= buffer.length && buffer.readUInt32LE(localHeaderOffset) === 0x04034b50) {
            const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
            const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
            const dataStart = localHeaderOffset + 30 + localFileNameLength + localExtraLength;
            const compressedData = buffer.subarray(dataStart, dataStart + compressedSize);
            const data = inflateZipEntry(compressedData, compressionMethod);
            if (data)
                entries.set(fileName, data);
        }
        centralOffset += 46 + fileNameLength + extraLength + commentLength;
    }
    return entries;
}
function inflateZipEntry(data, method) {
    if (method === 0)
        return Buffer.from(data);
    if (method === 8)
        return zlib.inflateRawSync(data);
    return null;
}
function findEndOfCentralDirectory(buffer) {
    const minOffset = Math.max(0, buffer.length - 22 - 0xffff);
    for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
        if (buffer.readUInt32LE(offset) === 0x06054b50) {
            return offset;
        }
    }
    throw new Error('无效的 Office 压缩文档');
}
//# sourceMappingURL=officeTextExtractor.js.map