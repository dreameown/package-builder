"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.planModelToolNames = planModelToolNames;
exports.planCompactModelToolNames = planCompactModelToolNames;
const ALL_MODEL_TOOLS = [
    'createTodo',
    'searchTodos',
    'updateTodo',
    'deleteTodo',
    'deleteAllTodos',
    'generateImage',
    'searchLocalFiles',
    'searchLocalFolders',
    'searchLocalImages',
    'searchLocalMedia',
    'readLocalImage',
    'readLocalFile',
    'readLocalFileChunk',
    'summarizeLocalFileChunk',
    'reduceLocalFileSummaries',
    'deleteLocalFile',
    'renameLocalFile',
    'createLocalFolder',
    'deleteLocalFolder',
    'renameLocalFolder',
    'moveLocalFile',
    'writeLocalFile',
    'createDiaryEntry',
    'searchDiaryEntries',
    'readDiaryEntry',
    'updateDiaryEntry',
    'deleteDiaryEntry',
    'deleteAllDiaryEntries',
    'searchMemos',
    'createMemo',
    'readMemo',
    'updateMemo',
    'deleteMemo',
    'listMemoTags',
    'generatePpt',
    'generateWord',
    'generateExcel',
];
const TODO_TOOLS = [
    'createTodo',
    'searchTodos',
    'updateTodo',
    'deleteTodo',
    'deleteAllTodos',
];
const FILE_TOOLS = [
    'searchLocalFiles',
    'searchLocalFolders',
    'readLocalFile',
    'readLocalFileChunk',
    'summarizeLocalFileChunk',
    'reduceLocalFileSummaries',
    'writeLocalFile',
    'renameLocalFile',
    'deleteLocalFile',
    'createLocalFolder',
    'deleteLocalFolder',
    'renameLocalFolder',
    'moveLocalFile',
];
const IMAGE_TOOLS = [
    'searchLocalImages',
    'searchLocalMedia',
    'readLocalImage',
];
const DIARY_TOOLS = [
    'createDiaryEntry',
    'searchDiaryEntries',
    'readDiaryEntry',
    'updateDiaryEntry',
    'deleteDiaryEntry',
    'deleteAllDiaryEntries',
];
const MEMO_TOOLS = [
    'searchMemos',
    'createMemo',
    'readMemo',
    'updateMemo',
    'deleteMemo',
    'listMemoTags',
];
const IMAGE_GENERATION_TOOLS = ['generateImage'];
/**
 * 按会话和当前意图选择工具域，避免普通聊天默认注入完整工具集合。
 * 命中域后仍给该域完整闭环，避免模型只看到 search 却缺少 read/update/delete 等工具。
 * 破坏性工具的确认和拦截由 toolRegistry/执行层负责，这里只决定模型可见工具。
 */
