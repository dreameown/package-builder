"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildAppHostname = buildAppHostname;
exports.buildAppUrl = buildAppUrl;
exports.getAppAccessConfig = getAppAccessConfig;
exports.getCloudflareConfig = getCloudflareConfig;
exports.findZoneIdByName = findZoneIdByName;
exports.findDnsRecordByName = findDnsRecordByName;
exports.createDnsRecord = createDnsRecord;
exports.updateDnsRecord = updateDnsRecord;
exports.syncDnsRecord = syncDnsRecord;
function buildAppHostname(appId, baseDomain) {
    return `${appId}.${baseDomain}`;
}
function buildAppUrl(appId, baseDomain) {
    return `https://${buildAppHostname(appId, baseDomain)}`;
}
function getAppAccessConfig(env = process.env) {
    const baseDomain = env.APP_BASE_DOMAIN?.trim() || env.CLOUDFLARE_ZONE_NAME?.trim();
    if (!baseDomain) {
        throw new Error('缺少应用基础域名');
    }
    return { baseDomain };
}
function getCloudflareConfig(env = process.env) {
    const token = env.CLOUDFLARE_API_TOKEN?.trim();
    const zoneName = env.CLOUDFLARE_ZONE_NAME?.trim();
    const baseDomain = env.APP_BASE_DOMAIN?.trim();
    const originIp = env.APP_ORIGIN_IP?.trim();
    if (!token) {
        throw new Error('缺少 Cloudflare API Token');
    }
    if (!zoneName) {
        throw new Error('缺少 Cloudflare Zone 名称');
    }
    if (!baseDomain) {
        throw new Error('缺少应用基础域名');
    }
    if (!originIp) {
        throw new Error('缺少应用源站 IP');
    }
    return {
        token,
        zoneName,
        baseDomain,
        originIp,
    };
}
function getFetch(fetchImpl) {
    if (fetchImpl) {
        return fetchImpl;
    }
    const nativeFetch = globalThis.fetch;
    if (!nativeFetch) {
        throw new Error('当前运行环境不支持 fetch');
    }
    return nativeFetch;
}
function getErrorMessage(errors) {
    return errors?.map(error => error.message).filter(Boolean).join('；') || '未知错误';
}
async function parseCloudflareResponse(response) {
    const payload = await response.json();
    if (!response.ok || !payload.success) {
        const message = getErrorMessage(payload.errors);
        throw new Error(`Cloudflare API 请求失败: ${message}`);
    }
    return payload.result;
}
function getHeaders(token) {
    return {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
    };
}
async function findZoneIdByName(zoneName, config = getCloudflareConfig(), fetchImpl) {
    const fetcher = getFetch(fetchImpl);
    const url = `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(zoneName)}`;
    const response = await fetcher(url, {
        method: 'GET',
        headers: getHeaders(config.token),
    });
    const result = await parseCloudflareResponse(response);
    const zone = result.find(item => item.name === zoneName) || result[0];
    if (!zone) {
        throw new Error(`Cloudflare Zone 不存在: ${zoneName}`);
    }
    return zone.id;
}
async function findDnsRecordByName(zoneId, hostname, config = getCloudflareConfig(), fetchImpl) {
    const fetcher = getFetch(fetchImpl);
    const url = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(hostname)}`;
    const response = await fetcher(url, {
        method: 'GET',
        headers: getHeaders(config.token),
    });
    const result = await parseCloudflareResponse(response);
    return result[0] || null;
}
async function createDnsRecord(zoneId, hostname, ip, proxied, config = getCloudflareConfig(), fetchImpl) {
    const fetcher = getFetch(fetchImpl);
    const response = await fetcher(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`, {
        method: 'POST',
        headers: getHeaders(config.token),
        body: JSON.stringify({
            type: 'A',
            name: hostname,
            content: ip,
            proxied,
        }),
    });
    return parseCloudflareResponse(response);
}
async function updateDnsRecord(zoneId, recordId, hostname, ip, proxied, config = getCloudflareConfig(), fetchImpl) {
    const fetcher = getFetch(fetchImpl);
    const response = await fetcher(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${recordId}`, {
        method: 'PUT',
        headers: getHeaders(config.token),
        body: JSON.stringify({
            type: 'A',
            name: hostname,
            content: ip,
            proxied,
        }),
    });
    return parseCloudflareResponse(response);
}
async function syncDnsRecord({ hostname, ip, proxied = true, config = getCloudflareConfig(), fetchImpl, }) {
    const zoneId = await findZoneIdByName(config.zoneName, config, fetchImpl);
    const existing = await findDnsRecordByName(zoneId, hostname, config, fetchImpl);
    if (!existing) {
        const created = await createDnsRecord(zoneId, hostname, ip, proxied, config, fetchImpl);
        return {
            action: 'created',
            recordId: created.id,
            hostname,
        };
    }
    if (existing.content === ip && existing.proxied === proxied) {
        return {
            action: 'unchanged',
            recordId: existing.id,
            hostname,
        };
    }
    const updated = await updateDnsRecord(zoneId, existing.id, hostname, ip, proxied, config, fetchImpl);
    return {
        action: 'updated',
        recordId: updated.id,
        hostname,
    };
}
//# sourceMappingURL=cloudflareService.js.map