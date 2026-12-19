import { collectLorebooks, validLorebook, withoutCardLore } from './lore-backup.mjs';
import { power_user } from '../../../power-user.js';
import { getContext } from '../../../extensions.js';
import { getRequestHeaders, saveSettingsDebounced, getCharacters } from '../../../../script.js';

const context = getContext();
const settings = context.extensionSettings.cardChatBackup ??= { enabled: false };
const extensionRoot = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
const filePicker = typeof window.showSaveFilePicker === 'function';
const format = 'cardcaptor-silly-backup';
const collectionFormat = 'cardcaptor-silly-collection';
let remoteInbox='',serverSnapshot=false,serverScopes=false,mobileReady=false,mobileTransfer=false;
const maxCollectionSize = 256 * 1024 * 1024;

async function request(path, data) {
    const headers = new Headers(getRequestHeaders());
    const multipart = data instanceof FormData;
    if (multipart) headers.delete('Content-Type');
    const response = await fetch('/api/' + path, {
        method: 'POST',
        headers,
        body: multipart ? data : JSON.stringify(data),
        cache: 'no-store',
    });
    if (!response.ok){
        const result=await response.json().catch(()=>null);
        throw new Error(typeof result?.error==='string'?result.error:path+' 요청 실패 ('+response.status+')');
    }
    return response;
}

function filename(value, suffix) {
    return typeof value === 'string' && value.endsWith(suffix) &&
        value.length > suffix.length && !/[\\/\u0000-\u001f]/.test(value);
}