function planModelToolNames(input) {
    return planDomainToolNames(input);
}
function addTools(target, tools) {
    for (const tool of tools) {
        target.add(tool);
    }
}
function matches(text, pattern) {
    return pattern.test(text);
}
function hasVideoIntent(text) {
    return matches(text, /视频|影片|录像|短视频|video|movie|mp4|mov|avi|mkv/i);
}
function hasExplicitImageIntent(text) {
    return matches(text, /图片|照片|相册|图像|截图|看图|搜图|image|photo/i);
}
function hasImageDomainIntent(text) {
    return hasExplicitImageIntent(text) || (!hasVideoIntent(text) && matches(text, /猫|狗|人物|风景/i));
}
function hasMediaSearchIntent(text) {
    const hasSearchAction = matches(text, /搜索|查找|找一下|找一找|找|搜|查看|列出|有哪些|最近/i);
    const hasAlbumOrMedia = matches(text, /相册|媒体/i);
    const wantsImage = hasExplicitImageIntent(text);
    const wantsVideo = hasVideoIntent(text);
    return hasSearchAction && (hasAlbumOrMedia || (wantsImage && wantsVideo));
}
function isNegativeContinuation(prompt) {
    const normalized = String(prompt || '').trim();
    return /^(取消|不用了?|算了|先不|不要|没有|不知道|不清楚|随便|你决定|谢谢|多谢)$/i.test(normalized);
}
function isConfirmationOrReference(prompt) {
    const normalized = String(prompt || '').trim();
    return /^(确认|可以|好|好的|行|没问题|ok|okay|就这样|不用改|不用了?(?:[，,]\s*就这样)?|是的|对|继续)$/i.test(normalized)
        || /(这个|那个|它|这篇|那篇|第[一二三四五六七八九十\d]+个|刚才|上面|前面|同一个)/.test(normalized);
}
function looksLikeConcreteSupplement(prompt) {
    const normalized = String(prompt || '').trim();
    if (!normalized || isNegativeContinuation(normalized))
        return false;
    if (/[?？]$/.test(normalized) && !isConfirmationOrReference(normalized))
        return false;
    return /(今天|明天|后天|上午|中午|下午|晚上|今晚|周[一二三四五六日天]|星期[一二三四五六日天]|\d{1,2}\s*(?:点|:|：)|开会|会议|完成|处理|安排|提醒|截止|检查|测试|提交|发送|整理|复盘|跟进|沟通)/i.test(normalized)
        || /(文件名|文件夹名|目录名|标题|内容|正文|结尾|开头|改成|命名为|叫|保存到|写入|删除|确认|继续|目标目录|目标文件夹|移动到|放到|放进|归档到)/i.test(normalized)
        || normalized.length >= 8;
}
function inferExplicitDomains(text) {
    const domains = new Set();
    if (matches(text, /待办|任务|提醒|todo|截止|安排|清空.*待办|删除.*待办|创建.*待办|新增.*待办|新建(?!.*文件)|标记.*完成|完成.*待办/i)) {
        domains.add('todo');
    }
    if (hasVideoIntent(text) || matches(text, /文件|报告|文件夹|目录|资料夹|路径|本地文件|folder|mkdir|txt|md|markdown|pdf|代码|(?:读取|查看|搜索|查找|找|搜|查|看).*(?:文件|文档|报告|文件夹|目录|资料夹|路径|txt|md|markdown|pdf|代码)|(?:删除|保存|写|形成|新建|创建|生成|改名|重命名|更名|rename|移动|移到|移至|移入|挪到|搬到|放到|放进|放入|归档).*(?:文件|文档|报告|文件夹|目录|资料夹|txt|md|markdown)|(?:改名|重命名|更名|rename|移动|移到|移至|移入|挪到|搬到|放到|放进|放入|归档)/i)) {
        domains.add('file');
    }
    if (hasImageDomainIntent(text) || hasMediaSearchIntent(text)) {
        domains.add('image');
    }
    if (matches(text, /日记|日志|灵感|复盘|记录一下|写一篇.*(?:日记|日志|灵感)|保存.*想法|diary|journal/i)) {
        domains.add('diary');
    }
    if (matches(text, /memo|memos|备忘|便签|标签/i)) {
        domains.add('memo');
    }
    return domains;
}
function getMessageText(message) {
    const content = typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content ?? '');
    return [message.type, message.role, content].filter(Boolean).join('\n');
}
function asksForDomainFollowUp(text, domain) {
    const hasQuestionOrConfirmation = /(请告诉我|需要你|你想|要.*什么|具体|内容|标题|名称|文件名|确认|是否|要不要|吗|？|\?)/i.test(text);
    if (!hasQuestionOrConfirmation) {
        return false;
    }
    switch (domain) {
        case 'todo':
            return /待办|任务|提醒|todo/i.test(text)
                && /(具体任务内容|想添加的具体任务|想添加的.*内容|添加的.*任务|任务内容是什么|要添加什么|确认)/i.test(text);
        case 'file':
            return /(文件|文档|报告|文件夹|目录|资料夹|路径|文件名|文件夹名|目录名|txt|md|markdown|pdf|代码|改名|重命名|移动|移入|归档)/i.test(text)
                && /(文件名|文件夹名|目录名|目标目录|目标文件夹|目标路径|名称|内容|写入|保存|删除|改名|重命名|移动|移入|放到|放进|归档|确认|哪个|哪一个)/i.test(text);
        case 'diary':
            return /(日记|日志|灵感|复盘|记录)/i.test(text)
                && /(标题|内容|正文|更新|删除|确认|哪篇|哪一篇|写成什么)/i.test(text);
        case 'memo':
            return /(memo|memos|备忘|便签)/i.test(text)
                && /(内容|标题|标签|更新|删除|确认|哪条|哪一个)/i.test(text);
        case 'image':
            return /(图片|照片|图像|截图|相册)/i.test(text)
                && /(哪张|哪一张|确认|查看|读取|内容)/i.test(text);
        default:
            return false;
    }
}
function hasContextualDomainCarryover(input, domain, promptDomains) {
    const prompt = String(input.prompt || '').trim();
    if (!prompt || isNegativeContinuation(prompt)) {
        return false;
    }
    if (promptDomains.size > 0 && !promptDomains.has(domain)) {
        return false;
    }
    if (!isConfirmationOrReference(prompt) && !looksLikeConcreteSupplement(prompt)) {
        return false;
    }
    const messages = (input.messages || []).slice(-6);
    let sawDomainIntent = false;
    let sawAssistantFollowUp = false;
    for (const message of messages) {
        const text = getMessageText(message);
        if (inferExplicitDomains(text).has(domain) || asksForDomainFollowUp(text, domain)) {
            sawDomainIntent = true;
        }
        if (message.role === 'assistant' && asksForDomainFollowUp(text, domain)) {
            sawAssistantFollowUp = true;
        }
    }
    return sawDomainIntent && sawAssistantFollowUp;
}
function addContextualDomainTools(input, planned, promptDomains) {
    if (hasContextualDomainCarryover(input, 'todo', promptDomains))
        addTools(planned, TODO_TOOLS);
    if (hasContextualDomainCarryover(input, 'file', promptDomains))
        addTools(planned, FILE_TOOLS);
    if (hasContextualDomainCarryover(input, 'image', promptDomains))
        addTools(planned, IMAGE_TOOLS);
    if (hasContextualDomainCarryover(input, 'diary', promptDomains))
        addTools(planned, DIARY_TOOLS);
    if (hasContextualDomainCarryover(input, 'memo', promptDomains))
        addTools(planned, MEMO_TOOLS);
}
/**
 * 上游模型/网关仍可能临时暴露很小的 context window。降级重试沿用同一套
 * domain planner，确保小上下文下仍只暴露当前意图需要的工具闭环。
 */
