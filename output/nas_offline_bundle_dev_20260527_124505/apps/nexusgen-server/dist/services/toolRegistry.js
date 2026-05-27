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
exports.getToolDefinition = getToolDefinition;
exports.getModelToolDefinitions = getModelToolDefinitions;
exports.getModelToolDefinitionsByNames = getModelToolDefinitionsByNames;
exports.executeRegisteredToolCall = executeRegisteredToolCall;
const path_2 = __importDefault(require("path"));
const promises_1 = __importDefault(require("fs/promises"));
const mime_types_2 = __importDefault(require("mime-types"));
const nasIndexSearchClient_1 = require("./nasIndexSearchClient");
const searchQueryExpansionService_1 = require("./searchQueryExpansionService");
const effectiveStoragedPools_1 = require("./effectiveStoragedPools");
const nasStorageClient_1 = require("./nasStorageClient");
const permissionsService_1 = require("./permissionsService");
const storagedConfigService_1 = require("./storagedConfigService");
const userFsDefaults_1 = require("./userFsDefaults");
const nasLocalAclClient_1 = require("./nasLocalAclClient");
const officeTextExtractor_1 = require("./officeTextExtractor");
const MAX_READ_FILE_PREVIEW_CHARS = 2000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const DEFAULT_DOCUMENT_CHUNK_CHARS = 4000;
const MIN_DOCUMENT_CHUNK_CHARS = 500;
const MAX_DOCUMENT_CHUNK_CHARS = 8000;
const DEFAULT_CHUNK_SUMMARY_CHARS = 700;
const DEFAULT_REDUCED_SUMMARY_CHARS = 1600;
const MAX_SUMMARY_TARGET_CHARS = 2000;
const MAX_REDUCE_CHUNKS = 120;
const TOOL_DEFINITIONS = [
    {
        name: 'createTodo',
        description: '创建新的待办事项。用于用户明确要求新增、记录、安排一个任务时。不要用它更新或删除已有任务。',
        inputSchema: {
            type: 'object',
            properties: {
                text: { type: 'string', description: '待办事项的完整文本，保留用户原始意图。' },
                priority: { type: 'string', enum: ['normal', 'important', 'urgent'], description: '任务优先级；用户未说明时使用 normal。' },
                dueDate: { type: 'string', description: '截止日期或时间，优先使用 ISO 8601 字符串；用户未说明时留空。' },
            },
            required: ['text'],
        },
        syntheticFinalText: (_args, result) => {
            if (result?.success !== true || !result?.todo?.text)
                return null;
            const dueText = result.todo.dueDate ? `（截止：${result.todo.dueDate}）` : '';
            return `已创建待办：${result.todo.text}${dueText}`;
        },
    },
    {
        name: 'searchTodos',
        description: '搜索现有待办事项。用于列出、查找、确认待办内容，或在更新/删除前先定位候选任务。',
        inputSchema: {
            type: 'object',
            properties: {
                keyword: { type: 'string', description: '用于匹配任务文本的关键词；留空时列出最近的待办。' },
                status: { type: 'string', enum: ['pending', 'completed', 'all'], description: '按状态筛选，默认为 all。' },
            },
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('待办', result),
    },
    {
        name: 'updateTodo',
        description: '更新一个已有待办事项。通过 targetText 搜索当前任务；如果确认流已选中候选，可传 selectedEntityId 直接更新。',
        inputSchema: {
            type: 'object',
            properties: {
                targetText: { type: 'string', description: '要更新的任务当前文本或关键词；有 selectedEntityId 时可作为上下文保留。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体待办 ID，用于消除歧义。' },
                newText: { type: 'string', description: '新的任务文本；未提供则保留原文本。' },
                priority: { type: 'string', enum: ['normal', 'important', 'urgent'], description: '新的优先级；未提供则保留原值。' },
                completed: { type: 'boolean', description: '是否标记为完成；未提供则保留原状态。' },
                dueDate: { type: 'string', description: '新的截止日期；传 null/空值以外的字符串才会覆盖。' },
                confirmed: { type: 'boolean', description: '确认流恢复时可传 true；此工具主要依赖 selectedEntityId 定位。' },
            },
            required: ['targetText'],
        },
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => {
            if (result?.success !== true || !result?.todo?.text)
                return null;
            return `已更新待办：${result.todo.text}`;
        },
    },
    {
        name: 'deleteTodo',
        description: '删除单个待办事项。支持模糊匹配并在多个候选时暂停确认。用户要求清空/删除所有待办时必须使用 deleteAllTodos。',
        inputSchema: {
            type: 'object',
            properties: {
                targetText: { type: 'string', description: '要删除的待办文本或关键词。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体待办 ID。' },
                confirmed: { type: 'boolean', description: '外层确认流恢复时传 true；用于兼容确认后的继续执行。' },
            },
            required: ['targetText'],
        },
        requiresConfirmation: true,
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true ? '已删除该待办事项。' : null,
    },
    {
        name: 'deleteAllTodos',
        description: '删除当前用户的所有待办事项。此操作不可撤销，必须在用户明确要求清空/删除全部待办并确认后执行。',
        inputSchema: {
            type: 'object',
            properties: {
                confirmed: { type: 'boolean', description: '用户确认删除全部待办后传 true；未确认时返回 confirmationPayload。' },
            },
        },
        requiresConfirmation: true,
        syntheticFinalText: (_args, result) => result?.success === true ? `已删除全部 ${result.deletedCount} 个待办事项。` : null,
    },
    {
        name: 'searchLocalFiles',
        description: '在当前 NAS/Iroh 文件索引中搜索非图片文件，包括文档、代码、音频、视频和普通文件。优先使用当前 NAS 多模态/向量检索实现；不要改用旧 fileToolHandler。用户要求查看、列出、寻找本地文件时应直接调用，不要先反问关键词。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '搜索词。可描述文件名、扩展名、路径片段、内容语义或用户记得的文件主题；如果用户只说查看本地文件/最近文件，可用用户原话或留空表示泛搜。' },
                limit: { type: 'number', description: '返回数量上限，默认 20，最大 100。' },
                fileType: { type: 'string', description: '可选扩展名或类型，如 pdf、docx、txt、md、zip；不要带点号。' },
                intent: { type: 'string', enum: ['semantic', 'identity', 'hybrid'], description: 'semantic=按语义内容查找，identity=按文件名/路径精确意图查找，hybrid=混合。' },
            },
            required: ['query'],
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('文件', result),
    },
    {
        name: 'searchLocalFolders',
        description: '在当前 NAS 文件系统中列出或搜索文件夹/目录。用户要求“本地有哪些文件夹、列出目录、搜索文件夹、查看资料夹”时必须使用；不要用 searchLocalFiles 代替目录列表。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '可选搜索词。可匹配文件夹名或路径片段；留空时列出 parentId 下的直接子文件夹。' },
                parentId: { type: 'string', description: '可选父目录逻辑路径或目录 ID；未提供时使用当前用户默认文档目录。' },
                limit: { type: 'number', description: '返回数量上限，默认 20，最大 100。' },
                recursive: { type: 'boolean', description: '是否递归搜索子目录。未指定时，带 query 默认递归，空 query 默认只列直接子目录。' },
            },
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('文件夹', result),
    },
    {
        name: 'searchLocalImages',
        description: '在当前 NAS/Iroh 图片索引中搜索本地图片。支持自然语言搜图、人物/场景/物体语义、标签和美学评分筛选，继续使用当前 NAS 多模态实现。用户要求查看相册、图片或搜图时应直接调用，不要先反问关键词。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '图片搜索描述，例如人物、地点、物体、画面风格、截图内容或文件名线索；用户没有给关键词时，用用户原话或“图片/相册”作为 query。' },
                limit: { type: 'number', description: '返回数量上限，默认 20，最大 100。' },
                minAestheticScore: { type: 'number', description: '可选最低美学评分，用于筛选更高质量照片。' },
                intent: { type: 'string', enum: ['semantic', 'identity', 'hybrid'], description: 'semantic=按视觉语义查找，identity=按文件身份线索查找，hybrid=混合。' },
            },
            required: ['query'],
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('图片', result),
    },
    {
        name: 'searchLocalMedia',
        description: '先把用户的自然语言媒体搜索请求理解成结构化搜索计划，再搜索并合并本地图片和视频结果。适合“相册里最近的图片和视频”“按人物/截图/风景/视频线索归类”“返回最相关 N 个”等复合媒体检索。不要把整句用户命令原样塞进 query；query 只放核心视觉/内容线索，用户只要求最近媒体时可留空。',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '核心视觉或内容线索，不要包含“帮我搜索、相册里、最近、返回几个、归类”等操作词；如果用户只要求最近图片/视频，可留空。' },
                mediaTypes: {
                    type: 'array',
                    items: { type: 'string', enum: ['image', 'video'] },
                    description: '要搜索的媒体类型。用户同时说图片和视频时传 ["image","video"]；只说相册/照片时传 ["image"]；只说视频时传 ["video"]。',
                },
                limit: { type: 'number', description: '合并后的返回数量上限，默认 20，最大 100。' },
                sortBy: { type: 'string', enum: ['relevance', 'recent'], description: '排序方式。用户强调最近时用 recent；强调最相关时用 relevance；两者都有且 query 为空时用 recent。' },
                categories: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '用户希望归类的线索，例如 人物、截图、风景、视频。工具会按结果标签、摘要、文件名和媒体类型给出 category。',
                },
                minAestheticScore: { type: 'number', description: '可选最低美学评分，仅对图片结果有意义。' },
                intent: { type: 'string', enum: ['semantic', 'identity', 'hybrid'], description: 'semantic=视觉/内容语义，identity=文件名/路径线索，hybrid=混合。' },
            },
            required: ['query'],
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('媒体', result),
    },
    {
        name: 'readLocalImage',
        description: '读取一张本地图片的元数据和可展示路径。用于用户从搜索结果中选择某张图片后查看、引用或继续分析。',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: '图片文件 ID 或逻辑路径，通常来自 searchLocalImages 的结果。' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'readLocalFile',
        description: '读取本地非图片文件的紧凑预览、摘要和 contentHandle。适合 txt、md、json、代码、pdf/docx/xlsx 的索引文本；图片请用 readLocalImage。大文档总结不要反复读取全文，应先拿 contentHandle，再用 reduceLocalFileSummaries 或 summarizeLocalFileChunk。',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: '文件 ID 或逻辑路径，通常来自 searchLocalFiles/writeLocalFile/generateWord/generateExcel/generatePpt 结果。' },
            },
            required: ['fileId'],
        },
    },
    {
        name: 'readLocalFileChunk',
        description: '按 contentHandle 读取本地文件的一个文本分块。仅在用户要求查看具体片段、引用原文、定位上下文时使用；总结整篇大文档优先用 summarizeLocalFileChunk/reduceLocalFileSummaries，避免多个原文分块进入主上下文。',
        inputSchema: {
            type: 'object',
            properties: {
                contentHandle: { type: 'string', description: 'readLocalFile 返回的 contentHandle，也可以是文件 ID 或逻辑路径。' },
                chunkIndex: { type: 'number', description: '从 0 开始的分块序号。' },
                chunkSizeChars: { type: 'number', description: '可选分块大小，默认 4000 字符，范围 500-8000。' },
            },
            required: ['contentHandle', 'chunkIndex'],
        },
    },
    {
        name: 'summarizeLocalFileChunk',
        description: '按 contentHandle 对某个文件分块生成紧凑摘要，不返回原文。适合大文档 Map 阶段；拿到 chunkSummaryHandle 后可交给 reduceLocalFileSummaries 合并。',
        inputSchema: {
            type: 'object',
            properties: {
                contentHandle: { type: 'string', description: 'readLocalFile 返回的 contentHandle，也可以是文件 ID 或逻辑路径。' },
                chunkIndex: { type: 'number', description: '从 0 开始的分块序号。' },
                chunkSizeChars: { type: 'number', description: '可选分块大小，默认 4000 字符，范围 500-8000。' },
                targetChars: { type: 'number', description: '目标摘要长度，默认 700 字符，最大 2000。' },
            },
            required: ['contentHandle', 'chunkIndex'],
        },
    },
    {
        name: 'reduceLocalFileSummaries',
        description: '合并一个文件的分块摘要，生成整篇文档的压缩总结。适合用户要求总结一个或多个大文档时使用；可以只传 contentHandle，工具会自动按分块生成局部摘要并合并，避免全文进入主聊天上下文。',
        inputSchema: {
            type: 'object',
            properties: {
                contentHandle: { type: 'string', description: 'readLocalFile 返回的 contentHandle，也可以是文件 ID 或逻辑路径。' },
                chunkIndexes: {
                    type: 'array',
                    items: { type: 'number' },
                    description: '可选，只合并指定分块；不传则合并整篇文档。'
                },
                chunkSummaryHandles: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '可选，由 summarizeLocalFileChunk 返回的 chunkSummaryHandle；不传则按 contentHandle 自动生成。'
                },
                chunkSizeChars: { type: 'number', description: '可选分块大小，默认 4000 字符，范围 500-8000。' },
                targetChars: { type: 'number', description: '最终合并摘要目标长度，默认 1600 字符，最大 2000。' },
            },
            required: ['contentHandle'],
        },
    },
    {
        name: 'deleteLocalFile',
        description: '从当前 NAS 文件系统删除单个文件或文件夹。可传 fileId/targetName 搜索定位；多个候选时暂停确认，确认后用 selectedEntityId 恢复。不要用它处理改名/重命名需求，改名必须使用 renameLocalFile。',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: '要删除的文件 ID 或逻辑路径。' },
                targetName: { type: 'string', description: '要删除的文件名、路径片段或用户描述；没有 fileId 时使用。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体文件 ID 或逻辑路径。' },
                confirmed: { type: 'boolean', description: '确认流恢复时传 true；删除仍会按 selectedEntityId/fileId 定位。' },
            },
        },
        requiresConfirmation: true,
        pauseOnAmbiguousEntity: true,
    },
    {
        name: 'renameLocalFile',
        description: '重命名当前 NAS 文件系统中的单个文件或文件夹。用于用户要求“改名、重命名、更名、rename”时；不要通过删除再创建来模拟改名，避免丢失原文件内容和元数据。',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: '要重命名的文件 ID 或逻辑路径，通常来自 searchLocalFiles/writeLocalFile/generateWord/generateExcel/generatePpt 结果。' },
                targetName: { type: 'string', description: '要重命名的当前文件名、路径片段或用户描述；没有 fileId 时使用。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体文件 ID 或逻辑路径。' },
                newName: { type: 'string', description: '新的文件名或文件夹名。普通文件未写扩展名时会沿用原扩展名，例如 greeting.txt 改成 greeting1。' },
            },
            required: ['newName'],
        },
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true && result?.file?.originalName ? `已重命名文件：${result.file.originalName}` : null,
    },
    {
        name: 'createLocalFolder',
        description: '在当前 NAS 文件系统中新建文件夹/目录。用于用户要求“新建文件夹、创建目录、建个资料夹、mkdir”时；不要用 writeLocalFile 创建假文件夹。',
        inputSchema: {
            type: 'object',
            properties: {
                folderName: { type: 'string', description: '要创建的文件夹名称，只传单级名称，不要包含路径分隔符。' },
                parentId: { type: 'string', description: '可选父目录逻辑路径或目录 ID；未提供时使用当前用户默认文档目录。' },
            },
            required: ['folderName'],
        },
        syntheticFinalText: (_args, result) => result?.success === true && result?.folder?.originalName ? `已创建文件夹：${result.folder.originalName}` : null,
    },
    {
        name: 'deleteLocalFolder',
        description: '删除当前 NAS 文件系统中的单个文件夹/目录。可传 folderId/targetName 搜索定位；多个候选时暂停确认。不要用它删除普通文件，普通文件删除使用 deleteLocalFile。',
        inputSchema: {
            type: 'object',
            properties: {
                folderId: { type: 'string', description: '要删除的文件夹 ID 或逻辑路径。' },
                targetName: { type: 'string', description: '要删除的文件夹名、路径片段或用户描述；没有 folderId 时使用。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体文件夹 ID 或逻辑路径。' },
                confirmed: { type: 'boolean', description: '确认流恢复时传 true；删除仍会按 selectedEntityId/folderId 定位。' },
            },
        },
        requiresConfirmation: true,
        pauseOnAmbiguousEntity: true,
    },
    {
        name: 'renameLocalFolder',
        description: '重命名当前 NAS 文件系统中的单个文件夹/目录。用于用户要求“文件夹改名、目录重命名、更名资料夹”时；不要通过创建新目录再删除旧目录来模拟改名。',
        inputSchema: {
            type: 'object',
            properties: {
                folderId: { type: 'string', description: '要重命名的文件夹 ID 或逻辑路径。' },
                targetName: { type: 'string', description: '要重命名的当前文件夹名、路径片段或用户描述；没有 folderId 时使用。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体文件夹 ID 或逻辑路径。' },
                newName: { type: 'string', description: '新的文件夹名称，只传单级名称，不要包含路径分隔符。' },
            },
            required: ['newName'],
        },
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true && result?.folder?.originalName ? `已重命名文件夹：${result.folder.originalName}` : null,
    },
    {
        name: 'moveLocalFile',
        description: '把当前 NAS 文件系统中的单个文件移动到目标文件夹/目录。用于用户要求“移动文件、挪到文件夹、放进目录、归档到资料夹”时；不要用读写新文件再删除旧文件来模拟移动。',
        inputSchema: {
            type: 'object',
            properties: {
                fileId: { type: 'string', description: '要移动的文件 ID 或逻辑路径，通常来自 searchLocalFiles/readLocalFile/writeLocalFile/generateWord/generateExcel/generatePpt 结果。' },
                targetName: { type: 'string', description: '要移动的当前文件名、路径片段或用户描述；没有 fileId 时使用。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体文件 ID 或逻辑路径。' },
                targetParentId: { type: 'string', description: '目标文件夹/目录逻辑路径或目录 ID。' },
                newName: { type: 'string', description: '可选新文件名；未提供时保留原文件名。普通文件未写扩展名时会沿用原扩展名。' },
            },
            required: ['targetParentId'],
        },
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true && result?.file?.originalName ? `已移动文件：${result.file.originalName}` : null,
    },
    {
        name: 'writeLocalFile',
        description: '在当前 NAS 文件系统中创建或覆盖一个文本文件。默认写入当前用户文档目录，可用 parentId 指定目标逻辑目录。适合保存笔记、总结、Markdown、JSON 或纯文本。',
        inputSchema: {
            type: 'object',
            properties: {
                filename: { type: 'string', description: '文件名，建议包含扩展名，例如 notes.md、summary.txt、data.json。' },
                content: { type: 'string', description: '要写入的完整文本内容。' },
                parentId: { type: 'string', description: '可选目标目录逻辑路径或目录 ID；未提供时写入用户默认文档目录。' },
            },
            required: ['filename', 'content'],
        },
        syntheticFinalText: (_args, result) => result?.success === true && result?.file?.originalName ? `已创建文件：${result.file.originalName}` : null,
    },
    {
        name: 'createDiaryEntry',
        description: '创建新的灵感日记条目。用于记录想法、观察、灵感、复盘或用户明确要写入日记/灵感库的内容。用户要求写入、保存、创建日记时必须实际创建条目；除非用户明确只要草稿，否则不要只返回草稿或建议。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '日记标题；用户未提供时可根据内容概括。' },
                content: { type: 'string', description: '日记正文，保留用户表达和关键信息。' },
                tags: { type: 'array', items: { type: 'string' }, description: '标签列表，用于后续检索和整理。' },
            },
            required: ['content'],
        },
        syntheticFinalText: (_args, result) => result?.success === true && result?.entry?.title ? `已创建日记：${result.entry.title}` : null,
    },
    {
        name: 'searchDiaryEntries',
        description: '按关键词或标签搜索本地灵感日记条目。结果包含 ID、标题、内容和标签；需要完整读取单条时继续调用 readDiaryEntry。',
        inputSchema: {
            type: 'object',
            properties: {
                keyword: { type: 'string', description: '匹配标题、正文或标签的关键词；留空时列出最近日记。' },
                tag: { type: 'string', description: '可选单个标签筛选；当前执行会并入关键词语义搜索。' },
            },
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('日记', result),
    },
    {
        name: 'readDiaryEntry',
        description: '读取单条灵感日记的完整内容。优先使用 entryId；如果只有标题，可用 title 搜索第一条匹配结果。',
        inputSchema: {
            type: 'object',
            properties: {
                entryId: { type: 'string', description: '日记条目的唯一 ID，通常来自 searchDiaryEntries/createDiaryEntry。' },
                title: { type: 'string', description: '日记标题或标题关键词；没有 entryId 时使用。' },
            },
        },
    },
    {
        name: 'updateDiaryEntry',
        description: '更新现有灵感日记条目。通过 targetTitle 搜索；确认流已选中候选时可传 selectedEntityId 直接更新。',
        inputSchema: {
            type: 'object',
            properties: {
                targetTitle: { type: 'string', description: '要更新的日记当前标题或关键词。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体日记 ID。' },
                newTitle: { type: 'string', description: '新标题；未提供则保留原标题。' },
                newContent: { type: 'string', description: '新正文；未提供则保留原正文。' },
                newTags: { type: 'array', items: { type: 'string' }, description: '新标签列表；未提供则保留原标签。' },
                confirmed: { type: 'boolean', description: '确认流恢复时传 true；此工具主要依赖 selectedEntityId 定位。' },
            },
            required: ['targetTitle'],
        },
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true && result?.entry?.title ? `已更新日记：${result.entry.title}` : null,
    },
    {
        name: 'deleteDiaryEntry',
        description: '删除单条灵感日记。通过标题/关键词定位，多个候选时暂停确认；用户要求清空全部日记时必须使用 deleteAllDiaryEntries。',
        inputSchema: {
            type: 'object',
            properties: {
                targetTitle: { type: 'string', description: '要删除的日记标题或关键词。' },
                selectedEntityId: { type: 'string', description: '确认流中用户选择的具体日记 ID。' },
                confirmed: { type: 'boolean', description: '确认流恢复时传 true；用于兼容确认后的继续执行。' },
            },
            required: ['targetTitle'],
        },
        requiresConfirmation: true,
        pauseOnAmbiguousEntity: true,
        syntheticFinalText: (_args, result) => result?.success === true ? '已删除该日记。' : null,
    },
    {
        name: 'deleteAllDiaryEntries',
        description: '删除当前用户的所有灵感日记条目。此操作不可撤销，必须在用户明确要求清空/删除全部日记并确认后执行。',
        inputSchema: {
            type: 'object',
            properties: {
                confirmed: { type: 'boolean', description: '用户确认删除全部日记后传 true；未确认时返回 confirmationPayload。' },
            },
        },
        requiresConfirmation: true,
        syntheticFinalText: (_args, result) => result?.success === true ? `已删除全部 ${result.deletedCount} 篇日记。` : null,
    },
    {
        name: 'generateImage',
        description: '根据详细 prompt 生成图片。当前主链路没有接入本地生图 endpoint，因此执行时会明确返回“本地生图服务未配置”；不要回退 MiniMax/302/Gemini/Doubao 等公网模型。',
        inputSchema: {
            type: 'object',
            properties: {
                prompt: { type: 'string', description: '图片生成提示词；应具体描述主体、场景、构图、风格、光线和比例。' },
            },
            required: ['prompt'],
        },
        syntheticFinalText: () => null,
    },
    {
        name: 'generateWord',
        description: '生成 Word 文档（.docx）。适合报告、方案、总结、文章、会议纪要等文本型内容。可用 content 直接给正文，或用 sections 组织长文档。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '文档总标题，也用于默认文件名。' },
                subtitle: { type: 'string', description: '副标题，可选。' },
                content: {
                    oneOf: [
                        { type: 'string' },
                        { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, level: { type: 'number', description: '层级 0-3。' } } } },
                    ],
                    description: '正文内容；字符串按段落处理，数组可表达层级结构。',
                },
                sections: {
                    type: 'array',
                    description: '章节列表；每项包含 heading 和 content，适合长报告。',
                    items: {
                        type: 'object',
                        properties: {
                            heading: { type: 'string', description: '章节标题。' },
                            content: { oneOf: [{ type: 'string' }, { type: 'array' }], description: '章节正文。' },
                        },
                    },
                },
                theme: {
                    type: 'object',
                    description: '可选主题配置。',
                    properties: {
                        primaryColor: { type: 'string', description: '主题色十六进制值，如 0088CC。' },
                        fontFace: { type: 'string', description: '字体名称。' },
                    },
                },
            },
            required: ['title'],
        },
        syntheticFinalText: (args, result) => buildGeneratedFileFinalText('Word 文档', args, result),
    },
    {
        name: 'generateExcel',
        description: '生成 Excel 表格（.xlsx）。适合清单、预算、统计表、数据表和多工作表结构化内容。sheets 必须是数组，每个工作表提供二维 data。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '表格标题，也用于默认文件名。' },
                sheets: {
                    type: 'array',
                    description: '工作表数组；data[0] 通常作为表头。',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: '工作表名称。' },
                            data: { type: 'array', items: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } }, description: '二维表格数据。' },
                        },
                        required: ['name', 'data'],
                    },
                },
                theme: {
                    type: 'object',
                    properties: {
                        primaryColor: { type: 'string', description: '主题色十六进制值。' },
                        fontFace: { type: 'string', description: '字体名称。' },
                    },
                },
            },
            required: ['title', 'sheets'],
        },
        syntheticFinalText: (args, result) => buildGeneratedFileFinalText('Excel 表格', args, result),
    },
    {
        name: 'generatePpt',
        description: '生成 PowerPoint 演示文稿（.pptx）。适合汇报、方案、演示、培训材料。要求内容具体、结构完整；slides 至少提供 5 张内容页，标题应是结论句，正文要点要有信息量。如需要配图但本地生图不可用，应先说明限制或使用已有图片 URL。',
        inputSchema: {
            type: 'object',
            properties: {
                title: { type: 'string', description: '演示文稿总标题。' },
                subtitle: { type: 'string', description: '副标题，可选。' },
                slides: {
                    type: 'array',
                    minItems: 5,
                    description: '内容幻灯片列表，不含封面。每页应有 title 和具体 content；生成正式 PPT 时至少 5 张。',
                    items: {
                        type: 'object',
                        properties: {
                            title: { type: 'string', description: '幻灯片标题，优先写成结论句。' },
                            content: {
                                oneOf: [
                                    { type: 'string' },
                                    { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, level: { type: 'number', description: '缩进级别 0-3。' } } } },
                                ],
                                description: '幻灯片正文；建议 3-6 条，每条具体可落地。',
                            },
                            layout: { type: 'string', enum: ['content', 'title', 'image-left', 'image-right', 'blank', 'quote', 'two-column', 'stat', 'two-images'], description: '页面布局类型。' },
                            image: {
                                type: 'object',
                                description: '单图配置；使用已有 URL 或本地可访问图片 URL。',
                                properties: {
                                    url: { type: 'string', description: '图片 URL。' },
                                    fit: { type: 'string', enum: ['contain', 'cover'], description: '图片适配方式。' },
                                    position: { type: 'string', enum: ['left', 'right', 'background'], description: '图片位置。' },
                                },
                            },
                            images: {
                                type: 'array',
                                maxItems: 2,
                                description: '双图页配置，通常配合 layout=two-images。',
                                items: { type: 'object', properties: { url: { type: 'string', description: '图片 URL。' }, fit: { type: 'string', enum: ['contain', 'cover'] } } },
                            },
                            background: {
                                type: 'object',
                                properties: {
                                    type: { type: 'string', enum: ['solid', 'image'], description: '背景类型。' },
                                    color: { type: 'string', description: '纯色背景十六进制颜色。' },
                                    imageUrl: { type: 'string', description: '背景图片 URL。' },
                                },
                            },
                            chart: {
                                type: 'object',
                                description: '数据图表配置；只有用户提供真实数据或明确允许占位时使用。',
                                properties: {
                                    type: { type: 'string', enum: ['bar', 'line', 'pie'], description: '图表类型。' },
                                    data: { type: 'array', items: { type: 'object' }, description: '图表数据系列。' },
                                },
                            },
                            notes: { type: 'string', description: '演讲者备注，可选。' },
                        },
                    },
                },
                theme: {
                    type: 'object',
                    description: '视觉主题配置。',
                    properties: {
                        preset: { type: 'string', enum: ['business', 'tech', 'warm', 'minimal', 'bold'], description: '主题预设。' },
                        primaryColor: { type: 'string', description: '主题色十六进制值。' },
                        secondaryColor: { type: 'string', description: '辅助色十六进制值。' },
                        accentColor: { type: 'string', description: '强调色十六进制值。' },
                        backgroundColor: { type: 'string', description: '背景色十六进制值。' },
                        fontFace: { type: 'string', description: '字体名称。' },
                    },
                },
                layout: { type: 'string', enum: ['LAYOUT_16x9', 'LAYOUT_WIDE', 'LAYOUT_4x3'], description: '页面比例，默认 16:9。' },
            },
            required: ['title', 'slides'],
        },
        timeoutMs: 120000,
        syntheticFinalText: (args, result) => buildGeneratedFileFinalText('PPT', args, result),
    },
    {
        name: 'searchMemos',
        description: '搜索已安装 Memos 中的备忘录。用于查找用户在 Memos 里保存的想法、链接、笔记或标签内容。',
        inputSchema: {
            type: 'object',
            properties: {
                keyword: { type: 'string', description: '搜索关键词；留空时列出最近备忘录。' },
                pageSize: { type: 'number', description: '返回数量上限，默认 20。' },
                limit: { type: 'number', description: 'pageSize 的别名，兼容旧调用。' },
            },
        },
        syntheticFinalText: (_args, result) => buildSearchFinalText('备忘录', result),
    },
    {
        name: 'createMemo',
        description: '在已安装 Memos 中创建新备忘录。适合快速记录短想法、链接、待整理信息；可传 tags 自动写入话题标签。',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', description: '备忘录正文。' },
                tags: { type: 'array', items: { type: 'string' }, description: '可选标签列表，会以 #tag 形式前置到内容中。' },
            },
            required: ['content'],
        },
        syntheticFinalText: (_args, result) => result?.success === true && result?.memo?.content ? `已创建备忘录：${String(result.memo.content).slice(0, 80)}` : null,
    },
    {
        name: 'readMemo',
        description: '读取 Memos 中的单条备忘录详情。memoId 通常形如 memos/123，来自 searchMemos/createMemo 结果。',
        inputSchema: {
            type: 'object',
            properties: {
                memoId: { type: 'string', description: '备忘录 ID，格式通常为 memos/{id}。' },
            },
            required: ['memoId'],
        },
    },
    {
        name: 'updateMemo',
        description: '更新 Memos 中单条备忘录的正文内容。需要 memoId 和新的完整内容；不要只传差异片段。',
        inputSchema: {
            type: 'object',
            properties: {
                memoId: { type: 'string', description: '备忘录 ID，格式通常为 memos/{id}。' },
                newContent: { type: 'string', description: '新的完整备忘录正文。' },
            },
            required: ['memoId', 'newContent'],
        },
        syntheticFinalText: (_args, result) => result?.success === true ? '备忘录已更新。' : null,
    },
    {
        name: 'deleteMemo',
        description: '删除 Memos 中的单条备忘录。此操作不可撤销，必须在用户明确确认后执行。',
        inputSchema: {
            type: 'object',
            properties: {
                memoId: { type: 'string', description: '备忘录 ID，格式通常为 memos/{id}。' },
                confirmed: { type: 'boolean', description: '用户确认删除后传 true；未确认时返回 confirmationPayload。' },
            },
            required: ['memoId'],
        },
        requiresConfirmation: true,
        syntheticFinalText: (_args, result) => result?.success === true ? '备忘录已删除。' : null,
    },
    {
        name: 'listMemoTags',
        description: '列出已安装 Memos 中出现过的所有标签，用于帮助用户了解可用标签或后续按标签搜索。',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
];
const IMAGE_EXTENSIONS = new Set([
    'jpg',
    'jpeg',
    'png',
    'gif',
    'webp',
    'bmp',
    'tiff',
    'tif',
    'heic',
    'heif',
    'svg',
    'ico',
    'raw',
    'avif',
    'dng',
    'cr2',
    'cr3',
    'nef',
    'arw',
    'orf',
    'rw2',
]);
const VIDEO_EXTENSIONS = new Set([
    'mp4',
    'm4v',
    'mov',
    'webm',
    'mkv',
    'avi',
]);
function toModelToolDefinition(tool) {
    return {
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
    };
}
function normalizeSearchIntent(raw) {
    const v = String(raw || '').trim().toLowerCase();
    if (v === 'semantic' || v === 'identity' || v === 'hybrid')
        return v;
    return undefined;
}
function normalizeLimit(raw, fallback = 20) {
    const n = Number(raw);
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(1, Math.min(100, Math.floor(n)));
}
function normalizeFileType(raw, query = '') {
    const direct = String(raw || '').trim().toLowerCase().replace(/^\./, '');
    const fromArg = direct === 'markdown'
        ? 'md'
        : (direct === 'movie' || direct === 'video' || direct === 'videos')
            ? 'video'
            : direct;
    if (fromArg)
        return fromArg;
    const q = query.trim().toLowerCase();
    const match = q.match(/(?:^|\s)(txt|pdf|docx?|md|markdown|mp4|mov|avi|mkv|video|movie)(?:\s|文件|文档|视频|影片|录像|$)/i);
    if (!match)
        return undefined;
    if (match[1] === 'markdown')
        return 'md';
    if (match[1] === 'movie')
        return 'video';
    return match[1].toLowerCase();
}
function inferExtension(file) {
    const direct = String(file.extension || '').trim().toLowerCase().replace(/^\./, '');
    if (direct)
        return direct;
    const name = String(file.original_name ?? file.originalName ?? file.name ?? file.filename ?? file.path ?? '');
    return path_2.default.extname(name).toLowerCase().replace(/^\./, '');
}
function normalizeMimeTypeForTool(file) {
    if (file.isDirectory || file.is_directory)
        return 'inode/directory';
    const raw = String(file.mime_type ?? file.mimeType ?? '').trim();
    const ext = inferExtension(file);
    if (IMAGE_EXTENSIONS.has(ext) &&
        (!raw || raw.toLowerCase() === 'application/octet-stream')) {
        return (mime_types_2.default.lookup(ext) || raw || 'image/jpeg');
    }
    return raw || undefined;
}
function mapFileRowForTool(file) {
    const pathValue = file.path ?? file.id ?? '';
    const originalName = file.original_name ?? file.originalName ?? file.name ?? file.filename ?? path_2.default.basename(String(pathValue));
    const inferredExtension = inferExtension({ ...file, originalName });
    const extension = file.extension ?? (file.isDirectory ? '' : inferredExtension ? `.${inferredExtension}` : path_2.default.extname(String(originalName || '')));
    const mimeType = normalizeMimeTypeForTool({ ...file, originalName });
    return {
        id: file.id ?? pathValue,
        filename: file.filename ?? file.name ?? originalName,
        originalName,
        name: originalName,
        path: pathValue,
        size: file.size ?? 0,
        mimeType,
        extension,
        createdAt: file.created_at ?? file.createdAt ?? file.date ?? null,
        updatedAt: file.updated_at ?? file.updatedAt ?? file.date ?? null,
        parentId: file.parent_id ?? file.parentId,
        isDirectory: Boolean(file.is_directory ?? file.isDirectory),
        thumbnailPath: file.thumbnail_path ?? file.thumbnailPath,
        previewPath: file.preview_path ?? file.previewPath,
        downloadPath: file.download_path ?? file.downloadPath,
        aiSummary: file.ai_summary ?? file.aiSummary,
        extractedText: file.extracted_text ?? file.extractedText,
        tags: typeof file.tags === 'string'
            ? (() => {
                try {
                    return JSON.parse(file.tags);
                }
                catch {
                    return [];
                }
            })()
            : Array.isArray(file.tags)
                ? file.tags
                : [],
        aestheticScore: file.aesthetic_score ?? file.aestheticScore,
        similarity: file.similarity,
        matchedQuery: file.matchedQuery,
        sourceQuery: file.sourceQuery,
    };
}
function isImageRow(file) {
    return String(file.mime_type ?? file.mimeType ?? '').startsWith('image/')
        || IMAGE_EXTENSIONS.has(inferExtension(file));
}
function isVideoRow(file) {
    const mimeType = String(file.mime_type ?? file.mimeType ?? '').toLowerCase();
    const extension = inferExtension(file);
    return mimeType.startsWith('video/') || VIDEO_EXTENSIONS.has(extension);
}
function isVideoSearchIntent(query, fileType) {
    return /视频|影片|录像|mp4|mov|avi|mkv|video|movie/i.test(`${query} ${fileType || ''}`);
}
function normalizeMediaTypes(raw, query = '') {
    const explicit = Array.isArray(raw)
        ? raw
            .map((item) => String(item || '').trim().toLowerCase())
            .filter((item) => item === 'image' || item === 'video')
        : [];
    if (explicit.length > 0)
        return [...new Set(explicit)];
    const text = String(query || '');
    const wantsImage = /图片|照片|图像|相册|截图|image|photo/i.test(text);
    const wantsVideo = isVideoSearchIntent(text);
    if (wantsImage && wantsVideo)
        return ['image', 'video'];
    if (wantsVideo)
        return ['video'];
    if (wantsImage)
        return ['image'];
    return ['image', 'video'];
}
function normalizeSortBy(raw, query = '') {
    const value = String(raw || '').trim().toLowerCase();
    if (value === 'recent')
        return 'recent';
    if (value === 'relevance')
        return 'relevance';
    return /最近|最新|recent/i.test(String(query || '')) ? 'recent' : 'relevance';
}
function normalizeCategories(raw) {
    if (!Array.isArray(raw))
        return [];
    return [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))].slice(0, 12);
}
function isGenericMediaGroupingQuery(query, categories) {
    const tokens = String(query || '')
        .replace(/[，,、/|]+/g, ' ')
        .split(/\s+/)
        .map((token) => token.trim())
        .filter(Boolean);
    if (tokens.length === 0)
        return true;
    const genericTerms = new Set([
        '人',
        '人物',
        '人像',
        '人脸',
        '截图',
        '截屏',
        '屏幕',
        '风景',
        '景色',
        '视频',
        '图片',
        '照片',
        '媒体',
        '相册',
        '分类',
        '归类',
        '线索',
    ]);
    for (const category of categories) {
        genericTerms.add(category);
    }
    return tokens.every((token) => genericTerms.has(token));
}
function shouldFallbackToRecentMedia(params) {
    if (params.rows.length > 0)
        return false;
    if (params.sortBy === 'recent')
        return true;
    const queryText = `${params.rawQuery} ${params.normalizedQuery}`;
    const asksRecentMedia = /最近|最新|recent/i.test(queryText)
        && /相册|图片|照片|图像|视频|媒体|image|photo|video/i.test(queryText);
    if (params.categories.length > 0 && asksRecentMedia)
        return true;
    return params.categories.length > 0
        && isGenericMediaGroupingQuery(params.normalizedQuery, params.categories);
}
function extensionValues(exts) {
    const values = [];
    for (const ext of exts) {
        const clean = String(ext || '').trim().toLowerCase().replace(/^\./, '');
        if (!clean)
            continue;
        values.push(clean, `.${clean}`);
    }
    return [...new Set(values)];
}
function mediaRowTimeValue(file) {
    const raw = file.updated_at ?? file.updatedAt ?? file.created_at ?? file.createdAt ?? file.date;
    const ms = raw ? Date.parse(String(raw)) : 0;
    return Number.isFinite(ms) ? ms : 0;
}
function mediaRelevanceValue(file) {
    const similarity = Number(file.similarity);
    if (Number.isFinite(similarity))
        return similarity;
    const aesthetic = Number(file.aesthetic_score ?? file.aestheticScore);
    if (Number.isFinite(aesthetic))
        return aesthetic;
    return 0;
}
function classifyMediaRow(file, mediaType, categories) {
    if (mediaType === 'video')
        return categories.includes('视频') ? '视频' : '视频';
    const tags = Array.isArray(file.tags)
        ? file.tags.join(' ')
        : typeof file.tags === 'string'
            ? file.tags
            : '';
    const haystack = [
        file.original_name,
        file.originalName,
        file.filename,
        file.name,
        file.path,
        file.ai_summary,
        file.aiSummary,
        file.extracted_text,
        file.extractedText,
        tags,
    ].map((item) => String(item || '')).join(' ');
    const categoryPatterns = [
        {
            canonical: '人物',
            aliases: ['人', '人物', '人像', '人脸'],
            pattern: /人物|人像|人脸|自拍|合照|person|people|portrait/i,
        },
        {
            canonical: '截图',
            aliases: ['截图', '截屏', '屏幕'],
            pattern: /截图|截屏|屏幕|screenshot|screen shot/i,
        },
        {
            canonical: '风景',
            aliases: ['风景', '景色', '山水', '风光'],
            pattern: /风景|景色|山水|风光|日出|日落|landscape|scenery/i,
        },
    ];
    for (const category of categories) {
        const match = categoryPatterns.find((item) => item.aliases.includes(category));
        if (match && match.pattern.test(haystack))
            return category;
    }
    for (const item of categoryPatterns) {
        if (item.pattern.test(haystack)) {
            return categories.find((category) => item.aliases.includes(category)) || item.canonical;
        }
    }
    return categories.find((category) => category !== '视频') || '图片';
}
function mapMediaRowForTool(file, mediaType, categories) {
    return {
        ...mapFileRowForTool(file),
        mediaType,
        category: classifyMediaRow(file, mediaType, categories),
    };
}
async function findRecentMediaRows(args) {
    const { fileQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
    const rows = [];
    for (const mediaType of args.mediaTypes) {
        const exts = mediaType === 'image' ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS;
        const mediaRows = await fileQueries.findByExtensions(extensionValues(exts), args.limit, 0, mediaType === 'image' ? args.minAestheticScore : undefined, args.userId);
        rows.push(...mediaRows.filter((row) => mediaType === 'image' ? isImageRow(row) : isVideoRow(row)));
    }
    return mergeSearchRows([], rows, '', '')
        .sort((a, b) => mediaRowTimeValue(b) - mediaRowTimeValue(a))
        .slice(0, args.limit);
}
function mediaCategoryIndexQueries(categories, mediaTypes) {
    const imageAliases = new Map([
        ['人', '人'],
        ['人物', '人'],
        ['人像', '人'],
        ['人脸', '人'],
        ['截图', '截图'],
        ['截屏', '截图'],
        ['屏幕', '截图'],
        ['风景', '风景'],
        ['景色', '风景'],
        ['山水', '风景'],
        ['风光', '风景'],
    ]);
    const queries = [];
    const seen = new Set();
    for (const category of categories) {
        const normalized = String(category || '').trim();
        if (!normalized)
            continue;
        const imageQuery = imageAliases.get(normalized) || normalized;
        if (mediaTypes.includes('image') && normalized !== '视频') {
            const key = `image:${imageQuery}`;
            if (!seen.has(key)) {
                seen.add(key);
                queries.push({ mediaType: 'image', query: imageQuery });
            }
        }
        if (mediaTypes.includes('video')) {
            const videoQuery = normalized === '视频' ? '视频' : imageQuery;
            const key = `video:${videoQuery}`;
            if (!seen.has(key)) {
                seen.add(key);
                queries.push({ mediaType: 'video', query: videoQuery });
            }
        }
    }
    return queries.slice(0, 8);
}
async function findMediaRowsViaCategoryIndex(args) {
    const categoryQueries = mediaCategoryIndexQueries(args.categories, args.mediaTypes);
    let rows = [];
    let indexMode;
    let expandedQueries = [];
    let attemptedQueries = [];
    for (const categoryQuery of categoryQueries) {
        const expandedSearch = await runExpandedIndexSearch({
            query: categoryQuery.query,
            scope: categoryQuery.mediaType,
            limit: args.limit,
            fileType: categoryQuery.mediaType === 'image' ? 'image' : 'video',
            minAestheticScore: categoryQuery.mediaType === 'image' ? args.minAestheticScore : undefined,
            userId: args.userId,
            intent: args.intent || 'semantic',
        });
        rows = mergeSearchRows(rows, expandedSearch.rows, categoryQuery.query, categoryQuery.query);
        indexMode = indexMode || expandedSearch.indexMode;
        expandedQueries = [...new Set([...expandedQueries, ...expandedSearch.expandedQueries])];
        attemptedQueries = [...new Set([...attemptedQueries, ...expandedSearch.attemptedQueries])];
        if (rows.length >= args.limit)
            break;
    }
    return {
        rows: rows.slice(0, args.limit),
        expandedQueries,
        attemptedQueries,
        indexMode,
    };
}
function uniqueSearchQueries(query, scope) {
    const expanded = (0, searchQueryExpansionService_1.expandSearchQueries)(query, { scope, limit: 8 });
    const normalized = (0, searchQueryExpansionService_1.normalizeSearchQuery)(query, { scope });
    const fallback = String(query || '').trim();
    const candidates = expanded.length > 0 ? expanded : (normalized ? [normalized] : fallback ? [fallback] : []);
    return candidates;
}
function mergeSearchRows(existing, incoming, matchedQuery, sourceQuery) {
    const seen = new Set(existing.map((file) => String(file.id ?? file.path ?? file.original_name ?? file.originalName ?? '').trim()).filter(Boolean));
    const merged = [...existing];
    for (const row of incoming) {
        const key = String(row.id ?? row.path ?? row.original_name ?? row.originalName ?? '').trim();
        if (key && seen.has(key))
            continue;
        if (key)
            seen.add(key);
        merged.push({
            ...row,
            matchedQuery,
            sourceQuery,
        });
    }
    return merged;
}
async function runExpandedIndexSearch(args) {
    const expandedQueries = uniqueSearchQueries(args.query, args.scope);
    const attemptedQueries = [];
    let rows = [];
    let indexMode;
    let hadSearchFailure = false;
    for (const search of expandedQueries) {
        attemptedQueries.push(search);
        const fromIndex = await (0, nasIndexSearchClient_1.searchFilesViaNasIndex)({
            search,
            limit: args.limit,
            page: 1,
            fileType: args.fileType,
            minAestheticScore: args.minAestheticScore,
            userId: args.userId,
            indexSearchIntent: args.intent,
            includeExplanation: true,
        });
        if (!fromIndex) {
            hadSearchFailure = true;
            continue;
        }
        indexMode = indexMode || fromIndex.indexMode;
        rows = mergeSearchRows(rows, fromIndex.files, search, args.query);
        if (rows.length >= args.limit)
            break;
    }
    return {
        rows: rows.slice(0, args.limit),
        expandedQueries,
        attemptedQueries,
        indexMode,
        hadSearchFailure,
    };
}
function safeToolFilename(name) {
    let base = path_2.default.basename(String(name || '').trim() || 'untitled.txt').normalize('NFC');
    base = base.replace(/[/\\\u0000-\u001f]/g, '_');
    base = base.replace(/[:*?"<>|]/g, '_');
    base = base.replace(/[^\p{L}\p{N}.\-_+()\s]/gu, '_');
    base = base.replace(/\s+/g, ' ').trim();
    if (!base || base === '.' || base === '..')
        return 'untitled.txt';
    return base;
}
function estimateTokensFromChars(chars) {
    return Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
}
function clampInteger(value, fallback, min, max) {
    const numeric = Math.floor(Number(value));
    if (!Number.isFinite(numeric))
        return fallback;
    return Math.min(max, Math.max(min, numeric));
}
function normalizeChunkSize(value) {
    return clampInteger(value, DEFAULT_DOCUMENT_CHUNK_CHARS, MIN_DOCUMENT_CHUNK_CHARS, MAX_DOCUMENT_CHUNK_CHARS);
}
function normalizeSummaryTarget(value, fallback) {
    return clampInteger(value, fallback, 120, MAX_SUMMARY_TARGET_CHARS);
}
function getChunkCount(chars, chunkSizeChars) {
    if (chars <= 0)
        return 0;
    return Math.ceil(chars / chunkSizeChars);
}
function buildChunkSummaryHandle(params) {
    const encoded = Buffer.from(params.contentHandle, 'utf8').toString('base64url');
    return `chunk-summary|${encoded}|${params.chunkIndex}|${params.chunkSizeChars}|${params.targetChars}`;
}
function parseChunkSummaryHandle(handle) {
    const parts = String(handle || '').split('|');
    if (parts.length !== 5 || parts[0] !== 'chunk-summary')
        return null;
    const chunkIndex = Number(parts[2]);
    const chunkSizeChars = Number(parts[3]);
    const targetChars = Number(parts[4]);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0)
        return null;
    if (!Number.isInteger(chunkSizeChars) || chunkSizeChars <= 0)
        return null;
    if (!Number.isInteger(targetChars) || targetChars <= 0)
        return null;
    try {
        return {
            contentHandle: Buffer.from(parts[1], 'base64url').toString('utf8'),
            chunkIndex,
            chunkSizeChars,
            targetChars,
        };
    }
    catch {
        return null;
    }
}
function splitTextIntoSentences(text) {
    return String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .split(/(?<=[。！？.!?；;])\s+/u)
        .map((part) => part.trim())
        .filter(Boolean);
}
function compactTextToTarget(text, targetChars) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= targetChars)
        return clean;
    if (targetChars <= 160)
        return `${clean.slice(0, Math.max(0, targetChars - 1))}…`;
    const headChars = Math.max(80, Math.floor(targetChars * 0.68));
    const tailChars = Math.max(40, targetChars - headChars - 3);
    return `${clean.slice(0, headChars).trim()}…${clean.slice(-tailChars).trim()}`;
}
function summarizeTextExtractively(text, targetChars) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean)
        return '（无可摘要文本）';
    if (clean.length <= targetChars)
        return clean;
    const sentences = splitTextIntoSentences(clean);
    if (sentences.length === 0)
        return compactTextToTarget(clean, targetChars);
    const selected = [];
    let used = 0;
    for (const sentence of sentences) {
        if (selected.length > 0 && used + sentence.length > Math.floor(targetChars * 0.7))
            break;
        selected.push(sentence);
        used += sentence.length;
    }
    const tail = sentences[sentences.length - 1];
    if (tail && !selected.includes(tail)) {
        selected.push(tail);
    }
    return compactTextToTarget(selected.join(' '), targetChars);
}
function extractKeyPointsFromText(text, limit = 3) {
    return splitTextIntoSentences(text)
        .slice(0, limit)
        .map((sentence) => compactTextToTarget(sentence, 160));
}
function buildChunkFromContent(rawContent, chunkIndex, chunkSizeChars) {
    const count = getChunkCount(rawContent.length, chunkSizeChars);
    if (count === 0 || chunkIndex < 0 || chunkIndex >= count)
        return null;
    const startChar = chunkIndex * chunkSizeChars;
    const endChar = Math.min(rawContent.length, startChar + chunkSizeChars);
    const text = rawContent.slice(startChar, endChar);
    return {
        index: chunkIndex,
        count,
        startChar,
        endChar,
        text,
        chars: text.length,
        estimatedTokens: estimateTokensFromChars(text.length),
        nextChunkIndex: chunkIndex + 1 < count ? chunkIndex + 1 : null,
        previousChunkIndex: chunkIndex > 0 ? chunkIndex - 1 : null,
    };
}
function fileMetaForCompactTool(file) {
    const fileName = file.originalName || file.name || file.filename || '';
    const fileType = (file.extension || path_2.default.extname(fileName || '')).replace(/^\./, '');
    return {
        id: file.id,
        path: file.path,
        name: fileName,
        mimeType: file.mimeType,
        type: fileType || undefined,
        size: file.size,
    };
}
async function resolveReadableFileContent(contentHandle, userId) {
    const file = await resolveToolFileByIdOrPath(contentHandle, userId);
    if (!file) {
        const err = new Error(`未找到文件: ${contentHandle}`);
        err.statusCode = 404;
        throw err;
    }
    if (String(file.mimeType || '').startsWith('image/')) {
        const err = new Error('这是图片文件，请使用 readLocalImage 工具读取图片元数据。');
        err.statusCode = 400;
        throw err;
    }
    if (file.isDirectory) {
        const err = new Error('这是目录，不能作为文件读取。');
        err.statusCode = 400;
        throw err;
    }
    let rawContent = file.extractedText || '';
    const summaryText = file.aiSummary || '';
    if (!rawContent && String(file.path || '').trim()) {
        rawContent = await readTextContentFromCurrentFs(String(file.path), userId).catch(() => '');
    }
    return {
        file,
        rawContent,
        summaryText,
        contentHandle: file.id || file.path || contentHandle,
    };
}
function buildChunkSummary(params) {
    const chunk = buildChunkFromContent(params.rawContent, params.chunkIndex, params.chunkSizeChars);
    if (!chunk) {
        return {
            success: false,
            message: `分块 ${params.chunkIndex} 不存在`,
            file: fileMetaForCompactTool(params.file),
            contentHandle: params.contentHandle,
            chunk: {
                index: params.chunkIndex,
                count: getChunkCount(params.rawContent.length, params.chunkSizeChars),
            },
        };
    }
    const summary = summarizeTextExtractively(chunk.text, params.targetChars);
    return {
        success: true,
        file: fileMetaForCompactTool(params.file),
        contentHandle: params.contentHandle,
        chunk: {
            index: chunk.index,
            count: chunk.count,
            startChar: chunk.startChar,
            endChar: chunk.endChar,
            chars: chunk.chars,
            estimatedTokens: chunk.estimatedTokens,
            nextChunkIndex: chunk.nextChunkIndex,
            previousChunkIndex: chunk.previousChunkIndex,
        },
        summary,
        keyPoints: extractKeyPointsFromText(chunk.text),
        chunkSummaryHandle: buildChunkSummaryHandle({
            contentHandle: params.contentHandle,
            chunkIndex: params.chunkIndex,
            chunkSizeChars: params.chunkSizeChars,
            targetChars: params.targetChars,
        }),
        message: `已生成第 ${chunk.index + 1}/${chunk.count} 块摘要`,
    };
}
function reduceChunkSummariesToTarget(summaries, targetChars) {
    const cleanSummaries = summaries.map((summary) => String(summary || '').trim()).filter(Boolean);
    if (cleanSummaries.length === 0)
        return '（无可合并摘要）';
    if (cleanSummaries.length === 1)
        return compactTextToTarget(cleanSummaries[0], targetChars);
    const orderedIndexes = new Set();
    orderedIndexes.add(0);
    orderedIndexes.add(cleanSummaries.length - 1);
    orderedIndexes.add(Math.floor(cleanSummaries.length / 2));
    for (let i = 1; i < cleanSummaries.length; i += 1) {
        orderedIndexes.add(i);
    }
    const selected = [];
    for (const index of orderedIndexes) {
        const line = `第 ${index + 1} 块：${cleanSummaries[index]}`;
        selected.push(line);
        if (selected.join('\n').length >= targetChars * 1.4)
            break;
    }
    return compactTextToTarget(selected.join('\n'), targetChars);
}
function buildCompactFileReadResult(params) {
    const { file, rawContent, summaryText, isDedupe } = params;
    const preview = rawContent.slice(0, MAX_READ_FILE_PREVIEW_CHARS);
    const truncated = rawContent.length > MAX_READ_FILE_PREVIEW_CHARS;
    const fileName = file.originalName || file.name || file.filename || '';
    const chunkCount = getChunkCount(rawContent.length, DEFAULT_DOCUMENT_CHUNK_CHARS);
    const contentStats = {
        chars: rawContent.length,
        estimatedTokens: estimateTokensFromChars(rawContent.length),
        previewChars: preview.length,
        chunkSizeChars: DEFAULT_DOCUMENT_CHUNK_CHARS,
        chunkCount,
        chunks: chunkCount,
    };
    const result = {
        file: fileMetaForCompactTool(file),
        preview,
        summary: summaryText || (rawContent ? '' : '（无可读取的文本内容）'),
        contentHandle: file.id || file.path || '',
        truncated,
        contentStats,
        content: preview || undefined,
    };
    if (isDedupe) {
        result._readDeduped = true;
        result.message = `文件 ${fileName} 本轮已读取过，复用前一次摘要和 handle。`;
    }
    return result;
}
function buildCompactImageReadResult(params) {
    const { file } = params;
    const fileName = file.originalName || file.name || file.filename || '';
    return {
        success: true,
        image: {
            id: file.id,
            path: file.path,
            name: fileName,
            mimeType: file.mimeType,
            size: file.size,
        },
        thumbnailUrl: file.thumbnailPath || undefined,
        previewUrl: file.previewPath || undefined,
        caption: file.aiSummary || undefined,
        ocrText: file.ocrText || file.extractedText || undefined,
        labels: Array.isArray(file.tags) ? file.tags : [],
        takenAt: file.createdAt || undefined,
        contentStats: { estimatedTokens: 0 },
        message: `已读取图片元数据: ${fileName}`,
    };
}
function normalizeLogicalDir(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}
function toLogicalParent(logicalPath) {
    const norm = normalizeLogicalDir(logicalPath);
    if (!norm)
        return null;
    const parts = norm.split('/').filter(Boolean);
    if (parts.length <= 1)
        return null;
    return parts.slice(0, -1).join('/');
}
function fsFileJson(params) {
    const ext = path_2.default.extname(params.name || '');
    const encodedLogicalPath = encodeURIComponent(params.logicalPath);
    const fsDownloadPath = `/api/fs/download?path=${encodedLogicalPath}`;
    const updated = params.updatedAt.toISOString();
    return {
        id: params.logicalPath,
        filename: params.name,
        name: params.name,
        originalName: params.name,
        path: params.logicalPath,
        size: params.size,
        mimeType: params.mimeType,
        extension: ext,
        createdAt: updated,
        updatedAt: updated,
        isDirectory: false,
        parentId: toLogicalParent(params.logicalPath),
        thumbnailPath: null,
        previewPath: fsDownloadPath,
        downloadPath: fsDownloadPath,
        tags: [],
    };
}
function fsDirectoryJson(params) {
    const updated = params.updatedAt.toISOString();
    const created = (params.createdAt || params.updatedAt).toISOString();
    return {
        id: params.logicalPath,
        filename: params.name,
        name: params.name,
        originalName: params.name,
        path: params.logicalPath,
        size: 0,
        mimeType: 'inode/directory',
        extension: '',
        createdAt: created,
        updatedAt: updated,
        isDirectory: true,
        parentId: toLogicalParent(params.logicalPath),
        thumbnailPath: null,
        previewPath: null,
        downloadPath: null,
        tags: [],
    };
}
async function resolveToolFileByIdOrPath(fileId, userId) {
    const raw = String(fileId || '').trim();
    if (!raw)
        return null;
    const { fileQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
    const dbRow = await fileQueries.findById(raw);
    if (dbRow && (!dbRow.user_id || dbRow.user_id === userId)) {
        return mapFileRowForTool(dbRow);
    }
    const logicalPath = normalizeLogicalDir(raw);
    if (!logicalPath)
        return null;
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId, role: 'user' }, logicalPath, permissionsService_1.Perm.Read);
    const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    const st = await promises_1.default.stat(absPath);
    const name = path_2.default.basename(absPath);
    if (st.isDirectory()) {
        return fsDirectoryJson({
            logicalPath,
            name,
            createdAt: st.birthtime || st.ctime || new Date(),
            updatedAt: st.mtime || new Date(),
        });
    }
    return fsFileJson({
        logicalPath,
        name,
        size: st.size,
        mimeType: String(mime_types_2.default.lookup(name) || 'application/octet-stream'),
        updatedAt: st.mtime || new Date(),
    });
}
async function readTextContentFromCurrentFs(logicalPath, userId) {
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId, role: 'user' }, logicalPath, permissionsService_1.Perm.Read);
    const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    const st = await promises_1.default.stat(absPath);
    if (st.isDirectory()) {
        const err = new Error('不能读取目录内容');
        err.statusCode = 400;
        throw err;
    }
    const isOfficeDocument = (0, officeTextExtractor_1.isOfficeDocumentFileName)(absPath);
    const maxBytes = isOfficeDocument ? 50 * 1024 * 1024 : 2 * 1024 * 1024;
    if (st.size > maxBytes) {
        const err = new Error(`文件过大，超过 ${Math.round(maxBytes / 1024 / 1024)}MB，暂不直接读取`);
        err.statusCode = 413;
        throw err;
    }
    if (isOfficeDocument) {
        const extracted = await (0, officeTextExtractor_1.extractOfficeTextFromFile)(absPath);
        return extracted.text;
    }
    return await promises_1.default.readFile(absPath, 'utf8');
}
async function deleteFileViaCurrentFs(logicalPath, userId) {
    const normalized = normalizeLogicalDir(logicalPath);
    if (!normalized) {
        const err = new Error('文件路径不能为空');
        err.statusCode = 400;
        throw err;
    }
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId, role: 'user' }, normalized, permissionsService_1.Perm.Delete);
    const { pool, absPath, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, normalized);
    const st = await promises_1.default.stat(absPath);
    const name = path_2.default.basename(absPath);
    const file = st.isDirectory()
        ? fsDirectoryJson({
            logicalPath: normalized,
            name,
            createdAt: st.birthtime || st.ctime || new Date(),
            updatedAt: st.mtime || new Date(),
        })
        : fsFileJson({
            logicalPath: normalized,
            name,
            size: st.size,
            mimeType: String(mime_types_2.default.lookup(name) || 'application/octet-stream'),
            updatedAt: st.mtime || new Date(),
        });
    if (st.isDirectory()) {
        await promises_1.default.rm(absPath, { recursive: true, force: true });
    }
    else {
        await promises_1.default.unlink(absPath);
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: pool.id,
            path: relPath,
            size_bytes: 0,
            mtime_unix: Math.floor(Date.now() / 1000),
            delete: true,
        });
    }
    return file;
}
function buildRenameFilename(newName, oldName, isDirectory) {
    const requestedName = String(newName || '').trim();
    if (!requestedName) {
        const err = new Error('新的文件名不能为空');
        err.statusCode = 400;
        throw err;
    }
    let filename = safeToolFilename(requestedName);
    if (!isDirectory && !path_2.default.extname(filename)) {
        const oldExt = path_2.default.extname(oldName || '');
        if (oldExt) {
            filename = `${filename}${oldExt}`;
        }
    }
    return filename;
}
async function renameFileViaCurrentFs(args) {
    const normalized = normalizeLogicalDir(args.logicalPath);
    if (!normalized) {
        const err = new Error('文件路径不能为空');
        err.statusCode = 400;
        throw err;
    }
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, normalized, permissionsService_1.Perm.Delete);
    const { pool, absPath, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, normalized);
    const st = await promises_1.default.stat(absPath);
    const oldName = path_2.default.basename(absPath);
    const nextName = buildRenameFilename(args.newName, oldName, st.isDirectory());
    const parentLogicalPath = toLogicalParent(normalized) || '';
    const nextLogicalPath = `${parentLogicalPath.replace(/\/+$/, '')}/${nextName}`.replace(/^\/+/, '');
    const { absPath: nextAbsPath, relPath: nextRelPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, nextLogicalPath);
    if (nextAbsPath === absPath) {
        return st.isDirectory()
            ? fsDirectoryJson({
                logicalPath: normalized,
                name: oldName,
                createdAt: st.birthtime || st.ctime || new Date(),
                updatedAt: st.mtime || new Date(),
            })
            : fsFileJson({
                logicalPath: normalized,
                name: oldName,
                size: st.size,
                mimeType: String(mime_types_2.default.lookup(oldName) || 'application/octet-stream'),
                updatedAt: st.mtime || new Date(),
            });
    }
    const parentForPermission = parentLogicalPath || normalizeLogicalDir(path_2.default.dirname(normalized));
    if (parentForPermission && parentForPermission !== '.') {
        await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, parentForPermission, permissionsService_1.Perm.Write);
    }
    await promises_1.default.access(nextAbsPath).then(() => {
        const err = new Error(`目标文件已存在: ${nextName}`);
        err.statusCode = 409;
        throw err;
    }).catch((err) => {
        if (err?.code === 'ENOENT')
            return;
        throw err;
    });
    await promises_1.default.rename(absPath, nextAbsPath);
    const nextStat = await promises_1.default.stat(nextAbsPath);
    if (!st.isDirectory()) {
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: pool.id,
            path: relPath,
            size_bytes: 0,
            mtime_unix: Math.floor(Date.now() / 1000),
            delete: true,
        });
        void (0, nasStorageClient_1.notifyNasFileIndexed)({
            pool_id: pool.id,
            path: nextRelPath,
            size_bytes: nextStat.size,
            mtime_unix: Math.floor(nextStat.mtime.getTime() / 1000),
        });
    }
    if (nextStat.isDirectory()) {
        return fsDirectoryJson({
            logicalPath: nextLogicalPath,
            name: nextName,
            createdAt: nextStat.birthtime || nextStat.ctime || new Date(),
            updatedAt: nextStat.mtime || new Date(),
        });
    }
    return fsFileJson({
        logicalPath: nextLogicalPath,
        name: nextName,
        size: nextStat.size,
        mimeType: String(mime_types_2.default.lookup(nextName) || 'application/octet-stream'),
        updatedAt: nextStat.mtime || new Date(),
    });
}
async function createFolderViaCurrentFs(args) {
    const requestedName = String(args.folderName || '').trim();
    if (!requestedName) {
        const err = new Error('文件夹名称不能为空');
        err.statusCode = 400;
        throw err;
    }
    const folderName = safeToolFilename(requestedName);
    let requestedParent = normalizeLogicalDir(args.parentId || '');
    if (requestedParent) {
        const parent = await resolveToolFileByIdOrPath(requestedParent, args.userId);
        if (!parent) {
            const err = new Error(`未找到父文件夹: ${requestedParent}`);
            err.statusCode = 404;
            throw err;
        }
        assertToolTargetIsDirectory(parent, requestedParent);
        requestedParent = parent.path || parent.id;
    }
    const defaultParentDir = await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(args.userId);
    const parentDir = requestedParent || defaultParentDir;
    const logicalPath = `${parentDir.replace(/\/+$/, '')}/${folderName}`.replace(/^\/+/, '');
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await ensureToolWritePermission({
        userId: args.userId,
        parentDir,
        defaultParentDir,
        pools,
    });
    const { absPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    await promises_1.default.access(absPath).then(() => {
        const err = new Error(`目标文件夹已存在: ${folderName}`);
        err.statusCode = 409;
        throw err;
    }).catch((err) => {
        if (err?.code === 'ENOENT')
            return;
        throw err;
    });
    await promises_1.default.mkdir(absPath, { recursive: false });
    const st = await promises_1.default.stat(absPath);
    return fsDirectoryJson({
        logicalPath,
        name: folderName,
        createdAt: st.birthtime || st.ctime || new Date(),
        updatedAt: st.mtime || new Date(),
    });
}
async function searchFoldersViaCurrentFs(args) {
    const query = String(args.query || '').trim().toLowerCase();
    const limit = normalizeLimit(args.limit);
    const shouldRecurse = typeof args.recursive === 'boolean' ? args.recursive : Boolean(query);
    let parentDir = normalizeLogicalDir(args.parentId || '');
    if (parentDir) {
        const parent = await resolveToolFileByIdOrPath(parentDir, args.userId);
        if (!parent) {
            const err = new Error(`未找到父文件夹: ${parentDir}`);
            err.statusCode = 404;
            throw err;
        }
        assertToolTargetIsDirectory(parent, parentDir);
        parentDir = parent.path || parent.id;
    }
    else {
        parentDir = await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(args.userId);
    }
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, parentDir, permissionsService_1.Perm.Read);
    const { absPath: parentAbsPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, parentDir);
    const parentStat = await promises_1.default.stat(parentAbsPath);
    if (!parentStat.isDirectory()) {
        const err = new Error(`目标不是文件夹: ${parentDir}`);
        err.statusCode = 400;
        throw err;
    }
    const results = [];
    const visit = async (logicalDir, absDir) => {
        const entries = await promises_1.default.readdir(absDir, { withFileTypes: true });
        entries.sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
        for (const entry of entries) {
            if (results.length >= limit)
                return;
            if (!entry.isDirectory())
                continue;
            const logicalPath = `${logicalDir.replace(/\/+$/, '')}/${entry.name}`.replace(/^\/+/, '');
            const absChildPath = path_2.default.join(absDir, entry.name);
            const st = await promises_1.default.stat(absChildPath);
            const matchesQuery = !query
                || entry.name.toLowerCase().includes(query)
                || logicalPath.toLowerCase().includes(query);
            if (matchesQuery) {
                results.push(fsDirectoryJson({
                    logicalPath,
                    name: entry.name,
                    createdAt: st.birthtime || st.ctime || new Date(),
                    updatedAt: st.mtime || new Date(),
                }));
            }
            if (shouldRecurse) {
                await visit(logicalPath, absChildPath);
            }
        }
    };
    await visit(parentDir, parentAbsPath);
    return results;
}
function assertToolTargetIsDirectory(file, targetName) {
    if (!file.isDirectory) {
        const err = new Error(`目标不是文件夹: ${targetName}`);
        err.statusCode = 400;
        throw err;
    }
}
function assertToolTargetIsFile(file, targetName) {
    if (file.isDirectory) {
        const err = new Error(`目标不是文件: ${targetName}`);
        err.statusCode = 400;
        throw err;
    }
}
async function moveFileViaCurrentFs(args) {
    const normalized = normalizeLogicalDir(args.logicalPath);
    const targetParent = normalizeLogicalDir(args.targetParentId);
    if (!normalized) {
        const err = new Error('文件路径不能为空');
        err.statusCode = 400;
        throw err;
    }
    if (!targetParent) {
        const err = new Error('目标文件夹不能为空');
        err.statusCode = 400;
        throw err;
    }
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, normalized, permissionsService_1.Perm.Delete);
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, targetParent, permissionsService_1.Perm.Write);
    const { pool, absPath, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, normalized);
    const { absPath: targetParentAbsPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, targetParent);
    const sourceStat = await promises_1.default.stat(absPath);
    if (sourceStat.isDirectory()) {
        const err = new Error('moveLocalFile 只能移动文件，移动文件夹请先重命名或使用文件夹专用操作');
        err.statusCode = 400;
        throw err;
    }
    const targetParentStat = await promises_1.default.stat(targetParentAbsPath);
    if (!targetParentStat.isDirectory()) {
        const err = new Error('目标路径不是文件夹');
        err.statusCode = 400;
        throw err;
    }
    const oldName = path_2.default.basename(absPath);
    const nextName = args.newName ? buildRenameFilename(args.newName, oldName, false) : oldName;
    const nextLogicalPath = `${targetParent.replace(/\/+$/, '')}/${nextName}`.replace(/^\/+/, '');
    const { absPath: nextAbsPath, relPath: nextRelPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, nextLogicalPath);
    if (nextAbsPath === absPath) {
        return fsFileJson({
            logicalPath: normalized,
            name: oldName,
            size: sourceStat.size,
            mimeType: String(mime_types_2.default.lookup(oldName) || 'application/octet-stream'),
            updatedAt: sourceStat.mtime || new Date(),
        });
    }
    await promises_1.default.access(nextAbsPath).then(() => {
        const err = new Error(`目标文件已存在: ${nextName}`);
        err.statusCode = 409;
        throw err;
    }).catch((err) => {
        if (err?.code === 'ENOENT')
            return;
        throw err;
    });
    await promises_1.default.rename(absPath, nextAbsPath);
    const nextStat = await promises_1.default.stat(nextAbsPath);
    void (0, nasStorageClient_1.notifyNasFileIndexed)({
        pool_id: pool.id,
        path: relPath,
        size_bytes: 0,
        mtime_unix: Math.floor(Date.now() / 1000),
        delete: true,
    });
    void (0, nasStorageClient_1.notifyNasFileIndexed)({
        pool_id: pool.id,
        path: nextRelPath,
        size_bytes: nextStat.size,
        mtime_unix: Math.floor(nextStat.mtime.getTime() / 1000),
    });
    return fsFileJson({
        logicalPath: nextLogicalPath,
        name: nextName,
        size: nextStat.size,
        mimeType: String(mime_types_2.default.lookup(nextName) || 'application/octet-stream'),
        updatedAt: nextStat.mtime || new Date(),
    });
}
async function findDeleteCandidates(targetName, userId) {
    const direct = await resolveToolFileByIdOrPath(targetName, userId).catch(() => null);
    if (direct)
        return [direct];
    if (!(0, nasIndexSearchClient_1.isNasIndexSearchEnabled)())
        return [];
    const fromIndex = await (0, nasIndexSearchClient_1.searchFilesViaNasIndex)({
        search: targetName,
        limit: 20,
        page: 1,
        fileType: normalizeFileType(undefined, targetName),
        userId,
        indexSearchIntent: 'identity',
        includeExplanation: true,
    });
    if (!fromIndex)
        return [];
    return fromIndex.files
        .map(mapFileRowForTool)
        .filter((file) => file.originalName === targetName ||
        file.name === targetName ||
        file.filename === targetName ||
        file.path === targetName ||
        file.id === targetName);
}
async function writeTextFileViaCurrentFs(args) {
    return writeBufferFileViaCurrentFs({
        filename: args.filename,
        bytes: Buffer.from(String(args.content || ''), 'utf8'),
        parentId: args.parentId,
        userId: args.userId,
    });
}
async function ensureToolWritePermission(args) {
    try {
        await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, args.parentDir, permissionsService_1.Perm.Write);
        return;
    }
    catch (err) {
        if (!String(err?.message || '').startsWith('PERMISSION_DENIED:write:') ||
            args.parentDir !== args.defaultParentDir) {
            throw err;
        }
    }
    if (await (0, nasLocalAclClient_1.isNasLocalAclEnabled)()) {
        for (const pool of args.pools) {
            await (0, nasLocalAclClient_1.nasLocalAclProvisionUser)({ pool_id: pool.id, user_name: args.userId });
        }
    }
    else {
        const { pathAclQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        await pathAclQueries.upsert(`auto_${args.userId}_${args.parentDir}_tool_write`, 'user', args.userId, args.parentDir, permissionsService_1.Perm.Read | permissionsService_1.Perm.Write | permissionsService_1.Perm.Delete);
    }
    await (0, permissionsService_1.requireDirPermissionOrThrow)({ userId: args.userId, role: 'user' }, args.parentDir, permissionsService_1.Perm.Write);
}
async function writeBufferFileViaCurrentFs(args) {
    const filename = safeToolFilename(args.filename);
    const extension = path_2.default.extname(filename) || '.txt';
    const mimeType = String(mime_types_2.default.lookup(filename) || (extension === '.md' ? 'text/markdown' : 'text/plain'));
    const requestedParent = normalizeLogicalDir(args.parentId || '');
    const defaultParentDir = await (0, userFsDefaults_1.getDefaultUserDocumentLogicalPath)(args.userId);
    const parentDir = requestedParent || defaultParentDir;
    const logicalPath = `${parentDir.replace(/\/+$/, '')}/${filename}`.replace(/^\/+/, '');
    const pools = await (0, effectiveStoragedPools_1.getEffectiveStoragedPools)();
    await ensureToolWritePermission({
        userId: args.userId,
        parentDir,
        defaultParentDir,
        pools,
    });
    const { pool, absPath, relPath } = (0, storagedConfigService_1.resolveDefaultPoolPath)(pools, logicalPath);
    await promises_1.default.mkdir(path_2.default.dirname(absPath), { recursive: true });
    await promises_1.default.writeFile(absPath, args.bytes);
    const st = await promises_1.default.stat(absPath);
    void (0, nasStorageClient_1.notifyNasFileIndexed)({
        pool_id: pool.id,
        path: relPath,
        size_bytes: st.size,
        mtime_unix: Math.floor(st.mtime.getTime() / 1000),
    });
    return fsFileJson({
        logicalPath,
        name: filename,
        size: st.size,
        mimeType,
        updatedAt: st.mtime || new Date(),
    });
}
async function persistGeneratedToolFile(args) {
    if (!args.result.success || !args.result.filePath || !args.result.filename)
        return undefined;
    const bytes = await promises_1.default.readFile(args.result.filePath);
    return writeBufferFileViaCurrentFs({
        filename: args.result.filename,
        bytes,
        userId: args.userId,
    });
}
function safeJsonTags(raw) {
    if (Array.isArray(raw))
        return raw.map((tag) => String(tag).trim()).filter(Boolean);
    if (typeof raw !== 'string' || !raw.trim())
        return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map((tag) => String(tag).trim()).filter(Boolean) : [];
    }
    catch {
        return [];
    }
}
function mapDiaryEntryForTool(entry) {
    return {
        id: entry.id,
        title: entry.title,
        content: entry.content,
        tags: safeJsonTags(entry.tags),
        createdAt: entry.created_at ?? entry.createdAt ?? null,
        updatedAt: entry.updated_at ?? entry.updatedAt ?? null,
    };
}
function buildSearchFinalText(entityLabel, result) {
    if (!result || result.success === false)
        return null;
    const total = typeof result.total === 'number'
        ? result.total
        : Array.isArray(result.items)
            ? result.items.length
            : Array.isArray(result.files)
                ? result.files.length
                : 0;
    if (total <= 0)
        return `没有找到相关${entityLabel}。`;
    return `已找到 ${total} 个相关${entityLabel}，结果已展示。`;
}
function buildGeneratedFileFinalText(label, args, result) {
    if (result?.success !== true)
        return null;
    const title = String(args?.title || result.title || result.filename || result.file?.originalName || '').trim();
    const sectionHeadings = Array.isArray(args?.sections)
        ? args.sections
            .map((section) => String(section?.heading || '').trim())
            .filter(Boolean)
        : [];
    const filename = String(result.filename || result.file?.originalName || '').trim();
    const summary = title
        ? `「${title}」${label}已生成。`
        : `${label}已生成。`;
    const sectionSummary = sectionHeadings.length > 0
        ? `内容涵盖 ${sectionHeadings.slice(0, 3).join('、')}${sectionHeadings.length > 3 ? `等 ${sectionHeadings.length} 个板块` : ''}。`
        : '内容已整理为完整文件。';
    const saved = result.file
        ? '完整文件已保存到文件管理，可在下方打开预览。'
        : filename
            ? `生成文件：${filename}。`
            : '';
    return [summary, sectionSummary, saved].filter(Boolean).join('\n\n');
}
async function findTodoForMutation(args, userId) {
    const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
    const selectedEntityId = String(args.selectedEntityId || '').trim();
    const targetText = String(args.targetText || '').trim();
    if (selectedEntityId) {
        const todo = await todoQueries.findById(selectedEntityId, userId);
        return todo ? { status: 'found', todo, targetText } : { status: 'not_found', targetText };
    }
    const matches = await todoQueries.search(targetText, 10, 0, userId);
    if (matches.length > 1) {
        return { status: 'ambiguous', candidates: matches, targetText };
    }
    if (matches.length === 0) {
        return { status: 'not_found', targetText };
    }
    return { status: 'found', todo: matches[0], targetText };
}
async function findDiaryForMutation(args, userId) {
    const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
    const selectedEntityId = String(args.selectedEntityId || '').trim();
    const targetTitle = String(args.targetTitle || args.title || '').trim();
    if (selectedEntityId) {
        const entry = await diaryQueries.findById(selectedEntityId, userId);
        return entry ? { status: 'found', entry, targetTitle } : { status: 'not_found', targetTitle };
    }
    const matches = await diaryQueries.search(targetTitle, 10, 0, userId);
    if (matches.length > 1) {
        return { status: 'ambiguous', candidates: matches, targetTitle };
    }
    if (matches.length === 0) {
        return { status: 'not_found', targetTitle };
    }
    return { status: 'found', entry: matches[0], targetTitle };
}
async function getMemosClientForTool(userId) {
    const { memosSetupService } = await Promise.resolve().then(() => __importStar(require('./memosSetupService')));
    return await memosSetupService.getClientByUserId(userId);
}
function getToolDefinition(toolName) {
    return TOOL_DEFINITIONS.find((tool) => tool.name === toolName);
}
function getModelToolDefinitions() {
    return TOOL_DEFINITIONS
        .filter((tool) => !tool.visibleInProvider || tool.visibleInProvider.includes('openai'))
        .map(toModelToolDefinition);
}
function getModelToolDefinitionsByNames(toolNames) {
    return toolNames
        .map((toolName) => getToolDefinition(toolName))
        .filter((tool) => Boolean(tool))
        .map(toModelToolDefinition);
}
async function executeRegisteredToolCall(toolName, args, context) {
    if (toolName === 'createTodo') {
        const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const id = Date.now().toString();
        const text = String(args.text || '').trim();
        const priority = typeof args.priority === 'string' && args.priority ? args.priority : 'normal';
        const dueDate = typeof args.dueDate === 'string' ? args.dueDate : null;
        await todoQueries.insert(id, text, 0, priority, dueDate, context.userId);
        const todo = await todoQueries.findById(id, context.userId);
        return {
            success: true,
            todo: todo
                ? {
                    id: todo.id,
                    text: todo.text,
                    completed: Boolean(todo.completed),
                    priority: todo.priority,
                    dueDate: todo.due_date,
                }
                : null,
            message: `已创建待办事项: ${text}`,
        };
    }
    if (toolName === 'deleteTodo') {
        const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const resolution = await findTodoForMutation(args, context.userId);
        if (resolution.status === 'ambiguous') {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteTodo',
                    targetText: resolution.targetText,
                    message: '找到多个待删除任务，请确认要删除哪一个。',
                    candidates: (resolution.candidates || []).map((todo) => ({
                        id: todo.id,
                        label: todo.text,
                        text: todo.text,
                        completed: Boolean(todo.completed),
                    })),
                },
            };
        }
        if (resolution.status === 'not_found' || !resolution.todo) {
            return {
                success: false,
                message: `未找到任务: ${resolution.targetText}`,
            };
        }
        if (args.confirmed !== true) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteTodo',
                    targetText: resolution.targetText || resolution.todo.text,
                    message: `即将删除待办「${resolution.todo.text}」。此操作不可撤销，请确认。`,
                    candidates: [{
                            id: resolution.todo.id,
                            label: resolution.todo.text,
                            text: resolution.todo.text,
                            completed: Boolean(resolution.todo.completed),
                        }],
                },
            };
        }
        await todoQueries.delete(resolution.todo.id, context.userId);
        return {
            success: true,
            id: resolution.todo.id,
            message: `已删除任务: ${resolution.todo.text}`,
        };
    }
    if (toolName === 'deleteAllTodos') {
        const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const totalCount = await todoQueries.count(context.userId);
        if (totalCount === 0) {
            return { success: false, deletedCount: 0, message: '没有待办事项可删除' };
        }
        const todos = await todoQueries.findAll(Math.max(totalCount, 1), 0, context.userId);
        if (args.confirmed !== true) {
            const activeCount = todos.filter((todo) => !todo.completed).length;
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteAllTodos',
                    message: `即将删除全部 ${totalCount} 个待办事项（其中 ${activeCount} 个未完成）。此操作不可撤销，请确认。`,
                    candidates: todos.slice(0, 30).map((todo) => ({
                        id: todo.id,
                        text: todo.text,
                        completed: Boolean(todo.completed),
                    })),
                },
            };
        }
        for (const todo of todos) {
            await todoQueries.delete(todo.id, context.userId);
        }
        return {
            success: true,
            deletedCount: todos.length,
            message: `已删除全部 ${todos.length} 个待办事项`,
        };
    }
    if (toolName === 'searchTodos') {
        const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const keyword = typeof args.keyword === 'string' ? args.keyword : '';
        const status = typeof args.status === 'string' ? args.status : 'all';
        const todos = keyword
            ? await todoQueries.search(keyword, 50, 0, context.userId)
            : await todoQueries.findAll(50, 0, context.userId);
        const filteredTodos = status === 'all'
            ? todos
            : todos.filter((todo) => (status === 'completed' ? todo.completed : !todo.completed));
        return {
            success: true,
            items: filteredTodos.map((todo) => ({
                id: todo.id,
                text: todo.text,
                completed: Boolean(todo.completed),
                priority: todo.priority,
                dueDate: todo.due_date,
            })),
            total: filteredTodos.length,
            message: `找到 ${filteredTodos.length} 个任务`,
        };
    }
    if (toolName === 'updateTodo') {
        const { todoQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const resolution = await findTodoForMutation(args, context.userId);
        if (resolution.status === 'ambiguous') {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'updateTodo',
                    targetText: resolution.targetText,
                    message: '找到多个待更新任务，请确认要更新哪一个。',
                    candidates: (resolution.candidates || []).map((todo) => ({
                        id: todo.id,
                        label: todo.text,
                        text: todo.text,
                        completed: Boolean(todo.completed),
                    })),
                },
            };
        }
        if (resolution.status === 'not_found' || !resolution.todo) {
            return {
                success: false,
                message: `未找到任务: ${resolution.targetText}`,
            };
        }
        const todo = resolution.todo;
        const newText = typeof args.newText === 'string' && args.newText ? args.newText : todo.text;
        const completed = typeof args.completed === 'boolean' ? (args.completed ? 1 : 0) : todo.completed;
        const priority = typeof args.priority === 'string' && args.priority ? args.priority : todo.priority;
        const dueDate = typeof args.dueDate === 'string' ? args.dueDate : todo.due_date;
        await todoQueries.update(todo.id, newText, completed, priority, dueDate, context.userId);
        const updatedTodo = await todoQueries.findById(todo.id, context.userId);
        return {
            success: true,
            message: `已更新任务: ${todo.text}`,
            todo: updatedTodo
                ? {
                    id: updatedTodo.id,
                    text: updatedTodo.text,
                    completed: Boolean(updatedTodo.completed),
                    priority: updatedTodo.priority,
                    dueDate: updatedTodo.due_date,
                }
                : null,
        };
    }
    if (toolName === 'searchDiaryEntries') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const keyword = typeof args.keyword === 'string' && args.keyword.trim()
            ? args.keyword.trim()
            : typeof args.tag === 'string'
                ? args.tag.trim()
                : '';
        const entries = keyword
            ? await diaryQueries.search(keyword, 50, 0, context.userId)
            : await diaryQueries.findAll(50, 0, context.userId);
        return {
            success: true,
            items: entries.map(mapDiaryEntryForTool),
            total: entries.length,
            message: `找到 ${entries.length} 条日记`,
        };
    }
    if (toolName === 'readDiaryEntry') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const entryId = String(args.entryId || args.selectedEntityId || '').trim();
        const title = String(args.title || '').trim();
        const entry = entryId
            ? await diaryQueries.findById(entryId, context.userId)
            : title
                ? (await diaryQueries.search(title, 1, 0, context.userId))[0]
                : null;
        if (!entry) {
            return { success: false, message: '未找到指定的日记条目' };
        }
        return {
            success: true,
            entry: mapDiaryEntryForTool(entry),
            message: `已读取日记: ${entry.title}`,
        };
    }
    if (toolName === 'searchLocalFiles') {
        const query = typeof args.query === 'string' ? args.query : '';
        const limit = normalizeLimit(args.limit);
        const intent = normalizeSearchIntent(args.intent);
        const initialFileType = normalizeFileType(args.fileType, query);
        const videoIntent = isVideoSearchIntent(query, initialFileType);
        const fileType = videoIntent && !initialFileType ? 'video' : initialFileType;
        const scope = videoIntent ? 'video' : 'file';
        if (!(0, nasIndexSearchClient_1.isNasIndexSearchEnabled)()) {
            return {
                success: false,
                files: [],
                total: 0,
                message: 'NAS 索引搜索未配置，暂时无法搜索文件',
            };
        }
        if (!query.trim()) {
            const fromIndex = await (0, nasIndexSearchClient_1.searchFilesViaNasIndex)({
                search: query,
                limit,
                page: 1,
                fileType,
                userId: context.userId,
                indexSearchIntent: intent,
                includeExplanation: true,
            });
            if (!fromIndex) {
                return {
                    success: false,
                    files: [],
                    total: 0,
                    message: 'NAS 索引搜索失败，暂时无法搜索文件',
                };
            }
            const rows = fromIndex.files.filter((file) => !isImageRow(file) && (!videoIntent || isVideoRow(file)));
            return {
                success: true,
                files: rows.map(mapFileRowForTool),
                total: rows.length,
                indexMode: fromIndex.indexMode,
                message: `找到 ${rows.length} 个文件`,
            };
        }
        const expandedSearch = await runExpandedIndexSearch({
            query,
            scope,
            limit,
            fileType,
            userId: context.userId,
            intent,
        });
        if (expandedSearch.rows.length === 0 && expandedSearch.hadSearchFailure) {
            return {
                success: false,
                files: [],
                total: 0,
                expandedQueries: expandedSearch.expandedQueries,
                attemptedQueries: expandedSearch.attemptedQueries,
                message: 'NAS 索引搜索失败，暂时无法搜索文件',
            };
        }
        const rows = expandedSearch.rows.filter((file) => !isImageRow(file) && (!videoIntent || isVideoRow(file)));
        const files = rows.map(mapFileRowForTool);
        return {
            success: true,
            files,
            total: files.length,
            indexMode: expandedSearch.indexMode,
            expandedQueries: expandedSearch.expandedQueries,
            attemptedQueries: expandedSearch.attemptedQueries,
            message: `找到 ${rows.length} 个文件`,
        };
    }
    if (toolName === 'searchLocalFolders') {
        const query = typeof args.query === 'string' ? args.query : '';
        const limit = normalizeLimit(args.limit);
        const parentId = typeof args.parentId === 'string' ? args.parentId : undefined;
        const recursive = typeof args.recursive === 'boolean' ? args.recursive : undefined;
        try {
            const folders = await searchFoldersViaCurrentFs({
                query,
                parentId,
                limit,
                recursive,
                userId: context.userId,
            });
            return {
                success: true,
                files: folders,
                items: folders,
                total: folders.length,
                message: `找到 ${folders.length} 个文件夹`,
            };
        }
        catch (err) {
            return {
                success: false,
                files: [],
                items: [],
                total: 0,
                message: `搜索文件夹失败: ${err?.message || String(err)}`,
            };
        }
    }
    if (toolName === 'searchLocalImages') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const limit = normalizeLimit(args.limit);
        const minAestheticScore = typeof args.minAestheticScore === 'number' ? args.minAestheticScore : undefined;
        const intent = normalizeSearchIntent(args.intent);
        if (!query) {
            return {
                success: false,
                files: [],
                items: [],
                total: 0,
                message: '图片搜索需要查询词',
            };
        }
        if (!(0, nasIndexSearchClient_1.isNasIndexSearchEnabled)()) {
            return {
                success: false,
                files: [],
                items: [],
                total: 0,
                message: 'NAS 索引搜索未配置，暂时无法搜索图片',
            };
        }
        const expandedSearch = await runExpandedIndexSearch({
            query,
            scope: 'image',
            limit,
            fileType: 'image',
            minAestheticScore,
            userId: context.userId,
            intent,
        });
        if (expandedSearch.rows.length === 0 && expandedSearch.hadSearchFailure) {
            return {
                success: false,
                files: [],
                items: [],
                total: 0,
                expandedQueries: expandedSearch.expandedQueries,
                attemptedQueries: expandedSearch.attemptedQueries,
                message: 'NAS 索引搜索失败，暂时无法搜索图片',
            };
        }
        const imageRows = expandedSearch.rows.filter(isImageRow);
        const files = imageRows.map(mapFileRowForTool);
        return {
            success: true,
            files,
            items: files,
            total: files.length,
            indexMode: expandedSearch.indexMode,
            expandedQueries: expandedSearch.expandedQueries,
            attemptedQueries: expandedSearch.attemptedQueries,
            message: `找到 ${imageRows.length} 张图片`,
        };
    }
    if (toolName === 'searchLocalMedia') {
        const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
        const mediaTypes = normalizeMediaTypes(args.mediaTypes, rawQuery);
        const limit = normalizeLimit(args.limit);
        const sortBy = normalizeSortBy(args.sortBy, rawQuery);
        const categories = normalizeCategories(args.categories);
        const minAestheticScore = typeof args.minAestheticScore === 'number' ? args.minAestheticScore : undefined;
        const intent = normalizeSearchIntent(args.intent);
        const normalizedQuery = (0, searchQueryExpansionService_1.normalizeSearchQuery)(rawQuery, { scope: 'media' });
        let rows = [];
        let indexMode;
        let expandedQueries = [];
        let attemptedQueries = [];
        let fallbackToRecent = false;
        let fallbackToCategorySearch = false;
        if (!normalizedQuery) {
            rows = await findRecentMediaRows({
                mediaTypes,
                limit,
                minAestheticScore,
                userId: context.userId,
            });
        }
        else {
            if (!(0, nasIndexSearchClient_1.isNasIndexSearchEnabled)()) {
                return {
                    success: false,
                    files: [],
                    items: [],
                    total: 0,
                    mediaTypes,
                    categories,
                    message: 'NAS 索引搜索未配置，暂时无法搜索媒体',
                };
            }
            for (const mediaType of mediaTypes) {
                const expandedSearch = await runExpandedIndexSearch({
                    query: normalizedQuery,
                    scope: mediaType,
                    limit,
                    fileType: mediaType === 'image' ? 'image' : 'video',
                    minAestheticScore: mediaType === 'image' ? minAestheticScore : undefined,
                    userId: context.userId,
                    intent,
                });
                rows = mergeSearchRows(rows, expandedSearch.rows, normalizedQuery, rawQuery);
                indexMode = indexMode || expandedSearch.indexMode;
                expandedQueries = [...new Set([...expandedQueries, ...expandedSearch.expandedQueries])];
                attemptedQueries = [...new Set([...attemptedQueries, ...expandedSearch.attemptedQueries])];
            }
        }
        let candidateRows = rows
            .filter((file) => {
            const type = isImageRow(file) ? 'image' : isVideoRow(file) ? 'video' : null;
            return type != null && mediaTypes.includes(type);
        });
        if (shouldFallbackToRecentMedia({
            rows: candidateRows,
            sortBy,
            rawQuery,
            normalizedQuery,
            categories,
        })) {
            rows = await findRecentMediaRows({
                mediaTypes,
                limit,
                minAestheticScore,
                userId: context.userId,
            });
            candidateRows = rows.filter((file) => {
                const type = isImageRow(file) ? 'image' : isVideoRow(file) ? 'video' : null;
                return type != null && mediaTypes.includes(type);
            });
            fallbackToRecent = normalizedQuery.length > 0;
        }
        const shouldTryCategoryFallback = candidateRows.length === 0
            && categories.length > 0
            && (0, nasIndexSearchClient_1.isNasIndexSearchEnabled)()
            && (fallbackToRecent || sortBy === 'recent' || !normalizedQuery);
        if (shouldTryCategoryFallback) {
            const categorySearch = await findMediaRowsViaCategoryIndex({
                categories,
                mediaTypes,
                limit,
                minAestheticScore,
                userId: context.userId,
                intent,
            });
            candidateRows = categorySearch.rows.filter((file) => {
                const type = isImageRow(file) ? 'image' : isVideoRow(file) ? 'video' : null;
                return type != null && mediaTypes.includes(type);
            });
            indexMode = indexMode || categorySearch.indexMode;
            expandedQueries = [...new Set([...expandedQueries, ...categorySearch.expandedQueries])];
            attemptedQueries = [...new Set([...attemptedQueries, ...categorySearch.attemptedQueries])];
            fallbackToCategorySearch = categorySearch.attemptedQueries.length > 0;
        }
        const mediaRows = candidateRows
            .sort((a, b) => {
            if (sortBy === 'recent')
                return mediaRowTimeValue(b) - mediaRowTimeValue(a);
            const byRelevance = mediaRelevanceValue(b) - mediaRelevanceValue(a);
            return byRelevance || (mediaRowTimeValue(b) - mediaRowTimeValue(a));
        })
            .slice(0, limit);
        const files = mediaRows.map((file) => {
            const mediaType = isImageRow(file) ? 'image' : 'video';
            return mapMediaRowForTool(file, mediaType, categories);
        });
        return {
            success: true,
            files,
            items: files,
            total: files.length,
            mediaTypes,
            categories,
            sortBy,
            indexMode,
            expandedQueries,
            attemptedQueries,
            fallbackToRecent,
            fallbackToCategorySearch,
            message: `找到 ${files.length} 个媒体结果`,
        };
    }
    if (toolName === 'readLocalFile') {
        const fileId = String(args.fileId || '').trim();
        const file = await resolveToolFileByIdOrPath(fileId, context.userId).catch(() => null);
        if (!file) {
            return {
                success: false,
                message: `未找到文件: ${fileId}`,
            };
        }
        if (String(file.mimeType || '').startsWith('image/')) {
            return {
                success: false,
                message: '这是图片文件，请使用 readLocalImage 工具读取图片元数据。',
            };
        }
        if (file.isDirectory) {
            return {
                success: false,
                message: '这是目录，不能作为文件读取。',
            };
        }
        const cacheKey = String(file.id || file.path || '').trim();
        const dedupeCache = context.readFileDedupeCache;
        if (dedupeCache && cacheKey && dedupeCache.has(cacheKey)) {
            const cached = dedupeCache.get(cacheKey);
            return {
                success: true,
                ...cached,
                _readDeduped: true,
                message: `文件 ${cached.file.name} 本轮已读取过，复用前一次摘要和 handle。`,
            };
        }
        let rawContent = file.extractedText || '';
        const summaryText = file.aiSummary || '';
        if (!rawContent && String(file.path || '').trim()) {
            try {
                rawContent = await readTextContentFromCurrentFs(String(file.path), context.userId);
            }
            catch {
                rawContent = '';
            }
        }
        const compact = buildCompactFileReadResult({ file, rawContent, summaryText });
        if (dedupeCache && cacheKey) {
            dedupeCache.set(cacheKey, {
                file: compact.file,
                preview: compact.preview,
                summary: compact.summary,
                contentHandle: compact.contentHandle,
                truncated: compact.truncated,
                contentStats: compact.contentStats,
                content: compact.content,
            });
        }
        return {
            success: true,
            ...compact,
            message: rawContent ? `已读取文件: ${compact.file.name}` : `文件 ${compact.file.name} 暂无可读取文本内容`,
        };
    }
    if (toolName === 'readLocalFileChunk') {
        const contentHandle = String(args.contentHandle || args.fileId || '').trim();
        const chunkIndex = clampInteger(args.chunkIndex, 0, 0, Number.MAX_SAFE_INTEGER);
        const chunkSizeChars = normalizeChunkSize(args.chunkSizeChars);
        const cacheKey = contentHandle ? `chunk:${contentHandle}:${chunkIndex}:${chunkSizeChars}` : '';
        const dedupeCache = context.readFileDedupeCache;
        if (dedupeCache && cacheKey && dedupeCache.has(cacheKey)) {
            const cached = dedupeCache.get(cacheKey);
            return {
                success: true,
                ...cached,
                _readDeduped: true,
                chunk: {
                    ...cached.chunk,
                    text: undefined,
                },
                message: `文件 ${cached.file?.name || contentHandle} 的第 ${chunkIndex + 1} 块本轮已读取过，重复原文已省略。`,
            };
        }
        const resolved = await resolveReadableFileContent(contentHandle, context.userId).catch((error) => ({
            error,
        }));
        if ('error' in resolved) {
            return {
                success: false,
                message: resolved.error?.message || `无法读取文件分块: ${contentHandle}`,
            };
        }
        const chunk = buildChunkFromContent(resolved.rawContent, chunkIndex, chunkSizeChars);
        if (!chunk) {
            return {
                success: false,
                file: fileMetaForCompactTool(resolved.file),
                contentHandle: resolved.contentHandle,
                chunk: {
                    index: chunkIndex,
                    count: getChunkCount(resolved.rawContent.length, chunkSizeChars),
                },
                message: resolved.rawContent ? `分块 ${chunkIndex} 不存在` : `文件 ${fileMetaForCompactTool(resolved.file).name} 暂无可读取文本内容`,
            };
        }
        const result = {
            success: true,
            file: fileMetaForCompactTool(resolved.file),
            contentHandle: resolved.contentHandle,
            chunk,
            contentStats: {
                chars: resolved.rawContent.length,
                estimatedTokens: estimateTokensFromChars(resolved.rawContent.length),
                chunkSizeChars,
                chunkCount: chunk.count,
                chunks: chunk.count,
            },
            message: `已读取第 ${chunk.index + 1}/${chunk.count} 块: ${fileMetaForCompactTool(resolved.file).name}`,
        };
        if (dedupeCache && cacheKey) {
            dedupeCache.set(cacheKey, {
                file: result.file,
                contentHandle: result.contentHandle,
                chunk: {
                    index: chunk.index,
                    count: chunk.count,
                    startChar: chunk.startChar,
                    endChar: chunk.endChar,
                    chars: chunk.chars,
                    estimatedTokens: chunk.estimatedTokens,
                    nextChunkIndex: chunk.nextChunkIndex,
                    previousChunkIndex: chunk.previousChunkIndex,
                },
                contentStats: result.contentStats,
            });
        }
        return result;
    }
    if (toolName === 'summarizeLocalFileChunk') {
        const contentHandle = String(args.contentHandle || args.fileId || '').trim();
        const chunkIndex = clampInteger(args.chunkIndex, 0, 0, Number.MAX_SAFE_INTEGER);
        const chunkSizeChars = normalizeChunkSize(args.chunkSizeChars);
        const targetChars = normalizeSummaryTarget(args.targetChars, DEFAULT_CHUNK_SUMMARY_CHARS);
        const cacheKey = contentHandle ? `chunk-summary:${contentHandle}:${chunkIndex}:${chunkSizeChars}:${targetChars}` : '';
        const dedupeCache = context.readFileDedupeCache;
        if (dedupeCache && cacheKey && dedupeCache.has(cacheKey)) {
            const cached = dedupeCache.get(cacheKey);
            return {
                success: true,
                ...cached,
                _readDeduped: true,
                message: `第 ${chunkIndex + 1} 块摘要本轮已生成过，复用前一次摘要。`,
            };
        }
        const resolved = await resolveReadableFileContent(contentHandle, context.userId).catch((error) => ({
            error,
        }));
        if ('error' in resolved) {
            return {
                success: false,
                message: resolved.error?.message || `无法生成分块摘要: ${contentHandle}`,
            };
        }
        const summary = buildChunkSummary({
            file: resolved.file,
            contentHandle: resolved.contentHandle,
            rawContent: resolved.rawContent,
            chunkIndex,
            chunkSizeChars,
            targetChars,
        });
        if (dedupeCache && cacheKey && summary.success !== false) {
            dedupeCache.set(cacheKey, summary);
        }
        return summary;
    }
    if (toolName === 'reduceLocalFileSummaries') {
        const contentHandle = String(args.contentHandle || args.fileId || '').trim();
        const targetChars = normalizeSummaryTarget(args.targetChars, DEFAULT_REDUCED_SUMMARY_CHARS);
        const explicitHandles = Array.isArray(args.chunkSummaryHandles) ? args.chunkSummaryHandles : [];
        const parsedHandles = explicitHandles
            .map((handle) => parseChunkSummaryHandle(handle))
            .filter((handle) => Boolean(handle));
        const chunkSizeChars = normalizeChunkSize(args.chunkSizeChars || parsedHandles[0]?.chunkSizeChars);
        const resolved = await resolveReadableFileContent(contentHandle, context.userId).catch((error) => ({
            error,
        }));
        if ('error' in resolved) {
            return {
                success: false,
                message: resolved.error?.message || `无法合并文件摘要: ${contentHandle}`,
            };
        }
        const totalChunks = getChunkCount(resolved.rawContent.length, chunkSizeChars);
        const requestedIndexes = Array.isArray(args.chunkIndexes)
            ? args.chunkIndexes
                .map((index) => Number(index))
                .filter((index) => Number.isInteger(index) && index >= 0 && index < totalChunks)
            : parsedHandles.length > 0
                ? parsedHandles
                    .filter((handle) => handle.contentHandle === resolved.contentHandle || handle.contentHandle === contentHandle)
                    .map((handle) => handle.chunkIndex)
                    .filter((index) => index >= 0 && index < totalChunks)
                : Array.from({ length: Math.min(totalChunks, MAX_REDUCE_CHUNKS) }, (_unused, index) => index);
        const uniqueIndexes = [...new Set(requestedIndexes)].sort((a, b) => a - b);
        const chunkSummaries = uniqueIndexes
            .map((chunkIndex) => buildChunkSummary({
            file: resolved.file,
            contentHandle: resolved.contentHandle,
            rawContent: resolved.rawContent,
            chunkIndex,
            chunkSizeChars,
            targetChars: DEFAULT_CHUNK_SUMMARY_CHARS,
        }))
            .filter((summary) => summary.success !== false)
            .map((summary) => ({
            chunkIndex: summary.chunk.index,
            summary: summary.summary,
            chunkSummaryHandle: summary.chunkSummaryHandle,
        }));
        const summaryText = reduceChunkSummariesToTarget(chunkSummaries.map((summary) => summary.summary), targetChars);
        return {
            success: true,
            file: fileMetaForCompactTool(resolved.file),
            contentHandle: resolved.contentHandle,
            summary: summaryText,
            chunkSummaries,
            coverage: {
                totalChunks,
                processedChunks: chunkSummaries.length,
                truncated: totalChunks > chunkSummaries.length,
                maxReduceChunks: MAX_REDUCE_CHUNKS,
            },
            contentStats: {
                chars: resolved.rawContent.length,
                estimatedTokens: estimateTokensFromChars(resolved.rawContent.length),
                chunkSizeChars,
                chunkCount: totalChunks,
                chunks: totalChunks,
            },
            message: `已合并 ${chunkSummaries.length}/${totalChunks} 个分块摘要`,
        };
    }
    if (toolName === 'readLocalImage') {
        const fileId = String(args.fileId || '').trim();
        const file = await resolveToolFileByIdOrPath(fileId, context.userId).catch(() => null);
        if (!file) {
            return {
                success: false,
                message: `未找到图片: ${fileId}`,
            };
        }
        if (!String(file.mimeType || '').startsWith('image/')) {
            return {
                success: false,
                message: `${file.originalName} 不是图片文件`,
            };
        }
        const cacheKey = String(file.id || file.path || '').trim();
        const imageCacheKey = cacheKey ? `image:${cacheKey}` : '';
        const dedupeCache = context.readFileDedupeCache;
        if (dedupeCache && imageCacheKey && dedupeCache.has(imageCacheKey)) {
            const cached = dedupeCache.get(imageCacheKey);
            return {
                success: true,
                ...cached,
                _readDeduped: true,
                message: `图片 ${cached.image?.name || file.originalName} 本轮已读取过，复用前一次元数据。`,
            };
        }
        const compact = buildCompactImageReadResult({ file });
        if (dedupeCache && imageCacheKey) {
            dedupeCache.set(imageCacheKey, {
                image: compact.image,
                thumbnailUrl: compact.thumbnailUrl,
                previewUrl: compact.previewUrl,
                caption: compact.caption,
                ocrText: compact.ocrText,
                labels: compact.labels,
                takenAt: compact.takenAt,
                contentStats: compact.contentStats,
            });
        }
        return compact;
    }
    if (toolName === 'deleteLocalFile') {
        const targetName = String(args.selectedEntityId || args.fileId || args.targetName || '').trim();
        const exactMatches = await findDeleteCandidates(targetName, context.userId);
        if (exactMatches.length > 1) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteLocalFile',
                    targetName,
                    candidates: exactMatches.map((file) => ({
                        id: file.id,
                        label: file.path,
                    })),
                },
            };
        }
        if (exactMatches.length === 0) {
            return {
                success: false,
                message: `未找到文件: ${targetName}`,
            };
        }
        if (args.confirmed !== true) {
            const file = exactMatches[0];
            const candidateId = file.id || file.path || targetName;
            const label = file.originalName || file.name || file.filename || file.path || targetName;
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteLocalFile',
                    targetName,
                    message: `即将删除文件「${label}」。此操作不可撤销，请确认。`,
                    candidates: [{
                            id: candidateId,
                            label: file.path || label,
                        }],
                },
            };
        }
        const deletedFile = await deleteFileViaCurrentFs(exactMatches[0].path || exactMatches[0].id, context.userId);
        return {
            success: true,
            deletedFile: {
                id: deletedFile.id,
                filename: deletedFile.filename,
                originalName: deletedFile.originalName,
            },
            message: `文件 "${deletedFile.originalName}" 已删除`,
        };
    }
    if (toolName === 'renameLocalFile') {
        const targetName = String(args.selectedEntityId || args.fileId || args.targetName || '').trim();
        const newName = String(args.newName || '').trim();
        const exactMatches = await findDeleteCandidates(targetName, context.userId);
        if (!newName) {
            return {
                success: false,
                message: '新的文件名不能为空',
            };
        }
        if (exactMatches.length > 1) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'renameLocalFile',
                    targetName,
                    newName,
                    candidates: exactMatches.map((file) => ({
                        id: file.id,
                        label: file.path,
                    })),
                },
            };
        }
        if (exactMatches.length === 0) {
            return {
                success: false,
                message: `未找到文件: ${targetName}`,
            };
        }
        const file = await renameFileViaCurrentFs({
            logicalPath: exactMatches[0].path || exactMatches[0].id,
            newName,
            userId: context.userId,
        });
        return {
            success: true,
            file,
            message: `已重命名文件: ${file.originalName}`,
        };
    }
    if (toolName === 'createLocalFolder') {
        const rawPath = typeof args.path === 'string' ? normalizeLogicalDir(args.path) : '';
        const rawPathParts = rawPath ? rawPath.split('/').filter(Boolean) : [];
        const folderName = String(args.folderName
            || args.directoryName
            || args.dirName
            || (rawPathParts.length > 0 ? rawPathParts[rawPathParts.length - 1] : '')).trim();
        const parentId = typeof args.parentId === 'string'
            ? args.parentId
            : rawPathParts.length > 1
                ? rawPathParts.slice(0, -1).join('/')
                : undefined;
        const folder = await createFolderViaCurrentFs({
            folderName,
            parentId,
            userId: context.userId,
        });
        return {
            success: true,
            folder,
            file: folder,
            message: `已创建文件夹: ${folder.originalName}`,
        };
    }
    if (toolName === 'deleteLocalFolder') {
        const targetName = String(args.selectedEntityId || args.folderId || args.targetName || '').trim();
        const exactMatches = await findDeleteCandidates(targetName, context.userId);
        const folderMatches = exactMatches.filter((file) => file.isDirectory);
        if (exactMatches.length > 0 && folderMatches.length === 0) {
            return {
                success: false,
                message: `目标不是文件夹: ${targetName}`,
            };
        }
        if (folderMatches.length > 1) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteLocalFolder',
                    targetName,
                    candidates: folderMatches.map((file) => ({
                        id: file.id,
                        label: file.path,
                    })),
                },
            };
        }
        if (folderMatches.length === 0) {
            return {
                success: false,
                message: `未找到文件夹: ${targetName}`,
            };
        }
        if (args.confirmed !== true) {
            const folder = folderMatches[0];
            const candidateId = folder.id || folder.path || targetName;
            const label = folder.originalName || folder.name || folder.filename || folder.path || targetName;
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteLocalFolder',
                    targetName,
                    message: `即将删除文件夹「${label}」。此操作会删除其中所有内容且不可撤销，请确认。`,
                    candidates: [{
                            id: candidateId,
                            label: folder.path || label,
                        }],
                },
            };
        }
        const deletedFolder = await deleteFileViaCurrentFs(folderMatches[0].path || folderMatches[0].id, context.userId);
        return {
            success: true,
            deletedFolder,
            file: deletedFolder,
            message: `文件夹 "${deletedFolder.originalName}" 已删除`,
        };
    }
    if (toolName === 'renameLocalFolder') {
        const targetName = String(args.selectedEntityId || args.folderId || args.targetName || '').trim();
        const newName = String(args.newName || '').trim();
        const exactMatches = await findDeleteCandidates(targetName, context.userId);
        const folderMatches = exactMatches.filter((file) => file.isDirectory);
        if (!newName) {
            return {
                success: false,
                message: '新的文件夹名称不能为空',
            };
        }
        if (exactMatches.length > 0 && folderMatches.length === 0) {
            return {
                success: false,
                message: `目标不是文件夹: ${targetName}`,
            };
        }
        if (folderMatches.length > 1) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'renameLocalFolder',
                    targetName,
                    newName,
                    candidates: folderMatches.map((file) => ({
                        id: file.id,
                        label: file.path,
                    })),
                },
            };
        }
        if (folderMatches.length === 0) {
            return {
                success: false,
                message: `未找到文件夹: ${targetName}`,
            };
        }
        const folder = await renameFileViaCurrentFs({
            logicalPath: folderMatches[0].path || folderMatches[0].id,
            newName,
            userId: context.userId,
        });
        assertToolTargetIsDirectory(folder, targetName);
        return {
            success: true,
            folder,
            file: folder,
            message: `已重命名文件夹: ${folder.originalName}`,
        };
    }
    if (toolName === 'moveLocalFile') {
        const targetName = String(args.selectedEntityId || args.fileId || args.targetName || '').trim();
        const targetParentId = String(args.targetParentId || '').trim();
        const newName = typeof args.newName === 'string' ? args.newName.trim() : undefined;
        const exactMatches = await findDeleteCandidates(targetName, context.userId);
        if (!targetParentId) {
            return {
                success: false,
                message: '目标文件夹不能为空',
            };
        }
        if (exactMatches.length > 1) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'moveLocalFile',
                    targetName,
                    targetParentId,
                    newName,
                    candidates: exactMatches.map((file) => ({
                        id: file.id,
                        label: file.path,
                    })),
                },
            };
        }
        if (exactMatches.length === 0) {
            return {
                success: false,
                message: `未找到文件: ${targetName}`,
            };
        }
        try {
            assertToolTargetIsFile(exactMatches[0], targetName);
        }
        catch (err) {
            return {
                success: false,
                message: err?.message || `目标不是文件: ${targetName}`,
            };
        }
        const targetFolder = await resolveToolFileByIdOrPath(targetParentId, context.userId).catch(() => null);
        if (!targetFolder) {
            return {
                success: false,
                message: `未找到目标文件夹: ${targetParentId}`,
            };
        }
        try {
            assertToolTargetIsDirectory(targetFolder, targetParentId);
        }
        catch (err) {
            return {
                success: false,
                message: err?.message || `目标不是文件夹: ${targetParentId}`,
            };
        }
        let file;
        try {
            file = await moveFileViaCurrentFs({
                logicalPath: exactMatches[0].path || exactMatches[0].id,
                targetParentId: targetFolder.path || targetFolder.id,
                newName,
                userId: context.userId,
            });
        }
        catch (err) {
            return {
                success: false,
                message: `移动文件失败: ${err?.message || String(err)}`,
            };
        }
        return {
            success: true,
            file,
            message: `已移动文件: ${file.originalName}`,
        };
    }
    if (toolName === 'generateImage') {
        void args;
        return {
            success: false,
            imageUrls: [],
            message: '本地生图服务未配置',
        };
    }
    if (toolName === 'generateWord') {
        const { generateDocxFile } = await Promise.resolve().then(() => __importStar(require('./docxService')));
        const title = String(args.title || '').trim();
        const result = await generateDocxFile({
            title,
            subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
            content: typeof args.content === 'string' ? args.content : undefined,
            sections: Array.isArray(args.sections) ? args.sections : undefined,
            author: 'NexusGen AI',
            theme: typeof args.theme === 'object' && args.theme ? args.theme : undefined,
        });
        const file = await persistGeneratedToolFile({ result, userId: context.userId });
        return {
            ...result,
            fileType: 'docx',
            file,
        };
    }
    if (toolName === 'generateExcel') {
        const { generateExcelFile } = await Promise.resolve().then(() => __importStar(require('./excelService')));
        const result = await generateExcelFile({
            title: String(args.title || '').trim(),
            sheets: Array.isArray(args.sheets) ? args.sheets : [],
            theme: typeof args.theme === 'object' && args.theme ? args.theme : undefined,
        });
        const file = await persistGeneratedToolFile({ result, userId: context.userId });
        return {
            ...result,
            fileType: 'xlsx',
            file,
        };
    }
    if (toolName === 'generatePpt') {
        const { generatePptxFile } = await Promise.resolve().then(() => __importStar(require('./pptxService')));
        const result = await generatePptxFile({
            title: String(args.title || '').trim(),
            subtitle: typeof args.subtitle === 'string' ? args.subtitle : undefined,
            author: 'NexusGen AI',
            subject: typeof args.subject === 'string' ? args.subject : undefined,
            slides: Array.isArray(args.slides) ? args.slides : [],
            theme: typeof args.theme === 'object' && args.theme ? args.theme : undefined,
            layout: args.layout === 'LAYOUT_16x9' || args.layout === 'LAYOUT_WIDE' || args.layout === 'LAYOUT_4x3'
                ? args.layout
                : undefined,
        });
        const file = await persistGeneratedToolFile({ result, userId: context.userId });
        return {
            ...result,
            fileType: 'pptx',
            file,
        };
    }
    if (toolName === 'searchMemos') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                items: [],
                total: 0,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
        const pageSize = normalizeLimit(args.pageSize ?? args.limit, 20);
        const response = keyword
            ? await client.searchMemos(keyword, pageSize)
            : await client.listMemos({ pageSize });
        return {
            success: true,
            items: response.memos.map((memo) => ({
                id: memo.name,
                content: memo.content,
                tags: memo.tags || [],
                createTime: memo.createTime,
                updateTime: memo.updateTime,
            })),
            total: response.memos.length,
            nextPageToken: response.nextPageToken,
            message: `找到 ${response.memos.length} 条备忘录`,
        };
    }
    if (toolName === 'createMemo') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const content = String(args.content || '').trim();
        if (!content) {
            return {
                success: false,
                message: '备忘录内容不能为空',
            };
        }
        const tags = Array.isArray(args.tags) ? args.tags.map((tag) => String(tag).trim()).filter(Boolean) : [];
        const fullContent = tags.length > 0
            ? `${tags.map((tag) => `#${tag}`).join(' ')}\n\n${content}`
            : content;
        const memo = await client.createMemo(fullContent);
        return {
            success: true,
            memo: {
                id: memo.name,
                content: memo.content,
                tags: memo.tags || [],
                createTime: memo.createTime,
            },
            message: '备忘录已创建',
        };
    }
    if (toolName === 'readMemo') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const memoId = String(args.memoId || '').trim();
        if (!memoId) {
            return { success: false, message: '备忘录 ID 不能为空' };
        }
        const memo = await client.getMemo(memoId);
        return {
            success: true,
            memo: {
                id: memo.name,
                content: memo.content,
                tags: memo.tags || [],
                createTime: memo.createTime,
                updateTime: memo.updateTime,
            },
            message: '备忘录读取成功',
        };
    }
    if (toolName === 'updateMemo') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const memoId = String(args.memoId || '').trim();
        const newContent = String(args.newContent || '').trim();
        if (!memoId) {
            return { success: false, message: '备忘录 ID 不能为空' };
        }
        if (!newContent) {
            return { success: false, message: '新的备忘录内容不能为空' };
        }
        const memo = await client.updateMemo(memoId, { content: newContent }, 'content');
        return {
            success: true,
            memo: {
                id: memo.name,
                content: memo.content,
                tags: memo.tags || [],
                updateTime: memo.updateTime,
            },
            message: '备忘录更新成功',
        };
    }
    if (toolName === 'deleteMemo') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const memoId = String(args.memoId || '').trim();
        if (!memoId) {
            return { success: false, message: '备忘录 ID 不能为空' };
        }
        if (args.confirmed !== true) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteMemo',
                    memoId,
                    message: `即将删除备忘录 ${memoId}。此操作不可撤销，请确认。`,
                    candidates: [{ id: memoId, label: memoId }],
                },
            };
        }
        await client.deleteMemo(memoId);
        return {
            success: true,
            message: `备忘录已删除: ${memoId}`,
        };
    }
    if (toolName === 'listMemoTags') {
        const client = await getMemosClientForTool(context.userId);
        if (!client) {
            return {
                success: false,
                tags: [],
                total: 0,
                message: 'Memos 未安装或未完成初始化',
            };
        }
        const tags = await client.listTags();
        return {
            success: true,
            tags,
            total: tags.length,
            message: `共 ${tags.length} 个标签`,
        };
    }
    if (toolName === 'createDiaryEntry') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const id = Date.now().toString();
        const title = String(args.title || '未命名灵感').trim();
        const content = String(args.content || '').trim();
        const tags = Array.isArray(args.tags) ? args.tags.map((tag) => String(tag).trim()).filter(Boolean) : [];
        const tagsJson = tags.length > 0 ? JSON.stringify(tags) : null;
        await diaryQueries.insert(id, title, content, tagsJson, context.userId);
        const insertedEntry = await diaryQueries.findById(id, context.userId);
        return {
            success: true,
            entry: {
                id,
                title: insertedEntry?.title || title,
                content: insertedEntry?.content || content,
                tags,
                createdAt: insertedEntry?.created_at || null,
                updatedAt: insertedEntry?.updated_at || null,
            },
            message: `已创建日记: ${title}`,
        };
    }
    if (toolName === 'updateDiaryEntry') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const resolution = await findDiaryForMutation(args, context.userId);
        if (resolution.status === 'ambiguous') {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'updateDiaryEntry',
                    targetTitle: resolution.targetTitle,
                    message: '找到多个待更新日记，请确认要更新哪一篇。',
                    candidates: (resolution.candidates || []).map((entry) => ({
                        id: entry.id,
                        label: entry.title,
                        title: entry.title,
                        createdAt: entry.created_at,
                    })),
                },
            };
        }
        if (resolution.status === 'not_found' || !resolution.entry) {
            return { success: false, message: `未找到日记: ${resolution.targetTitle}` };
        }
        const entry = resolution.entry;
        const finalTitle = typeof args.newTitle === 'string' && args.newTitle ? args.newTitle : entry.title;
        const finalContent = typeof args.newContent === 'string' && args.newContent ? args.newContent : entry.content;
        const finalTags = Array.isArray(args.newTags) ? JSON.stringify(safeJsonTags(args.newTags)) : entry.tags;
        await diaryQueries.update(entry.id, finalTitle, finalContent, finalTags, context.userId);
        const updatedEntry = await diaryQueries.findById(entry.id, context.userId);
        return {
            success: true,
            entry: updatedEntry ? mapDiaryEntryForTool(updatedEntry) : null,
            message: `已更新日记: ${entry.title}`,
        };
    }
    if (toolName === 'deleteDiaryEntry') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const resolution = await findDiaryForMutation(args, context.userId);
        if (resolution.status === 'ambiguous') {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteDiaryEntry',
                    targetTitle: resolution.targetTitle,
                    message: '找到多个待删除日记，请确认要删除哪一篇。',
                    candidates: (resolution.candidates || []).map((entry) => ({
                        id: entry.id,
                        label: entry.title,
                        title: entry.title,
                        createdAt: entry.created_at,
                    })),
                },
            };
        }
        if (resolution.status === 'not_found' || !resolution.entry) {
            return { success: false, message: `未找到日记: ${resolution.targetTitle}` };
        }
        if (args.confirmed !== true) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteDiaryEntry',
                    targetTitle: resolution.targetTitle || resolution.entry.title,
                    message: `即将删除日记「${resolution.entry.title}」。此操作不可撤销，请确认。`,
                    candidates: [{
                            id: resolution.entry.id,
                            label: resolution.entry.title,
                            title: resolution.entry.title,
                            createdAt: resolution.entry.created_at,
                        }],
                },
            };
        }
        await diaryQueries.delete(resolution.entry.id, context.userId);
        return {
            success: true,
            id: resolution.entry.id,
            message: `已删除日记: ${resolution.entry.title}`,
        };
    }
    if (toolName === 'deleteAllDiaryEntries') {
        const { diaryQueries } = await Promise.resolve().then(() => __importStar(require('../database/db')));
        const totalCount = await diaryQueries.count(context.userId);
        if (totalCount === 0) {
            return { success: false, deletedCount: 0, message: '没有日记条目可删除' };
        }
        const entries = await diaryQueries.findAll(Math.max(totalCount, 1), 0, context.userId);
        if (args.confirmed !== true) {
            return {
                success: false,
                awaitingConfirmation: true,
                confirmationPayload: {
                    toolName: 'deleteAllDiaryEntries',
                    message: `即将删除全部 ${totalCount} 篇日记。此操作不可撤销，请确认。`,
                    candidates: entries.slice(0, 30).map((entry) => ({
                        id: entry.id,
                        title: entry.title,
                        createdAt: entry.created_at,
                    })),
                },
            };
        }
        for (const entry of entries) {
            await diaryQueries.delete(entry.id, context.userId);
        }
        return {
            success: true,
            deletedCount: entries.length,
            message: `已删除全部 ${entries.length} 篇日记`,
        };
    }
    if (toolName === 'writeLocalFile') {
        const filename = String(args.filename || '').trim();
        const content = String(args.content || '');
        const parentId = typeof args.parentId === 'string' ? args.parentId : undefined;
        const file = await writeTextFileViaCurrentFs({
            filename,
            content,
            parentId,
            userId: context.userId,
        });
        return {
            success: true,
            file,
            message: `已创建文件: ${file.originalName}`,
        };
    }
    throw new Error(`暂未实现工具执行: ${toolName}`);
}
//# sourceMappingURL=toolRegistry.js.map