async function connectedPersonas(avatar,chats){
    const chatKeys=new Set(chats.map(chat=>chat.messages[0]?.chat_metadata?.persona));
    const rows=[];
    for(const [key,name] of Object.entries(power_user.personas||{})){
        if(rows.length>=50)break;
        if(!/^[^\\/\x00-\x1f:<>|?*"]+\.(png|jpeg|jpg|webp)$/i.test(key)||key.length>260||typeof name!=='string')continue;
        const description=power_user.persona_descriptions?.[key];
        if(!chatKeys.has(key)&&!(Array.isArray(description?.connections)&&description.connections.some(link=>link?.type==='character'&&link.id===avatar)))continue;
        const response=await fetch('/User%20Avatars/'+encodeURIComponent(key),{cache:'no-store'});
        if(!response.ok&&response.status!==404)throw new Error('페르소나 사진을 읽지 못했습니다.');
        const blob=response.ok?await response.blob():null;
        const image=blob&&blob.size<=2097152?(await toDataURL(blob)).split(',')[1]:null;
        rows.push({key,name:name.slice(0,250),description:String(description?.description||'').slice(0,200000),image});
    }
    return rows;
}
async function snapshot(avatar,scope,strict=false) {
    const includeChats=scope.chats;
    if (!filename(avatar, '.png')) throw new Error('백업할 캐릭터를 선택해 주세요.');
    const character = await (await request('characters/get', { avatar_url: avatar })).json();
    let list=[];
    if(includeChats){
        list=await (await request('characters/chats',{avatar_url:avatar,simple:true})).json();
        if(list?.error===true&&character.chat_size===0)list=[];
        if(!Array.isArray(list))throw new Error('채팅 목록을 확인할 수 없습니다.');
    }
    const verifiedList=includeChats;
    const card = await (await request('characters/export', { avatar_url: avatar, format: 'png' })).blob();
    const png = await toDataURL(scope.lorebooks?card:new Blob([withoutCardLore(new Uint8Array(await card.arrayBuffer()))],{type:'image/png'}));
    if (!png.startsWith('data:image/png;base64,iVBORw0KGgo')) throw new Error('캐릭터 PNG를 읽지 못했습니다.');
    const chats = [];
    for (const row of verifiedList ? list : []) {
        if (!filename(row.file_name, '.jsonl')) throw new Error('채팅 파일 이름을 확인할 수 없습니다.');
        const messages = await (await request('chats/get', {
            avatar_url: avatar, file_name: row.file_name.slice(0, -6), ch_name: character.name,
        })).json();
        if (!Array.isArray(messages) || !messages.length) throw new Error(row.file_name + ' 내용을 확인할 수 없습니다.');
        chats.push({ name: row.file_name, messages });
    }
    chats.sort((a, b) => a.name.localeCompare(b.name));
    const warnings=[];
    const bundle={format,version:1,avatar,name:character.name,png,chats,verifiedList};
    if (includeChats && typeof character.chat === 'string') bundle.activeChat=character.chat;
    if(scope.lorebooks){
        const {world_info}=await import('../../../world-info.js');
        bundle.lorebooks=await collectLorebooks(character,world_info,avatar,chats,async name=>
            (await request('worldinfo/get',{name})).json(),strict?undefined:warnings);
    }
    if(scope.personas)bundle.personas=await connectedPersonas(avatar,chats).catch(error=>{
        if(strict)throw error;
        warnings.push(error.message);
        return [];
    });
    if(warnings.length)bundle.warnings=warnings;
    return bundle;

}

function toDataURL(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

function selectedAvatar() {
    const state = getContext();
    return state.characters[state.characterId]?.avatar;
}

function isLocalPage() {
    return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

async function localLink(route, body) {
    if (!isLocalPage()) throw new Error('서버 PC에서 실리태번을 localhost 주소로 열어 주세요.');
    if (!/^[a-f0-9]{48}$/.test(settings.linkCode || '')) throw new Error('카드캡쳐 실리 연결 코드를 먼저 입력해 주세요.');
    let response;
    try {
        response = await fetch('http://127.0.0.1:17653/' + route, {
            method: 'POST',
            headers: { 'X-Silly-Link': settings.linkCode, 'Content-Type': 'application/json' },
            body: body ?? '{}',
            signal: AbortSignal.timeout(120000),
        });
    } catch {
        throw new Error('카드캡쳐 실리를 실행하고 실리태번 백업 기능을 켜 주세요.');
    }
    if (response.status === 403) throw new Error('연결 코드를 다시 확인해 주세요.');
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || '카드캡쳐 실리 연결에 실패했습니다.');
    }
    return response;
}

async function enqueueOnServer(avatar,scope){
    const character=getContext().characters.find(row=>row?.avatar===avatar);
    const response=await request('plugins/cardcaptor-silly-inbox/enqueue/'+(scope.chats?'backup':'card'),{
        avatar,name:character?.name||avatar.slice(0,-4),activeChat:character?.chat,scope,
    });
    const result=await response.json();
    if(result.queued!==true)throw new Error('서버 저장을 확인하지 못했습니다.');
    return result;
}

async function sendToDesktop(content,includeChats){
    if(remoteInbox){
        const response=await request('plugins/cardcaptor-silly-inbox/send/'+(includeChats?'backup':'card'),JSON.parse(content));
        return response.json();
    }
    return (await localLink(includeChats?'backup':'import-card',content)).json();
}

async function closeChatForMove(avatar) {
    if (avatar !== selectedAvatar()) return;
    const { closeCurrentChat } = await import('../../../../script.js');
    if (typeof closeCurrentChat !== 'function' || !await closeCurrentChat() || avatar === selectedAvatar()) {
        throw new Error('삭제할 캐릭터와의 대화를 닫거나 다른 캐릭터로 전환한 뒤 다시 시도해 주세요.');
    }
}

async function confirmMove(rows, scope) {
    const name = rows.length === 1
        ? getContext().characters.find(character => character?.avatar === rows[0])?.name || rows[0]
        : null;
    const dialog = document.createElement('dialog');
    dialog.className = 'card-chat-backup';
    dialog.setAttribute('aria-labelledby', 'cc-backup-move-title');
    dialog.innerHTML = `
        <h3 id="cc-backup-move-title">실리태번 원본 삭제</h3>
        <p data-message></p>
        <div class="cc-backup-actions">
            <button type="button" class="menu_button cc-backup-button" data-cancel autofocus>취소</button>
            <button type="button" class="menu_button cc-backup-button" data-confirm>백업 후 삭제</button>
        </div>`;
    const target = name ? `‘${name}’` : `선택한 캐릭터 ${rows.length}명`;
    const removeItems = scope.chats ? '카드와 채팅을' : '카드를';
    const retainedChats = scope.chats ? '' : ' 채팅 파일은 실리태번에 남습니다.';
    const embeddedLore = scope.lorebooks ? '' : ' 카드에 내장된 로어북은 백업에서 제외되며 원본 카드와 함께 삭제됩니다.';
    dialog.querySelector('[data-message]').textContent =
        `${target}의 ${removeItems} 실리태번에서 삭제할까요? 백업 저장을 확인한 뒤 삭제하며, 삭제한 원본은 되돌릴 수 없습니다.${retainedChats}${embeddedLore}`;
    document.body.append(dialog);
    try {
        return await new Promise(resolve => {
            dialog.addEventListener('close', () => resolve(dialog.returnValue === 'move'), { once: true });
            dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
            dialog.querySelector('[data-confirm]').onclick = () => dialog.close('move');
            dialog.showModal();
        });
    } finally {
        dialog.remove();
    }
}

async function removeBackedUpCharacter(avatar, scope, saved) {
    if (JSON.stringify(await snapshot(avatar, scope, true)) !== saved || avatar === selectedAvatar()) {
        throw new Error('원본 또는 선택 상태가 바뀌어 삭제하지 않았습니다.');
    }
    const { chats } = JSON.parse(saved);
    let deletedChats = 0;
    try {
        for (const chat of chats) {
            await request('chats/delete', { avatar_url: avatar, chatfile: chat.name });
            deletedChats++;
        }
        await request('characters/delete', { avatar_url: avatar, delete_chats: false });
    } catch (error) {
        throw new Error(`원본 삭제 중 오류 · 삭제된 채팅 ${deletedChats}/${chats.length}개 · ${error.message}`);
    }
}

function validateBundle(bundle) {
    if (bundle?.format !== format || bundle.version !== 1 || !filename(bundle.avatar, '.png') ||
        typeof bundle.png !== 'string' || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(bundle.png) ||
        !Array.isArray(bundle.chats)) throw new Error('지원하는 백업 파일이 아닙니다.');
    if (bundle.lorebooks !== undefined && (!Array.isArray(bundle.lorebooks) || bundle.lorebooks.length > 100 ||
        bundle.lorebooks.some(book => !validLorebook(book)))) throw new Error('로어북 백업 형식이 올바르지 않습니다.');
    const names = new Set();
    for (const chat of bundle.chats) {
        if (!filename(chat?.name, '.jsonl') || names.has(chat.name.toLowerCase()) ||
            !Array.isArray(chat.messages) || !chat.messages.length ||
            !chat.messages.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry))) {
            throw new Error('백업의 채팅 형식이 올바르지 않습니다.');
        }
        names.add(chat.name.toLowerCase());
    }
}

function canonicalLore(value) {
    if (Array.isArray(value)) return value.map(canonicalLore);
    if (value && typeof value === 'object') return Object.fromEntries(
        Object.keys(value).sort().map(key => [key, canonicalLore(value[key])]),
    );
    return value;
}