function planCompactModelToolNames(input) {
    return planDomainToolNames(input);
}
function planDomainToolNames(input) {
    const prompt = String(input.prompt || '').trim();
    const contextText = collectRecentContextText(input);
    const combinedText = [prompt, contextText].filter(Boolean).join('\n');
    const planned = new Set();
    const promptDomains = inferExplicitDomains(prompt);
    if (matches(prompt, /待办|任务|提醒|todo|截止|安排|清空.*待办|删除.*待办|创建.*待办|新增.*待办|新建(?!.*文件)|标记.*完成|完成.*待办/i)) {
        addTools(planned, TODO_TOOLS);
    }
    // 视频暂无独立工具，按本地文件搜索读取闭环处理。
    if (hasVideoIntent(prompt) || matches(prompt, /文件|报告|文件夹|目录|资料夹|路径|本地文件|folder|mkdir|txt|md|markdown|pdf|代码|(?:读取|查看|搜索|查找|找|搜|查|看).*(?:文件|文档|报告|文件夹|目录|资料夹|路径|txt|md|markdown|pdf|代码)|(?:删除|保存|写|形成|新建|创建|生成|改名|重命名|更名|rename|移动|移到|移至|移入|挪到|搬到|放到|放进|放入|归档).*(?:文件|文档|报告|文件夹|目录|资料夹|txt|md|markdown)|(?:改名|重命名|更名|rename|移动|移到|移至|移入|挪到|搬到|放到|放进|放入|归档)/i)) {
        addTools(planned, FILE_TOOLS);
    }
    if (hasImageDomainIntent(prompt) || hasMediaSearchIntent(prompt)) {
        addTools(planned, IMAGE_TOOLS);
    }
    if (matches(prompt, /日记|日志|灵感|复盘|记录一下|写一篇.*(?:日记|日志|灵感)|保存.*想法|diary|journal/i)) {
        addTools(planned, DIARY_TOOLS);
    }
    if (matches(prompt, /memo|memos|备忘|便签|标签/i)) {
        addTools(planned, MEMO_TOOLS);
    }
    if (matches(prompt, /ppt|幻灯片|演示/i)) {
        planned.add('generatePpt');
    }
    if (matches(prompt, /word|docx|生成.*文档|整理成.*文档/i)) {
        planned.add('generateWord');
    }
    if (matches(prompt, /excel|xlsx|表格|生成.*表格/i)) {
        planned.add('generateExcel');
    }
    if (matches(prompt, /生成.*(?:图片|图像|海报)|画一张|绘制|生图|image generation/i)) {
        addTools(planned, IMAGE_GENERATION_TOOLS);
    }
    addContextualDomainTools(input, planned, promptDomains);
    if (input.recentEntityReference?.entityType === 'todo') {
        addTools(planned, TODO_TOOLS);
    }
    if (input.recentEntityReference?.entityType === 'diary') {
        addTools(planned, DIARY_TOOLS);
    }
    if (input.recentEntityReference?.entityType === 'file') {
        addTools(planned, FILE_TOOLS);
    }
    if (hasRecentToolContext(combinedText, ['searchLocalFiles', 'searchLocalFolders', 'readLocalFile', 'readLocalFileChunk', 'summarizeLocalFileChunk', 'reduceLocalFileSummaries', 'writeLocalFile', 'renameLocalFile', 'deleteLocalFile', 'createLocalFolder', 'deleteLocalFolder', 'renameLocalFolder', 'moveLocalFile'])) {
        addTools(planned, FILE_TOOLS);
    }
    if (hasRecentToolContext(combinedText, ['searchLocalImages', 'readLocalImage'])) {
        addTools(planned, IMAGE_TOOLS);
    }
    if (hasRecentToolContext(combinedText, ['createDiaryEntry', 'searchDiaryEntries', 'readDiaryEntry', 'updateDiaryEntry'])) {
        addTools(planned, DIARY_TOOLS);
    }
    if (hasRecentToolContext(combinedText, ['createTodo', 'searchTodos', 'updateTodo', 'deleteTodo'])) {
        addTools(planned, TODO_TOOLS);
    }
    if (hasRecentToolContext(combinedText, ['searchMemos', 'createMemo', 'readMemo', 'updateMemo'])) {
        addTools(planned, MEMO_TOOLS);
    }
    return [...planned].filter((tool) => ALL_MODEL_TOOLS.includes(tool));
}
function collectRecentContextText(input) {
    const messages = input.messages || [];
    return messages
        .slice(-8)
        .map((message) => getMessageText(message))
        .join('\n');
}
function hasRecentToolContext(text, toolNames) {
    return toolNames.some((toolName) => text.includes(toolName));
}
//# sourceMappingURL=toolPlannerService.js.map