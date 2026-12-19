import { fileURLToPath } from 'node:url';
import { createMobilePlugin } from './mobile.mjs';
import { collectLorebooks, validLorebook, backupScope, withoutCardLore } from './lore-backup.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

const maxBytes=256*1024*1024;
const validName=(name,suffix)=>typeof name==='string'&&name.length>suffix.length&&name.endsWith(suffix)&&!/[\\/\x00-\x1f]/.test(name);
const inbox=req=>{
    const root=req.user?.directories?.root;
    return typeof root==='string'&&root ? path.resolve(root,'cardcaptor-silly-inbox') : null;
};

export const info={
    id:'cardcaptor-silly-inbox',
    name:'카드캡쳐실리 원격 받는 폴더',
    description:'실리태번 계정의 전송 요청을 카드캡쳐 실리가 가져갈 때까지 보관합니다.',
};

const pngHeader=Buffer.from([137,80,78,71,13,10,26,10]);
const spoolName=/^[a-f0-9]{64}\.(card|backup)\.json$/;
async function enqueue(dir,kind,bundle){
    const bytes=Buffer.from(JSON.stringify(bundle));
    if(bytes.length>maxBytes)throw Object.assign(new Error('이 백업은 256MB를 넘습니다.'),{status:413});
    const id=createHash('sha256').update(bytes).digest('hex');
    const file=path.join(dir,`${id}.${kind}.json`),tmp=path.join(dir,randomUUID()+'.tmp');
    try{
        await fs.mkdir(dir,{recursive:true,mode:0o700});
        const handle=await fs.open(tmp,'wx',0o600);
        try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
        await fs.rename(tmp,file);
        return {saved:true,queued:true,id,warnings:bundle.warnings||[]};
    }finally{await fs.rm(tmp,{force:true}).catch(()=>{});}
}