const restoredLorebooks = new Map();
async function importLorebook(book) {
    const worldModule = await import('../../../world-info.js');
    await worldModule.updateWorldInfoList();
    const knownNames = Array.isArray(worldModule.world_names) ? worldModule.world_names : [];
        const content = JSON.stringify(canonicalLore(book.raw));
        const candidates = [...new Set([restoredLorebooks.get(content), ...knownNames].filter(Boolean))];
        let restoredName;
        for (const candidate of candidates) {
            try {
                const existing = await (await request('worldinfo/get', { name: candidate })).json();
                if (existing?.entries && JSON.stringify(canonicalLore(existing)) === content) {
                    restoredName = candidate;
                    break;
                }
            } catch {
                // A removed or unreadable candidate cannot be reused.
            }
        }
        if (!restoredName) {
            const form = new FormData();
            const name = book.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 90) || 'Lorebook';
            const used = new Set(knownNames.map(value => value.toLocaleLowerCase()));
            let filename = name, index = 2;
            while (used.has(filename.toLocaleLowerCase())) filename = `${name} (${index++})`;
            form.append('avatar', new Blob([JSON.stringify(book.raw)], { type: 'application/json' }), `${filename}.json`);
            const result = await (await request('worldinfo/import', form)).json();
            if (!result.name) throw new Error('로어북을 복원하지 못했습니다: ' + book.name);
            restoredName = result.name;
        }
        restoredLorebooks.set(content, restoredName);
        await worldModule.updateWorldInfoList();
        return restoredName;
}
async function restoreLorebooks(bundle, avatar) {
    const renamed = new Map(), extra = [];
    if (!bundle.lorebooks?.length) return renamed;
    const { world_info, updateWorldInfoList } = await import('../../../world-info.js');
    for (const book of bundle.lorebooks) {
        const restoredName = await importLorebook(book);
        renamed.set(book.name, restoredName);
        if (book.extra && !extra.includes(restoredName)) extra.push(restoredName);
        if (book.primary) {
            await request('characters/merge-attributes', { avatar, data: { extensions: { world: restoredName } } });
        }
    }
    if (extra.length) {
        world_info.charLore ??= [];
        world_info.charLore.push({ name: avatar.slice(0, -4), extraBooks: extra });
        saveSettingsDebounced();
    }
    await updateWorldInfoList();
    return renamed;
}

async function personaPixels(blob) {
    const image = await createImageBitmap(blob);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 32;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, 32, 32);
        return context.getImageData(0, 0, 32, 32).data;
    } finally { image.close(); }
}

async function restorePersonas(bundle, avatar) {
    const renamed = new Map();
    if (!bundle.personas?.length) return renamed;
    power_user.personas ??= {};
    power_user.persona_descriptions ??= {};
    const blank = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIYQAAAAASUVORK5CYII=';
    for (const person of bundle.personas) {
        const blob = await (await fetch('data:image/png;base64,' + (person.image || blank))).blob();
        const targetImage = new Uint8Array(await blob.arrayBuffer());
        let targetPixels;
        const identity = JSON.stringify([person.key, person.name, person.description || '', person.image || '']);
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))))
            .map(byte => byte.toString(16).padStart(2, '0')).join('');
        let key;
        for (const [candidate, name] of Object.entries(power_user.personas)) {
            if (name !== person.name || (power_user.persona_descriptions[candidate]?.description || '') !== (person.description || '')) continue;
            if (power_user.persona_descriptions[candidate]?.cardcaptorSource === digest) {
                key = candidate;
                break;
            }
            const response = await fetch('/User%20Avatars/' + encodeURIComponent(candidate), { cache: 'no-store' });
            if (!response.ok) continue;
            const existingBlob = await response.blob();
            const existingImage = new Uint8Array(await existingBlob.arrayBuffer());
            let same = existingImage.length === targetImage.length && existingImage.every((byte, index) => byte === targetImage[index]);
            if (!same) {
                targetPixels ??= await personaPixels(blob);
                const pixels = await personaPixels(existingBlob);
                const difference = pixels.reduce((sum, value, index) => sum + Math.abs(value - targetPixels[index]), 0);
                same = difference / pixels.length <= 3;
            }
            if (same) {
                key = candidate;
                break;
            }
        }
        if (!key) {
            key = 'cc-' + (globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)) + '.png';
            const form = new FormData();
            form.append('avatar', blob, key);
            form.append('overwrite_name', key);
            await request('avatars/upload', form);
            power_user.personas[key] = person.name;
            power_user.persona_descriptions[key] = { description: person.description, position: 0, connections: [] };
        }
        const details = power_user.persona_descriptions[key] ??= { description: person.description, position: 0 };
        details.cardcaptorSource = digest;
        details.connections ??= [];
        if (!details.connections.some(link => link?.type === 'character' && link.id === avatar)) {
            details.connections.push({ type: 'character', id: avatar });
        }
        renamed.set(person.key, key);
        saveSettingsDebounced();
    }
    return renamed;
}

function restoreChatLinks(messages, renamed, personas) {
    const header = messages[0];
    const metadata = header?.chat_metadata;
    if (!metadata || (!renamed.size && !personas.size)) return messages;
    const next = { ...metadata };
    const world = metadata.world_info;
    const remap = name => renamed.get(name) ?? name;
    if (typeof world === 'string' || Array.isArray(world)) next.world_info = Array.isArray(world) ? world.map(remap) : remap(world);
    if (personas.has(next.persona)) next.persona = personas.get(next.persona);
    return [{ ...header, chat_metadata: next }, ...messages.slice(1)];
}

