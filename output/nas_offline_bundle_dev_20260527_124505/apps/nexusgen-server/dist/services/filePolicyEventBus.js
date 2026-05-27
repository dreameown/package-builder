"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.filePolicyEventSubject = filePolicyEventSubject;
exports.publishFilePolicyVisibilityChanged = publishFilePolicyVisibilityChanged;
const DEFAULT_SUBJECT = 'nas.policy.file_visibility.updated';
let nc = null;
let sc = null;
async function loadNats() {
    return require('nats');
}
async function getConn() {
    if (nc)
        return nc;
    const servers = String(process.env.NAS_FILE_POLICY_NATS_URL || '').trim();
    if (!servers) {
        throw new Error('NAS_FILE_POLICY_NATS_URL is required');
    }
    const nats = await loadNats();
    sc = sc || nats.StringCodec();
    nc = await nats.connect({ servers });
    return nc;
}
function filePolicyEventSubject() {
    return String(process.env.NAS_FILE_POLICY_EVENT_SUBJECT || DEFAULT_SUBJECT).trim() || DEFAULT_SUBJECT;
}
async function publishFilePolicyVisibilityChanged(evt) {
    const conn = await getConn();
    const subject = filePolicyEventSubject();
    const codec = sc;
    if (!codec) {
        throw new Error('NATS codec is not initialized');
    }
    conn.publish(subject, codec.encode(JSON.stringify(evt)));
}
//# sourceMappingURL=filePolicyEventBus.js.map