async function connectedPersonas(user,avatar,chats){
    const {root,avatars}=user.directories;
    const settings=await fs.readFile(path.join(root,'settings.json'),'utf8').then(text=>JSON.parse(text.replace(/^\uFEFF/, '')),error=>{
        if(error.code==='ENOENT')return {};
        throw error;
    });
    const {personas={},persona_descriptions:descriptions={}}=settings.power_user||{};
    const chatKeys=new Set(chats.map(chat=>chat.messages[0]?.chat_metadata?.persona));
    const result=[];
    for(const [key,name] of Object.entries(personas)){
        if(result.length>=50)break;
        if(!/^[^\\/\x00-\x1f:<>|?*"]+\.(png|jpeg|jpg|webp)$/i.test(key)||key.length>260||typeof name!=='string')continue;
        const description=descriptions[key];
        if(!chatKeys.has(key)&&!(Array.isArray(description?.connections)&&description.connections.some(link=>link?.type==='character'&&link.id===avatar)))continue;
        const file=path.join(avatars||path.join(root,'User Avatars'),key);
        const stat=await fs.lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
        const image=stat?.isFile()&&stat.size<=2097152?(await fs.readFile(file)).toString('base64'):null;
        result.push({key,name:name.slice(0,250),description:String(description?.description||'').slice(0,200000),image});
    }
    return result;
}
function characterData(png) {
    let character = {};
    for (let offset = 8; offset + 12 <= png.length;) {
        const size = png.readUInt32BE(offset);
        if (offset + size + 12 > png.length) break;
        if (png.toString('ascii', offset + 4, offset + 8) === 'tEXt') {
            const data = png.subarray(offset + 8, offset + 8 + size);
            const zero = data.indexOf(0);
            const key = data.subarray(0, zero).toString('ascii').toLowerCase();
            if (key === 'chara' || key === 'ccv3') {
                try {
                    character = JSON.parse(Buffer.from(data.subarray(zero + 1).toString('ascii'), 'base64').toString('utf8').replace(/^\uFEFF/, ''));
                    if (key === 'ccv3') break;
                } catch {
                    // Continue looking for the other card specification's metadata.
                }
            }
        }
        offset += size + 12;
    }
    return character;
}
async function completeSnapshot(user, png, bundle, scope) {
    if(!scope.lorebooks&&!scope.personas)return bundle;
    const { root, worlds } = user.directories;
    const warnings = [];
    const settings = await fs.readFile(path.join(root,'settings.json'),'utf8')
        .then(text=>JSON.parse(text.replace(/^\uFEFF/, '')))
        .catch(error=>{if(error.code!=='ENOENT')warnings.push('실리태번 설정 파일을 읽지 못했습니다.');return {};});
    if(scope.lorebooks)bundle.lorebooks = await collectLorebooks(characterData(png), settings.world_info_settings?.world_info ?? settings.world_info ?? settings.world_info_settings ?? settings.worldInfo, bundle.avatar, bundle.chats, async name => {
        if (!name.trim() || /[\\/\x00-\x1f:<>|?*"]/.test(name)) throw new Error('로어북 파일 이름을 확인해 주세요.');
        const file = path.join(worlds || path.join(root, 'worlds'), name + '.json');
        const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!stat?.isFile()) return null;
        if (stat.size > maxBytes) throw new Error('로어북 파일이 너무 큽니다.');
        return JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    }, warnings);
    if(scope.personas)bundle.personas = await connectedPersonas(user,bundle.avatar,bundle.chats).catch(()=>{warnings.push('연결된 페르소나를 읽지 못했습니다.');return [];});
    if(warnings.length)bundle.warnings=warnings;
    return bundle;
}
async function snapshotFromServer(user,avatar,scope,name,activeChat){
    const {characters,chats}=user.directories;
    const cardFile=path.join(characters,avatar);
    const cardInfo=await fs.lstat(cardFile);
    if(!cardInfo.isFile())throw Object.assign(new Error('실리태번에서 캐릭터 PNG를 찾을 수 없습니다.'),{status:404});
    if(cardInfo.size>64*1024*1024)throw Object.assign(new Error('카드 PNG가 64MB를 넘습니다.'),{status:413});
    const png=await fs.readFile(cardFile);
    if(!png.subarray(0,8).equals(pngHeader))throw Object.assign(new Error('캐릭터 파일이 PNG가 아닙니다.'),{status:422});
    const result={format:'cardcaptor-silly-backup',version:1,avatar,name:name.trim()||avatar.slice(0,-4),
        png:'data:image/png;base64,'+Buffer.from(scope.lorebooks?png:withoutCardLore(png)).toString('base64'),chats:[]};
    if(scope.chats&&typeof activeChat==='string'&&activeChat.length<=260)result.activeChat=activeChat;
    if(!scope.chats)return completeSnapshot(user,png,result,scope);
    const chatDir=path.join(chats,avatar.slice(0,-4));
    const stat=await fs.lstat(chatDir).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!stat)return completeSnapshot(user,png,result,scope);
    if(!stat.isDirectory())throw Object.assign(new Error('캐릭터 채팅 폴더를 확인할 수 없습니다.'),{status:422});
    let total=result.png.length;
    for(const entry of (await fs.readdir(chatDir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
        if(!entry.isFile()||!validName(entry.name,'.jsonl'))continue;
        const file=path.join(chatDir,entry.name);
        total+=(await fs.stat(file)).size;
        if(total>maxBytes)throw Object.assign(new Error('이 백업은 256MB를 넘습니다.'),{status:413});
        let messages;
        try{messages=(await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'').split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line));}
        catch{throw Object.assign(new Error('채팅을 읽지 못했습니다: '+entry.name),{status:422});}
        if(messages.some(row=>!row||typeof row!=='object'||Array.isArray(row)))throw Object.assign(new Error('채팅 데이터가 올바르지 않습니다: '+entry.name),{status:422});
        if(messages.length)result.chats.push({name:entry.name,messages});
    }
    return completeSnapshot(user,png,result,scope);
}

const mobile = createMobilePlugin({
    registryFile: fileURLToPath(new URL('../.cardcaptor-silly-mobile-pairings.json', import.meta.url)),
    snapshot: snapshotFromServer,
    scopeFor: backupScope,
});

export async function exit() {
    await mobile.exit();
}

export async function init(router){
    await mobile.init(router);
    router.post('/status',async(req,res)=>{
        const dir=inbox(req);
        if(!dir)return res.sendStatus(401);
        try{
            await fs.mkdir(dir,{recursive:true,mode:0o700});
            const files=await fs.readdir(dir,{withFileTypes:true});
            return res.set('Cache-Control','no-store').json({...mobile.status(req),path:dir,serverSnapshot:true,backupScope:true,pending:files.filter(file=>file.isFile()&&spoolName.test(file.name)).length});
        }catch{return res.status(500).json({error:'서버에서 받는 폴더를 열 수 없습니다.'});}
    });

    router.post('/enqueue/:kind',async(req,res)=>{
        const dir=inbox(req);
        if(!dir)return res.sendStatus(401);
        const {kind}=req.params,{avatar,name,scope:requested}=req.body||{};
        if(!['card','backup'].includes(kind)||!validName(avatar,'.png')||/[:<>|?*"]/.test(avatar)||typeof name!=='string'||name.length>1000)
            return res.status(400).json({error:'전송할 캐릭터를 확인해 주세요.'});
        let scope;
        try{scope=backupScope(requested,kind==='backup');}
        catch(error){return res.status(400).json({error:error.message});}
        try{
            const bundle=await snapshotFromServer(req.user,avatar,scope,name,req.body.activeChat);
            return res.set('Cache-Control','no-store').json(await enqueue(dir,kind,bundle));
        }catch(error){
            if(error.code==='ENOENT')return res.status(404).json({error:'백업 중 카드 또는 채팅 파일이 사라졌습니다. 캐릭터 목록을 갱신해 주세요.'});
            console.error('[cardcaptor-silly-inbox] backup failed', { avatar, kind, code:error.code, message:error.message });
            const reason={EACCES:'서버 폴더 접근 권한이 없습니다.',EPERM:'서버에서 파일 접근이 거부되었습니다.',ENOSPC:'서버 저장 공간이 부족합니다.',EBUSY:'서버 파일을 다른 프로세스가 사용 중입니다.'}[error.code];
            return res.status(error.status||500).json({error:error.status?error.message:reason||'서버 백업 오류 · 서버 로그에서 원인을 확인해 주세요.'});
        }
    });

    router.post('/send/:kind',async(req,res)=>{
        const dir=inbox(req);
        if(!dir)return res.sendStatus(401);
        const {kind}=req.params,bundle=req.body;
        if(!['card','backup'].includes(kind)||bundle?.format!=='cardcaptor-silly-backup'||bundle.version!==1||
            !validName(bundle.avatar,'.png')||typeof bundle.name!=='string'||
            typeof bundle.png!=='string'||!/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(bundle.png)||
            !Array.isArray(bundle.chats)||(kind==='card'&&bundle.chats.length)||
            (bundle.lorebooks!==undefined&&(!Array.isArray(bundle.lorebooks)||bundle.lorebooks.length>100||bundle.lorebooks.some(book=>!validLorebook(book)))))
            return res.status(400).json({error:'캐릭터 백업 형식이 올바르지 않습니다.'});
        const names=new Set();
        for(const chat of bundle.chats){
            if(!validName(chat?.name,'.jsonl')||names.has(chat.name.toLowerCase())||!Array.isArray(chat.messages)||
                !chat.messages.length||!chat.messages.every(message=>message&&typeof message==='object'&&!Array.isArray(message)))
                return res.status(400).json({error:'채팅 백업 형식이 올바르지 않습니다.'});
            names.add(chat.name.toLowerCase());
        }
        try{return res.set('Cache-Control','no-store').json(await enqueue(dir,kind,bundle));}
        catch(error){return res.status(error.status||500).json({error:error.status?error.message:'서버에 전송을 기록하지 못했습니다.'});}
    });
}