async function restoreBundle(bundle,status,{ask=true,refresh=true}={}){
    validateBundle(bundle);
    if (ask && !window.confirm(String(bundle.name) + ' 카드와 채팅 ' + bundle.chats.length + '개를 새 캐릭터로 복원할까요?')) return;
    const form = new FormData();
    form.append('avatar', await (await fetch(bundle.png)).blob(), bundle.avatar);
    form.append('file_type', 'png');
    const result = await (await request('characters/import', form)).json();
    const avatar = typeof result?.file_name === 'string' ? result.file_name + '.png' : '';
    if (result?.error || !filename(avatar, '.png')) {
        throw new Error('캐릭터 가져오기에 실패했습니다.');
    }
    let completed = 0;
    try {
        const renamed = await restoreLorebooks(bundle, avatar);
        const personas = await restorePersonas(bundle, avatar);
        for (const chat of bundle.chats) {
            await request('chats/save', {
                avatar_url: avatar,
                ch_name: bundle.name,
                file_name: chat.name.slice(0, -6),
                chat: restoreChatLinks(chat.messages, renamed, personas),
            });
            completed++;
        }
        if (bundle.chats.length) {
            const active = typeof bundle.activeChat === 'string' ? bundle.activeChat.replace(/\.jsonl$/i, '') : '';
            const saved = bundle.chats.find(chat => chat.name.slice(0, -6) === active);
            const timestamp = chat => {
                for (let i=chat.messages.length-1;i>=0;i--) {
                    const value=chat.messages[i]?.send_date;
                    const date=typeof value==='number'?value:Date.parse(value);
                    if (Number.isFinite(date)) return date;
                }
                return 0;
            };
            const latest = saved || bundle.chats.reduce((best, chat) => timestamp(chat)>timestamp(best)?chat:best);
            await request('characters/merge-attributes', { avatar, chat: latest.name.slice(0, -6) });
        }
    } catch (error) {
        throw new Error(avatar + '에 채팅 ' + completed + '/' + bundle.chats.length +
            '개까지 복원했습니다. 백업 파일은 보관해 주세요. ' + error.message);
    }
    if(refresh)await getCharacters().catch(()=>{});
    status.textContent = '가져오기 완료 · ' + avatar + ' · 채팅 ' + completed + '개';
    return true;
}

async function restore(file,status,ask=true){
    if(file.size>maxCollectionSize)throw new Error('한 파일은 256MB까지 복원할 수 있습니다.');
    const data=JSON.parse(await file.text());
    if(data?.format!==collectionFormat)return restoreBundle(data,status,{ask});
    if(data.version!==1||typeof data.includeChats!=='boolean'||!Array.isArray(data.bundles)||!data.bundles.length||data.bundles.length>10000)
        throw new Error('묶음 백업 형식이 올바르지 않습니다.');
    for(const bundle of data.bundles){
        validateBundle(bundle);
        if(!data.includeChats&&bundle.chats.length)throw new Error('카드 전용 묶음에 채팅이 있습니다.');
    }
    if(ask&&!window.confirm('캐릭터 '+data.bundles.length+'개를 실리태번에 새로 복원할까요?'))return;
    let completed=0;
    const failures=[];
    for(const bundle of data.bundles){
        status.textContent='복원 중 '+(completed+failures.length+1)+'/'+data.bundles.length+' · '+bundle.name;
        try{await restoreBundle(bundle,status,{ask:false,refresh:false});completed++;}
        catch(error){failures.push(bundle.name+' · '+error.message);}
    }
    await getCharacters().catch(()=>{});
    status.textContent='복원 '+completed+'개 · 실패 '+failures.length+'개'+(failures.length?' · '+failures.slice(0,3).join(' / '):'');
}

async function writeBackupFile(handle, blob, filename, verify) {
    if (!handle) {
        const url = URL.createObjectURL(blob), link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
        return;
    }
    const writer = await handle.createWritable();
    try {
        await writer.write(blob);
        await writer.close();
    } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
    }
    if (verify) {
        const saved = await handle.getFile();
        if (saved.size !== blob.size) throw new Error('저장한 파일을 확인하지 못했습니다. 원본이 보존되었습니다.');
        for (let offset = 0; offset < blob.size; offset += 1048576) {
            const end = offset + 1048576;
            const [original, copy] = await Promise.all([blob.slice(offset,end).arrayBuffer(),saved.slice(offset,end).arrayBuffer()]);
            const right = new Uint8Array(copy);
            if (!new Uint8Array(original).every((byte,index)=>byte===right[index])) {
                throw new Error('저장한 파일의 내용이 일치하지 않습니다. 원본이 보존되었습니다.');
            }
        }
    }
}

