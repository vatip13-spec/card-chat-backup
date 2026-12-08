export function loreReferences(character, worldInfo, avatar, chats) {
    const primary = character?.data?.extensions?.world ?? character?.extensions?.world;
    const extra = (Array.isArray(worldInfo?.charLore) ? worldInfo.charLore : [])
        .filter(row => row?.name === avatar || row?.name === avatar.slice(0, -4))
        .flatMap(row => row.extraBooks ?? []);
    const chatBooks = chats.map(chat => chat.messages[0]?.chat_metadata?.world_info);
    const names = [...new Set([primary, ...extra, ...chatBooks.flat()].filter(name => typeof name === 'string' && name.trim()))];
    if (names.length > 100) throw new Error('연결된 로어북이 100개를 넘습니다.');
    return { primary, extra, names };
}

export function validLorebook(book) {
    const entries = book?.raw?.entries;
    return typeof book?.name === 'string' && Boolean(book.name.trim()) &&
        entries && typeof entries === 'object' && !Array.isArray(entries) &&
        Object.keys(entries).length <= 10000 &&
        Object.entries(entries).every(([key, entry]) =>
            !['__proto__', 'constructor', 'prototype'].includes(key) &&
            entry && typeof entry.content === 'string' &&
            ['key', 'keysecondary'].every(field => entry[field] === undefined ||
                (Array.isArray(entry[field]) && entry[field].every(value => typeof value === 'string'))));
}

export async function collectLorebooks(character, worldInfo, avatar, chats, read, warnings) {
    const { primary, extra, names } = loreReferences(character, worldInfo, avatar, chats);
    const lorebooks = [];
    for (const name of names) {
        try {
            const raw = await read(name);
            if (!raw?.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
                // The card export already includes the primary lorebook when it is embedded.
                if (name === primary && !extra.includes(name) && !chats.some(chat =>
                    [chat.messages[0]?.chat_metadata?.world_info].flat().includes(name)) && character?.data?.character_book) continue;
                throw new Error('연결된 로어북을 읽지 못했습니다: ' + name);
            }
            const book = { name, raw, primary: name === primary, extra: extra.includes(name) };
            if (!validLorebook(book)) throw new Error('로어북 형식을 확인해 주세요: ' + name);
            lorebooks.push(book);
        } catch (error) {
            if (!warnings) throw error;
            warnings.push(`로어북 ‘${name}’: ${error.message}`);
        }
    }
    return lorebooks;
}

export function backupScope(value, chats) {
    if (value === undefined) return { chats, lorebooks: true, personas: true };
    if (!value || typeof value !== 'object' ||
        ['chats', 'lorebooks', 'personas'].some(key => typeof value[key] !== 'boolean') || value.chats !== chats) {
        throw new Error('백업 범위를 확인해 주세요.');
    }
    return { chats, lorebooks: value.lorebooks, personas: value.personas };
}

function pngCRC(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    return (crc ^ 0xffffffff) >>> 0;
}

// SillyTavern can embed an attached lorebook in an exported PNG.
export function withoutCardLore(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii = new TextDecoder();
    const encoder = new TextEncoder();
    const chunks = [bytes.subarray(0, 8)];
    let size = 8, offset = 8, valid = 0, malformed = false;
    for (; offset + 12 <= bytes.length;) {
        const length = view.getUint32(offset);
        const end = offset + length + 12;
        if (end > bytes.length) break;
        let chunk = bytes.subarray(offset, end);
        const type = ascii.decode(chunk.subarray(4, 8));
        if (type === 'tEXt') {
            const data = chunk.subarray(8, 8 + length), zero = data.indexOf(0);
            const key = ascii.decode(data.subarray(0, zero)).toLowerCase();
            if (key === 'chara' || key === 'ccv3') {
                let card;
                try {
                    const binary = atob(ascii.decode(data.subarray(zero + 1)).trim());
                    card = JSON.parse(ascii.decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
                    if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error();
                } catch {
                    // Keep the valid representation if the other card format's metadata is broken.
                    malformed = true;
                    offset = end;
                    continue;
                }
                valid++;
                let changed = false;
                for (const layer of [card, card.data]) {
                    if (!layer) continue;
                    if (Object.hasOwn(layer,'character_book')) {
                        delete layer.character_book;
                        changed = true;
                    }
                    if (layer.extensions && Object.hasOwn(layer.extensions,'world')) {
                        delete layer.extensions.world;
                        changed = true;
                    }
                }
                if (changed) {
                    const json = encoder.encode(JSON.stringify(card));
                    let binary = '';
                    for (let index = 0; index < json.length; index += 8192) binary += String.fromCharCode(...json.subarray(index, index + 8192));
                    const payload = encoder.encode(key + '\0' + btoa(binary));
                    chunk = new Uint8Array(payload.length + 12);
                    const chunkView = new DataView(chunk.buffer);
                    chunkView.setUint32(0, payload.length);
                    chunk.set(encoder.encode('tEXt'), 4);
                    chunk.set(payload, 8);
                    chunkView.setUint32(chunk.length - 4, pngCRC(chunk.subarray(4, chunk.length - 4)));
                }
            }
        }
        chunks.push(chunk);
        size += chunk.length;
        offset = end;
        if (type === 'IEND') break;
    }
    if (malformed && !valid) throw new Error('카드에서 로어북을 분리할 수 없습니다.');
    chunks.push(bytes.subarray(offset));
    const output = new Uint8Array(size + bytes.length - offset);
    let cursor = 0;
    for (const chunk of chunks) { output.set(chunk, cursor); cursor += chunk.length; }
    return output;
}