async function runBackup(rows, scope, destination, remove, status) {
    if(!rows.length)throw new Error('백업할 캐릭터를 선택해 주세요.');
    const asFile=destination==='file';
    const toMobile=destination==='mobile';
    if(toMobile&&remove)throw new Error('모바일 대기함에 보낼 때는 실리태번 원본을 보존합니다.');
    if(remove&&asFile&&!filePicker)
        throw new Error('이 브라우저에서 백업 후 삭제는 앱으로 보낼 때 사용할 수 있습니다.');
    const filename=(rows.length===1?rows[0].slice(0,-4):'CardcaptorSilly')+'-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sillybackup.json';
    const handle=asFile&&filePicker?await window.showSaveFilePicker({
        suggestedName:filename,types:[{description:'캐릭터 백업',accept:{'application/json':['.json']}}],
    }):null;
    if(remove&&!await confirmMove(rows,scope)){status.textContent='백업 후 삭제를 취소했습니다.';return;}
    const failures=[],warnings=[],parts=[],savedForRemoval=[];
    let completed=0,deleted=0,queued=0,size=0;
    const collection=asFile&&rows.length>1;
    if(collection){
        const header=JSON.stringify({format:collectionFormat,version:1,includeChats:scope.chats}).slice(0,-1)+',"bundles":[';
        parts.push(header);
        size=header.length+2;
    }
    async function removeSource(avatar, content){
        try{await removeBackedUpCharacter(avatar,scope,content);deleted++;}
        catch(error){failures.push(avatar+' · 백업 저장 완료 · '+error.message);}
    }
    for(const [index,avatar] of rows.entries()){
        status.textContent=`백업 중 ${index+1}/${rows.length} · ${avatar}`;
        try{
            if(toMobile){
                const character=getContext().characters.find(row=>row?.avatar===avatar);
                const queuedItem=await (await request('plugins/cardcaptor-silly-inbox/mobile/enqueue',{
                    avatar,name:character?.name||avatar.slice(0,-4),activeChat:character?.chat,scope,
                })).json();
                if(!queuedItem.queued)throw new Error('모바일 대기함에 저장하지 못했습니다.');
                for(const note of queuedItem.warnings||[])warnings.push(avatar+' · '+note);
                completed++;queued++;continue;
            }
            if(!asFile&&serverSnapshot&&!remove&&(serverScopes||(scope.lorebooks&&scope.personas))){
                const result=await enqueueOnServer(avatar,scope);
                for(const note of result.warnings||[])warnings.push(avatar+' · '+note);
                completed++;queued++;continue;
            }
            if(remove)await closeChatForMove(avatar);
            const bundle=await snapshot(avatar,scope,remove);
            if(remove)validateBundle(bundle);
            const content=JSON.stringify(bundle);
            for(const note of bundle.warnings||[])warnings.push(avatar+' · '+note);
            if(asFile){
                const part=new Blob([(collection&&completed?',':'')+content]);
                if(size+part.size>maxCollectionSize)throw Object.assign(new Error('파일이 256MB를 넘습니다. 나누어 백업해 주세요.'),{tooLarge:true});
                size+=part.size;parts.push(part);
                if(remove)savedForRemoval.push({avatar,content});
            }else{
                const result=await sendToDesktop(content,scope.chats);
                if(result.saved!==true)throw new Error('앱 저장을 확인하지 못했습니다.');
                if(result.queued)queued++;
            }
            completed++;
            if(remove&&!asFile)await removeSource(avatar,content);
        }catch(error){
            if(error.tooLarge)throw error;
            failures.push(avatar+' · '+error.message);
        }
    }
    if(asFile&&completed){
        if(collection)parts.push(']}');
        await writeBackupFile(handle,new Blob(parts,{type:'application/json'}),filename,remove);
        for(const {avatar,content} of savedForRemoval)await removeSource(avatar,content);
    }
    if(deleted)await getCharacters().catch(()=>{});
    const action=asFile&&!handle?'다운로드 요청':'백업';
    status.textContent=`${action} ${completed}개`+(queued?` · 앱 가져오기 대기 ${queued}개`:'')+
        (remove?` · 원본 삭제 ${deleted}개`:'')+(failures.length?` · 실패 ${failures.length}건`:'')+
        (warnings.length?` · 첨부 확인 ${warnings.length}건`:'')+
        (failures.length||warnings.length?'\n'+[...failures,...warnings].join('\n'):'');
}

if (extensionRoot) {
    const panel = document.createElement('div');
    panel.className = 'extension_container card-chat-backup-settings';
    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>카드캡쳐실리 백업•복원</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content" style="display: none;">
                <label class="cc-backup-check"><input type="checkbox" data-enable> 기능 활성화</label>
                <label class="cc-backup-check" data-link-label hidden>카드캡쳐 실리 연결 코드 <input type="password" autocomplete="off" data-link-code></label>
                <label data-inbox-label hidden>앱에 연결할 원격 받는 폴더 <input data-inbox-path readonly></label><small data-inbox-state></small>
                <div data-mobile-settings hidden>
                    <label>모바일 브리지 주소 <input readonly data-mobile-address></label>
                    <label>모바일 페어링 토큰 <input readonly type="password" data-mobile-token autocomplete="off"></label>
                    <div class="cc-backup-actions">
                        <button type="button" class="menu_button cc-backup-button" data-mobile-pair>토큰 보기 / 발급</button>
                        <button type="button" class="menu_button cc-backup-button" data-mobile-copy disabled>토큰 복사</button>
                        <button type="button" class="menu_button cc-backup-button" data-mobile-rotate>토큰 재발급</button>
                    </div>
                    <small data-mobile-state role="status"></small>
                </div>
                <button type="button" class="menu_button cc-backup-button" data-open hidden>백업·복원 열기</button>
            </div>
        </div>
    `;
    extensionRoot.append(panel);
    const modal = document.createElement('dialog');
    modal.className = 'card-chat-backup cc-backup-workspace';
    modal.setAttribute('aria-labelledby', 'cc-backup-title');
    modal.innerHTML = `
        <header class="cc-workspace-header">
            <h3 id="cc-backup-title">캐릭터 백업·복원</h3>
            <button type="button" class="menu_button cc-backup-button" data-close aria-label="닫기">×</button>
        </header>
        <nav class="cc-backup-tabs" aria-label="작업 종류">
            <button type="button" data-tab="backup" aria-pressed="true">백업</button>
            <button type="button" data-tab="restore" aria-pressed="false">복원</button>
        </nav>
        <fieldset data-controls aria-label="백업·복원 작업">
            <section class="cc-backup-layout" data-pane="backup">
                <section class="cc-workspace-card cc-character-picker" aria-labelledby="cc-characters">
                    <div class="cc-picker-heading"><h4 id="cc-characters">캐릭터</h4><span data-count aria-live="polite">0명 선택</span></div>
                    <input type="search" data-search placeholder="이름 또는 파일명 검색" aria-label="캐릭터 검색">
                    <div class="cc-picker-actions">
                        <button type="button" class="menu_button cc-backup-button" data-current>현재 캐릭터</button>
                        <button type="button" class="menu_button cc-backup-button" data-all>전체 선택</button>
                        <button type="button" class="menu_button cc-backup-button" data-clear>선택 해제</button>
                        <button type="button" class="menu_button cc-backup-button" data-list title="목록 갱신" aria-label="목록 갱신">↻</button>
                    </div>
                    <div class="cc-bulk-characters" data-characters></div>
                    <p data-empty hidden>검색 결과가 없습니다.</p>
                </section>
                <div class="cc-backup-options">
                    <section class="cc-workspace-card" aria-labelledby="cc-scope">
                        <h4 id="cc-scope">백업 범위</h4>
                        <div class="cc-range-presets">
                            <button type="button" class="menu_button cc-backup-button" data-card-only>캐릭터만</button>
                            <button type="button" class="menu_button cc-backup-button" data-full-scope>모두 포함</button>
                        </div>
                        <ul class="cc-range-list">
                            <li><label class="cc-range-option"><input type="checkbox" checked disabled><span>캐릭터 카드</span></label></li>
                            <li><label class="cc-range-option"><input type="checkbox" data-scope="chats"><span>채팅</span></label></li>
                            <li><label class="cc-range-option"><input type="checkbox" data-scope="lorebooks"><span>로어북</span></label></li>
                            <li><label class="cc-range-option"><input type="checkbox" data-scope="personas"><span>페르소나</span></label></li>
                        </ul>
                    </section>
                    <section class="cc-workspace-card" aria-labelledby="cc-destination">
                        <h4 id="cc-destination">저장 위치</h4>
                        <select data-destination aria-label="저장 위치">
                            <option value="file">백업 파일</option><option value="app">PC 카드캡쳐 실리로 보내기</option><option value="mobile" disabled>모바일 앱 대기함으로 보내기</option>
                        </select>
                        <label class="cc-backup-check"><input type="checkbox" data-remove> 백업 후 실리태번 원본 삭제</label>
                        <small data-hint></small>
                    </section>
                </div>
                <div class="cc-primary-row"><button type="button" class="menu_button cc-backup-button cc-primary" data-start>백업 시작</button></div>
            </section>
            <section class="cc-workspace-card cc-restore-card" data-pane="restore" hidden>
                <h4>백업 파일 복원</h4>
                <button type="button" class="menu_button cc-backup-button cc-primary" data-restore>백업 파일 선택</button>
                <input type="file" accept=".json,application/json" data-file hidden>
                <button type="button" class="menu_button cc-backup-button" data-mobile-restore hidden>모바일 복원 요청 가져오기</button>
            </section>
        </fieldset>
        <p role="status" data-status></p>
    `;
    document.body.append(modal);
    const find = selector => modal.querySelector(selector);
    const enable = panel.querySelector('[data-enable]');
    const open = panel.querySelector('[data-open]');
    const code = panel.querySelector('[data-link-code]');
    const codeLabel = panel.querySelector('[data-link-label]');
    code.value = settings.linkCode || '';
    code.oninput = () => {
        settings.linkCode = code.value.trim();
        saveSettingsDebounced();
        sync();
    };
    const controls=find('[data-controls]'),remove=find('[data-remove]'),status=find('[data-status]'),input=find('[data-file]');
    const destination=find('[data-destination]'),search=find('[data-search]'),start=find('[data-start]');
    const checks=[...modal.querySelectorAll('[data-scope]')],selected=new Set();
    let listed=[],busy=false,polling=false;
    const characters=()=>getContext().characters.filter(row=>row&&filename(row.avatar,'.png'));
    const scope=()=>Object.fromEntries(checks.map(check=>[check.dataset.scope,check.checked]));
    function showTab(tab){
        for(const button of modal.querySelectorAll('[data-tab]')){
            button.setAttribute('aria-pressed',String(button.dataset.tab===tab));
        }
        for(const pane of modal.querySelectorAll('[data-pane]'))pane.hidden=pane.dataset.pane!==tab;
    }
    const menu = document.createElement('div');
    menu.className = 'extension_menu_item interactable';
    menu.tabIndex = 0;
    menu.setAttribute('role', 'button');
    menu.innerHTML = '<i class="fa-solid fa-box-archive" aria-hidden="true"></i><span>카드캡쳐실리 백업•복원</span>';
    menu.onclick = () => show();
    menu.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            show();
        }
    };
    function show(avatar = selectedAvatar()) {
        if (!settings.enabled || busy) return;
        if (avatar) { selected.clear(); selected.add(avatar); }
        remove.checked = false;
        search.value = '';
        list();
        status.textContent = '';
        showTab('backup');
        if (!modal.open) modal.showModal();
        void detectInbox();
    }
    open.onclick = () => show();
    find('[data-close]').onclick = () => {if(!busy)modal.close();};
    modal.addEventListener('cancel',event=>{if(busy)event.preventDefault();});
    for(const button of modal.querySelectorAll('[data-tab]'))button.onclick=()=>{if(!busy)showTab(button.dataset.tab);};
    function syncEntryPoints() {
        const host = document.querySelector('#extensionsMenu');
        if (settings.enabled && host && menu.parentNode !== host) host.append(menu);
        if (!settings.enabled) menu.remove();

        const nativeDelete = document.getElementById('delete_button');
        const existing = document.getElementById('cc-backup-character-icon');
        if (!settings.enabled || !nativeDelete) {
            existing?.remove();
            return;
        }
        const icon = existing || document.createElement('button');
        icon.id = 'cc-backup-character-icon';
        icon.type = 'button';
        icon.className = 'menu_button cc-backup-card-icon fa-solid fa-box-archive';
        icon.title = '이 캐릭터 백업';
        icon.setAttribute('aria-label', icon.title);
        icon.hidden = nativeDelete.hidden || nativeDelete.style.display === 'none';
        icon.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
            const avatar = selectedAvatar();
            if (avatar) show(avatar);
            else show();
        };
        if (icon.previousElementSibling !== nativeDelete) {
            nativeDelete.after(icon);
        }
    }

    function syncSelection(){
        find('[data-count]').textContent=`${selected.size}/${listed.length}명 선택`;
        find('[data-current]').disabled=!listed.some(row=>row.avatar===selectedAvatar());
        find('[data-all]').disabled=!listed.length||selected.size===listed.length;
        find('[data-clear]').disabled=!selected.size;
        start.disabled=!selected.size;
        start.textContent=selected.size?`${selected.size}명 백업`:'백업 시작';
        remove.disabled=!selected.size||destination.value==='mobile'||(destination.value==='file'&&!filePicker);
        if(remove.disabled)remove.checked=false;
        find('[data-hint]').textContent = destination.value==='file'&&!filePicker?'이 브라우저에서 백업 후 삭제는 앱으로 보낼 때 사용할 수 있습니다.':
            destination.value==='mobile'?'모바일 앱의 채팅백업에서 가져올 수 있도록 대기함에 보냅니다.':
            destination.value==='app'&&remoteInbox?'서버에 저장하고 PC 카드캡쳐 실리에서 가져옵니다.':'';
    }
    function renderList(){
        const query=search.value.trim().toLocaleLowerCase();
        const matches=listed.filter(character=>(character.name+' '+character.avatar).toLocaleLowerCase().includes(query));
        find('[data-characters]').replaceChildren(...matches.map(character=>{
            const label=document.createElement('label'),check=document.createElement('input');
            check.type='checkbox';check.checked=selected.has(character.avatar);
            check.onchange=()=>{
                if(check.checked)selected.add(character.avatar);else selected.delete(character.avatar);
                syncSelection();
            };
            const image=document.createElement('img');image.alt='';image.loading='lazy';
            image.src='/thumbnail?type=avatar&file='+encodeURIComponent(character.avatar);
            const name=document.createElement('span');name.textContent=character.name;name.title=character.avatar;
            label.append(check,image,name);return label;
        }));
        find('[data-empty]').hidden=!!matches.length;
        syncSelection();
    }
    function list(){
        listed=characters();
        const available=new Set(listed.map(row=>row.avatar));
        for(const avatar of selected)if(!available.has(avatar))selected.delete(avatar);
        renderList();
    }
    function sync(){
        open.hidden=!settings.enabled;
        syncEntryPoints();
        codeLabel.hidden=!settings.enabled||!isLocalPage();
        const localReady=isLocalPage()&&/^[a-f0-9]{48}$/.test(settings.linkCode||'');
        const appReady=localReady||Boolean(remoteInbox);
        destination.querySelector('[value=app]').disabled=!appReady;
        destination.querySelector('[value=mobile]').disabled=!mobileReady;
        find('[data-mobile-restore]').hidden=!mobileReady;
        if(destination.selectedOptions[0]?.disabled)destination.value='file';
        if(appReady&&!destination.dataset.changed)destination.value='app';
        panel.querySelector('[data-mobile-settings]').hidden=!settings.enabled;
        syncSelection();
    }
    enable.checked=settings.enabled===true;
    enable.addEventListener('change',()=>{
        settings.enabled=enable.checked;
        saveSettingsDebounced();
        sync();
        if(settings.enabled)void detectInbox();
    });
    async function run(operation){
        if(!settings.enabled||busy||polling)return;
        busy=controls.disabled=enable.disabled=true;
        find('[data-close]').disabled=true;
        status.textContent='';
        try{await operation();}
        catch(error){if(error.name!=='AbortError')status.textContent=error.message||'작업에 실패했습니다.';}
        finally{
            busy=controls.disabled=enable.disabled=false;
            find('[data-close]').disabled=false;
            syncSelection();
        }
    }
    destination.onchange=()=>{destination.dataset.changed='yes';syncSelection();};
    async function detectInbox(){
        if(!settings.enabled)return;
        let data,connectionError='';
        try{data=await (await request('plugins/cardcaptor-silly-inbox/status',{})).json();}
        catch(error){connectionError=error.message;}
        if(!settings.enabled)return;
        remoteInbox=typeof data?.path==='string'?data.path:'';
        serverSnapshot=Boolean(remoteInbox&&data.serverSnapshot);
        serverScopes=Boolean(data?.backupScope);
        mobileReady=data?.mobileProtocol===1&&data.mobileAvailable===true&&data.mobilePaired===true;
        mobileTransfer=mobileReady&&data?.mobileTransfer===true;
        const address=panel.querySelector('[data-mobile-address]');
        address.value=Array.isArray(data?.mobileAddresses)?data.mobileAddresses.join(' / '):'';
        for(const key of ['pair','rotate'])panel.querySelector('[data-mobile-'+key+']').disabled=data?.mobileAvailable!==true;
        panel.querySelector('[data-mobile-state]').textContent=data?.mobileError||(mobileReady?'모바일 페어링 등록됨':
            data?.mobileAvailable?'토큰을 발급한 뒤 앱에 넣어 주세요.':'모바일 연동에는 0.2.16 서버 플러그인이 필요합니다.');
        panel.querySelector('[data-inbox-state]').textContent=remoteInbox?('서버 연결됨 · 대기 '+(data.pending??'확인 불가')+'개'):(connectionError||'원격 플러그인에 연결하지 못했습니다.');
        panel.querySelector('[data-inbox-label]').hidden=!remoteInbox;
        panel.querySelector('[data-inbox-path]').value=remoteInbox;
        sync();
        if(mobileTransfer)void receiveAutomatically();
    }
    async function mobilePair(rotate){
        if(rotate&&!window.confirm('토큰을 새로 발급할까요? 연결된 앱에 새 토큰을 넣어야 합니다.'))return;
        const out=panel.querySelector('[data-mobile-state]');
        try{
            const data=await (await request('plugins/cardcaptor-silly-inbox/mobile/pair',{rotate})).json();
            const input=panel.querySelector('[data-mobile-token]');
            input.type='text';
            input.value=data.token;
            panel.querySelector('[data-mobile-copy]').disabled=false;
            await detectInbox();
        }catch(error){out.textContent=error.message;}
    }
    panel.querySelector('[data-mobile-pair]').onclick=()=>void mobilePair(false);
    panel.querySelector('[data-mobile-rotate]').onclick=()=>void mobilePair(true);
    panel.querySelector('[data-mobile-copy]').onclick=async()=>{
        const input=panel.querySelector('[data-mobile-token]');
        try{await navigator.clipboard.writeText(input.value);}
        catch{input.focus();input.select();}
    };
    find('[data-mobile-restore]').onclick=()=>run(async()=>{
        const endpoint='plugins/cardcaptor-silly-inbox/mobile/';
        const {ids}=await (await request(endpoint+'restore-list',{})).json();
        if(!ids.length){status.textContent='대기 중인 모바일 복원 요청이 없습니다.';return;}
        let done=0;
        for(const id of ids){
            const {bundle}=await (await request(endpoint+'restore-read',{id})).json();
            validateBundle(bundle);
            if(!window.confirm(String(bundle.name)+' 카드와 채팅 '+bundle.chats.length+'개를 새 캐릭터로 복원할까요?'))break;
            const {claim}=await (await request(endpoint+'restore-claim',{id})).json();
            try{await restoreBundle(bundle,status,{ask:false});}
            catch(error){throw new Error(error.message+' 복원 요청 원본은 서버에 남겨 두었습니다.');}
            try{await request(endpoint+'restore-ack',{id,claim});}
            catch{throw new Error('복원은 완료했지만 요청을 처리 완료로 표시하지 못했습니다. 다시 복원하기 전에 캐릭터 목록을 확인해 주세요.');}
            done++;
        }
        if(done)status.textContent='모바일 백업 '+done+'건 복원 완료';
        list();
    });
    const setScope=all=>{for(const check of checks)check.checked=all;syncSelection();};
    for(const check of checks)check.onchange=syncSelection;
    find('[data-card-only]').onclick=()=>setScope(false);
    find('[data-full-scope]').onclick=()=>setScope(true);
    search.oninput=renderList;
    find('[data-list]').onclick=()=>run(async()=>{await getCharacters();list();});
    find('[data-all]').onclick=()=>{for(const character of listed)selected.add(character.avatar);renderList();};
    find('[data-clear]').onclick=()=>{selected.clear();renderList();};
    find('[data-current]').onclick=()=>{const avatar=selectedAvatar();if(avatar){selected.clear();selected.add(avatar);renderList();}};
    start.onclick=()=>run(async()=>{
        await runBackup([...selected],scope(),destination.value,remove.checked,status);
        list();
    });
    async function applyIncomingTransfer(kind,payload){
        let ok=false,message='';
        try{
            if(kind==='lore'){
                if(typeof payload?.name!=='string'||!payload.raw?.entries)throw new Error('로어북 데이터가 올바르지 않습니다.');
                const name=await importLorebook(payload);
                status.textContent='로어북 가져오기 완료 · '+name;
                message=status.textContent;
            }else if(kind==='card'||kind==='backup'){
                await restore(new Blob([JSON.stringify(payload)]),status,false);
                message=status.textContent;
            }else throw new Error('지원하지 않는 전송 항목입니다.');
            ok=true;
            list();
        }catch(error){message=String(error.message||error).slice(0,300);status.textContent=message;}
        return {ok,message};
    }
    async function receiveAutomatically(){
        const canDesktop=isLocalPage()&&Boolean(settings.linkCode);
        const canMobile=mobileTransfer;
        if(polling||busy||!settings.enabled||(!canDesktop&&!canMobile))return;
        polling=true;
        enable.disabled=true;
        let receivedMore=false;
        try{
            if(canDesktop){
                try{
                    const response=await localLink('poll');
                    if(response.status!==204){
                        const {receipt,kind,payload}=await response.json();
                        if(!/^[a-f0-9-]{36}$/i.test(receipt))throw new Error('전송 확인 번호가 올바르지 않습니다.');
                        const {ok,message}=await applyIncomingTransfer(kind,payload);
                        await localLink('sent/'+receipt,JSON.stringify({ok,message}));
                        if(ok)receivedMore=true;
                    }
                }catch{
                    // The desktop app can be closed between polls.
                }
            }
            if(canMobile&&!receivedMore){
                try{
                    const data=await (await request('plugins/cardcaptor-silly-inbox/mobile/poll',{})).json();
                    if(!data?.empty&&data?.receipt){
                        if(!/^[a-f0-9-]{36}$/i.test(data.receipt))throw new Error('전송 확인 번호가 올바르지 않습니다.');
                        const {ok,message}=await applyIncomingTransfer(data.kind,data.payload);
                        await request('plugins/cardcaptor-silly-inbox/mobile/sent',{receipt:data.receipt,id:data.id,ok,message});
                        if(globalThis.toastr){
                            if(ok)globalThis.toastr.success(message||'모바일에서 항목을 받았습니다.');
                            else globalThis.toastr.error(message||'모바일 전송을 받지 못했습니다.');
                        }
                        if(ok)receivedMore=true;
                    }
                }catch{
                    // Ignore transient server poll errors.
                }
            }
        }finally{
            polling=false;
            if(!busy)enable.disabled=false;
            if(receivedMore)setTimeout(()=>void receiveAutomatically(),300);
        }
    }
    setInterval(()=>void receiveAutomatically(),3500);
    window.addEventListener('focus',()=>void receiveAutomatically());
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')void receiveAutomatically();});
    find('[data-restore]').onclick = () => input.click();
    input.onchange = () => {
        const file = input.files[0];
        input.value = '';
        if (file) void run(() => restore(file, status));
    };
    let scheduled = false;
    const observer = new MutationObserver(records => {
        if (!records.some(record => record.type === 'childList' || record.target.id === 'delete_button')) return;
        if (scheduled || !settings.enabled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            syncEntryPoints();
        });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    for (const evt of ['app_ready', 'chat_id_changed', 'character_edited', 'characterSelected', 'CHARACTER_EDITED', 'CHAT_CHANGED']) {
        context.eventSource?.on?.(evt, () => syncEntryPoints());
    }
    sync();
    void detectInbox();
}
