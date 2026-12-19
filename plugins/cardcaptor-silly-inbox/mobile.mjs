import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {parseJSON, readPNG, writePNG, pngChunks} from './card-format.mjs';
import {validLorebook} from './lore-backup.mjs';

const PORT = 47316;
const MAX_PNG = 64 * 1024 * 1024;
const MAX_BACKUP = 64 * 1024 * 1024;
const MAX_LORE = 16 * 1024 * 1024;
const VERSION = 1;
const TOKEN = /^[a-f0-9]{48}$/;
const RECEIPT = /^[a-f0-9]{64}$/;
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const equalToken = (a, b) => TOKEN.test(a) && TOKEN.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

class MobileError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

const cleanName = value => typeof value === 'string' && value.length > 0 && value.length <= 240 &&
    !/[\\/\x00-\x1f:<>|?*"]/.test(value) && value !== '.' && value !== '..';
const subdir = (profile, kind) => path.join(profile.root, 'cardcaptor-silly-mobile', kind);

function decode(value, suffix) {
    let name;
    try { name = decodeURIComponent(value); } catch {}
    if (!cleanName(name) || (suffix && !suffix.test(name))) throw new MobileError(400, '파일 이름을 확인해 주세요.');
    return name;
}

function jsonError(error) {
    if (error.status) return {status:error.status,error:error.message};
    if (error.code === 'ENOENT') return {status:404,error:'서버에서 해당 파일을 찾을 수 없습니다.'};
    console.error('[cardcaptor-silly-mobile]', error.code || error.name, error.message);
    if (error.code === 'EACCES' || error.code === 'EPERM') {
        return {status:500,error:'실리태번 데이터 폴더에 저장할 권한이 없습니다.'};
    }
    if (error.code === 'ENOSPC') return {status:507,error:'실리태번 데이터 폴더의 저장 공간이 부족합니다.'};
    return {status:500,error:'실리태번 서버가 모바일 요청을 완료하지 못했습니다.'};
}

async function regularFile(dir, name, max) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw new MobileError(404, '파일을 찾을 수 없습니다.');
    if (stat.size > max) throw new MobileError(413, '파일 크기가 연동 한도를 초과했습니다.');
    return {file, stat};
}

async function files(dir, suffix) {
    const entries = await fs.readdir(dir, {withFileTypes:true}).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
    });
    return entries.filter(e => e.isFile() && cleanName(e.name) && suffix.test(e.name)).map(e => e.name).sort();
}

async function parseBody(req, max) {
    if (Number(req.headers['content-length']) > max) {
        req.resume();
        throw new MobileError(413, '요청이 너무 큽니다.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
        size += chunk.length;
        if (size > max) {
            req.resume();
            throw new MobileError(413, '요청이 너무 큽니다.');
        }
        chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
    catch { throw new MobileError(400, 'JSON을 읽을 수 없습니다.'); }
}

async function save(file, content, exclusive=false) {
    await fs.mkdir(path.dirname(file), {recursive:true,mode:0o700});
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        const handle = await fs.open(temp, 'wx', 0o600);
        try { await handle.writeFile(content); await handle.sync(); }
        finally { await handle.close(); }
        // Exclusive writes run on the plugin's write queue. Android may deny hard links.
        if (exclusive) {
            const existing = await fs.lstat(file).catch(error => {
                if (error.code === 'ENOENT') return null;
                throw error;
            });
            if (existing) throw Object.assign(new Error('파일이 이미 존재합니다.'), {code:'EEXIST'});
        }
        await fs.rename(temp, file);
    } finally {
        await fs.rm(temp, {force:true});
    }
}

function respond(res, status, content, type='application/json; charset=utf-8') {
    if (res.destroyed) return;
    const data = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content));
    res.writeHead(status, {'Content-Type':type,'Content-Length':data.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    res.end(data);
}

function profileFrom(req) {
    const d = req.user?.directories;
    if (!d || !['root','characters','worlds','avatars'].every(k => typeof d[k]==='string' && d[k])) {
        throw new MobileError(401, '실리태번 계정을 확인해 주세요.');
    }
    return Object.fromEntries(['root','characters','worlds','avatars'].map(k => [k,path.resolve(d[k])]));
}

function safeBundle(bundle) {
    if (bundle?.format !== 'cardcaptor-silly-backup' || bundle.version !== 1 ||
        !cleanName(bundle.avatar) || !/\.png$/i.test(bundle.avatar) ||
        typeof bundle.name !== 'string' || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(bundle.png || '') ||
        !Array.isArray(bundle.chats) || bundle.chats.length > 10000 ||
        (bundle.lorebooks !== undefined && (!Array.isArray(bundle.lorebooks) ||
            bundle.lorebooks.length > 100 || bundle.lorebooks.some(book=>!validLorebook(book))))) {
        throw new MobileError(400, '카드 또는 채팅 백업 형식이 올바르지 않습니다.');
    }
    if (bundle.personas !== undefined && (!Array.isArray(bundle.personas) || bundle.personas.length > 50 ||
        bundle.personas.some(row => typeof row?.key !== 'string' || row.key.length > 260 ||
            typeof row.name !== 'string' || row.name.length > 250 ||
            typeof row.description !== 'string' || row.description.length > 200000 ||
            (row.image !== null && row.image !== undefined && (typeof row.image !== 'string' || row.image.length > 2800000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(row.image)))))) {
        throw new MobileError(400, '페르소나 백업 형식이 올바르지 않습니다.');
    }
    const names = new Set();
    for (const chat of bundle.chats) {
        const name = typeof chat?.name==='string' ? chat.name.toLowerCase() : '';
        if (!cleanName(name) || !name.endsWith('.jsonl') || names.has(name) ||
            !Array.isArray(chat.messages) || !chat.messages.length ||
            chat.messages.some(m => !m || typeof m !== 'object' || Array.isArray(m))) {
            throw new MobileError(400, '채팅 백업 파일이나 메시지 형식을 확인해 주세요.');
        }
        names.add(name);
    }
    return bundle;
}

async function pending(profile, kind) {
    return files(subdir(profile,kind), /^[a-f0-9]{64}\.json$/);
}

async function enqueue(profile, kind, bundle) {
    const bytes = Buffer.from(JSON.stringify(safeBundle(bundle)));
    if (bytes.length > MAX_BACKUP) throw new MobileError(413, '모바일 백업은 한 건당 64MB까지 지원합니다.');
    const id = sha(bytes);
    try { await save(path.join(subdir(profile,kind),id+'.json'),bytes,true); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return {id,saved:true,queued:true,warnings:bundle.warnings || []};
}

async function backupItem(profile, kind, id) {
    if (!RECEIPT.test(id)) throw new MobileError(400,'백업 번호가 올바르지 않습니다.');
    const entry = await regularFile(subdir(profile,kind),id+'.json',MAX_BACKUP);
    const bytes = await fs.readFile(entry.file);
    if (sha(bytes) !== id) throw new MobileError(422,'전송 대기 백업의 체크섬이 일치하지 않습니다.');
    return JSON.parse(bytes);
}

async function acknowledge(profile, kind, id) {
    if (!RECEIPT.test(id)) throw new MobileError(400,'백업 번호가 올바르지 않습니다.');
    await fs.rm(path.join(subdir(profile,kind),id+'.json'),{force:true});
    return {acknowledged:true};
}

async function writeUnique(dir, stem, ext, bytes) {
    const base = String(stem || '모바일').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').trim().slice(0,80)
        .replace(/[ .]+$/,'') || '모바일';
    await fs.mkdir(dir, {recursive:true});
    for (let index=1; index<=1000; index++) {
        const filename = base + (index===1?'':` (${index})`) + ext;
        const file = path.join(dir,filename);
        try {
            await save(file,bytes,true);
            return {filename,duplicate:false};
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const old = await regularFile(dir,filename,MAX_PNG).catch(()=>null);
            if (old?.stat.size===bytes.length && (await fs.readFile(file)).equals(bytes)) {
                return {filename,duplicate:true};
            }
        }
    }
    throw new MobileError(409,'사용 가능한 파일 이름을 만들지 못했습니다.');
}

function object(value) {
    return value && typeof value==='object' && !Array.isArray(value) ? value : {};
}

async function personaState(profile) {
    const {file} = await regularFile(profile.root,'settings.json',MAX_LORE);
    const bytes = await fs.readFile(file);
    const settings = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
    const pu = settings.power_user = object(settings.power_user);
    const names = pu.personas = object(pu.personas);
    const details = pu.persona_descriptions = object(pu.persona_descriptions);
    return {file,bytes,settings,names,details,pu};
}

async function personaView(profile, state, key, full=false) {
    if (!Object.hasOwn(state.names,key) || typeof state.names[key] !== 'string') throw new MobileError(404,'페르소나를 찾지 못했습니다.');
    const name = state.names[key], data = object(state.details[key]);
    const note = String(data.title || ''), desc = String(data.description || '');
    const avatar = await regularFile(profile.avatars,key,MAX_PNG).catch(()=>null);
    const revision = sha(JSON.stringify([name,data,avatar?.stat.mtimeMs || 0]));
    return {id:key,key,name,note,hasImage:Boolean(avatar),revision,sillyLive:true,cardIds:[],
        tags:[],folder:'실리태번',searchText:name+' '+desc,sheetTexts:[desc],
        ...(full ? {sheets:[{id:'st-main',name:'1',text:desc}]} : {})};
}

function isTailscaleAddress(address) {
    const values = address.split('.').map(Number);
    return values.length===4 && values[0]===100 && values[1]>=64 && values[1]<=127 &&
        Object.values(os.networkInterfaces()).flat().some(row=>row?.address===address);
}

export function createMobilePlugin({registryFile,snapshot,scopeFor,port=PORT,bind=process.env.CCS_MOBILE_BIND || ''}) {
    let profiles = new Map(), startError = '', servers = [], queue = Promise.resolve();
    const lastPollByProfile = new Map(), activeClaims = new Map();
    const MAX_TRANSFER_BODY = 128 * 1024 * 1024;
    const runWrite = operation => {
        const work = queue.then(operation);
        queue = work.catch(()=>{});
        return work;
    };
    const routes = handler => async (req,res) => {
        try { res.set('Cache-Control','no-store').json(await handler(profileFrom(req),req)); }
        catch (error) { const result=jsonError(error); res.status(result.status).json({error:result.error}); }
    };
    const address = host=>`http://${host}:${port}`;
    const status = profile => ({
        mobileProtocol:VERSION,mobileTransfer:true,mobileAvailable:servers.length>0,mobilePaired:profiles.has(profile.root),
        mobileAddresses:servers.map(server=>address(server.address().address)),
        mobileError:startError,
    });

    async function enqueueTransfer(profile, kind, payload) {
        if (!['card','backup','lore'].includes(kind)) throw new MobileError(400,'지원하지 않는 전송 항목입니다.');
        if (kind === 'lore') {
            if (!validLorebook(payload)) throw new MobileError(400,'로어북 데이터를 확인해 주세요.');
            if (Buffer.byteLength(JSON.stringify(payload)) > MAX_LORE) throw new MobileError(413,'로어북은 16MB까지 전송할 수 있습니다.');
        } else {
            safeBundle(payload);
            if (kind === 'card' && payload.chats.length) throw new MobileError(400,'카드 전송에는 채팅이 포함될 수 없습니다.');
            try { await readPNG(Buffer.from(String(payload.png||'').split(',')[1] || '','base64')); }
            catch { throw new MobileError(400,'전송할 캐릭터 카드 PNG를 확인해 주세요.'); }
        }
        const record = { kind, payload, createdAt: Date.now() };
        const bytes = Buffer.from(JSON.stringify(record));
        if (bytes.length > MAX_TRANSFER_BODY) throw new MobileError(413,'전송 크기가 한도를 초과했습니다.');
        const id = sha(bytes);
        try { await save(path.join(subdir(profile,'transfer'), id + '.json'), bytes, true); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const waiting = Date.now() - (lastPollByProfile.get(profile.root) || 0) > 12000;
        return { id, saved: true, queued: true, waiting };
    }

    async function handle(req,res,profile) {
        const url = new URL(req.url,'http://localhost'), route=url.pathname, method=req.method;
        const ok = value => respond(res,200,{ok:true,...value});
        const cardFiles = () => files(profile.characters,/\.(png|json)$/i);
        const loreFiles = () => files(profile.worlds,/\.json$/i);
        if (method==='GET' && (route==='/api/health' || route==='/api/live/status')) {
            const [cards,lorebooks,ps] = await Promise.all([cardFiles(),loreFiles(),personaState(profile)]);
            const counts={cards:cards.length,lorebooks:lorebooks.length,personas:Object.keys(ps.names).filter(k=>cleanName(k)&&IMAGE.test(k)).length};
            return ok({mode:'termux-sillytavern',hostname:os.hostname(),valid:true,dir:'Termux 실리태번',counts,
                cardCount:counts.cards,lorebookCount:counts.lorebooks,mobileProtocol:VERSION,mobileTransfer:true,pending:(await pending(profile,'inbox')).length});
        }
        if (method==='GET' && route==='/api/live/cards') {
            const list=[];
            for (const file of await cardFiles()) {
                const {stat}=await regularFile(profile.characters,file,MAX_PNG).catch(()=>({}));
                if (!stat) continue;
                const name=file.replace(/\.(png|json)$/i,'');
                list.push({id:'silly:'+file,file,name,koName:name,hasImage:/\.png$/i.test(file),sillyLive:true,
                    imageRevision:Math.floor(stat.mtimeMs),updatedAt:stat.mtime.toISOString(),createdAt:stat.birthtime.toISOString(),
                    folder:'실리태번',tags:[],cardTags:[],done:0,total:0});
            }
            return ok({dir:'Termux 실리태번',cards:list});
        }
        if (method==='GET' && route==='/api/live/lorebooks') {
            const list=[];
            for (const file of await loreFiles()) {
                const row=await regularFile(profile.worlds,file,MAX_LORE).catch(()=>null);
                if (!row) continue;
                let raw;
                try { raw=JSON.parse((await fs.readFile(row.file,'utf8')).replace(/^\uFEFF/,'')); }
                catch { continue; }
                if (!raw?.entries||typeof raw.entries!=='object') continue;
                list.push({id:'silly-lore:'+file,file,name:file.slice(0,-5),count:Object.keys(raw.entries).length,
                    folder:'실리태번',sillyLive:true,cardIds:[],done:0,tags:[],updatedAt:row.stat.mtime.toISOString()});
            }
            return ok({dir:'Termux 실리태번',books:list});
        }
        if (method==='GET' && route==='/api/live/personas') {
            const state=await personaState(profile);
            const personas=[];
            for (const key of Object.keys(state.names).filter(k=>cleanName(k)&&IMAGE.test(k)&&typeof state.names[k]==='string')) {
                personas.push(await personaView(profile,state,key));
            }
            return ok({dir:'Termux 실리태번',personas});
        }
        const live=route.match(/^\/api\/live\/(cards|card-image|lorebooks|personas|avatar)\/([^/]+)$/);
        if (live) {
            const [,kind,encoded]=live;
            if (method==='GET' && ['cards','card-image'].includes(kind)) {
                const name=decode(encoded,kind==='card-image'?/\.png$/i:/\.(png|json)$/i);
                const {file}=await regularFile(profile.characters,name,MAX_PNG);
                const bytes=await fs.readFile(file);
                if (kind==='card-image') return respond(res,200,bytes,'image/png');
                const png=/\.png$/i.test(name) ? bytes : writePNG(PNG,parseJSON(bytes.toString('utf8')),'v3');
                return ok({file:name,base64:Buffer.from(png).toString('base64')});
            }
            if (method==='GET' && kind==='lorebooks') {
                const name=decode(encoded,/\.json$/i);
                const {file,stat}=await regularFile(profile.worlds,name,MAX_LORE);
                const raw=JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
                return ok({id:'silly-lore:'+name,file:name,name:name.slice(0,-5),raw,sillyLive:true,
                    revision:Math.floor(stat.mtimeMs),cardIds:[],translations:{}});
            }
            if (method==='GET' && kind==='avatar') {
                const name=decode(encoded,IMAGE);
                const state=await personaState(profile);
                if (!Object.hasOwn(state.names,name)) throw new MobileError(404,'페르소나를 찾지 못했습니다.');
                const {file}=await regularFile(profile.avatars,name,MAX_PNG);
                return respond(res,200,await fs.readFile(file),'application/octet-stream');
            }
            if (kind==='personas') {
                const key=decode(encoded,IMAGE);
                if (method==='GET') return ok({persona:await personaView(profile,await personaState(profile),key,true)});
                if (method==='PUT') {
                    const draft=await parseBody(req,MAX_LORE);
                    const persona=await runWrite(async()=>{
                        const state=await personaState(profile);
                        const old=await personaView(profile,state,key,true);
                        if (draft?.revision!==old.revision) throw new MobileError(409,'실리태번에서 페르소나가 바뀌었습니다. 다시 열어 주세요.');
                        const name=typeof draft.name==='string' ? draft.name.trim() : '';
                        const description=draft.sheets?.[0]?.text;
                        if (!name || name.length>120 || typeof description!=='string' || description.length>200000 ||
                            typeof draft.note!=='string' || draft.note.length>2000 || draft.image!==undefined) {
                            throw new MobileError(400,'모바일에서는 기존 페르소나의 이름·내용·메모를 수정할 수 있습니다.');
                        }
                        state.names[key]=name;
                        state.details[key]={...object(state.details[key]),title:draft.note,description};
                        if (!(await fs.readFile(state.file)).equals(state.bytes)) throw new MobileError(409,'실리태번 설정 파일이 바뀌었습니다.');
                        await save(state.file,JSON.stringify(state.settings,null,2));
                        return personaView(profile,state,key,true);
                    });
                    return ok({persona});
                }
                if (method==='DELETE') throw new MobileError(405,'페르소나 삭제는 실리태번 화면에서 해 주세요.');
            }
        }
        if (method==='POST' && route==='/api/live/send') {
            const body=await parseBody(req,Math.ceil(MAX_PNG/3)*4+8192);
            let result;
            if (body?.kind==='lore') {
                if (!validLorebook({name:body.name,raw:body.raw})) throw new MobileError(400,'로어북 데이터를 확인해 주세요.');
                const bytes=Buffer.from(JSON.stringify(body.raw,null,2));
                if (bytes.length>MAX_LORE) throw new MobileError(413,'로어북은 16MB까지 전송할 수 있습니다.');
                result=await runWrite(()=>writeUnique(profile.worlds,body.name,'.json',bytes));
            } else if (body?.kind==='card' && /^iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(body.pngBase64||'')) {
                const bytes=Buffer.from(body.pngBase64,'base64');
                let card;
                try { ({card}=await readPNG(bytes)); }
                catch(error) { throw new MobileError(400,error.message); }
                result=await runWrite(()=>writeUnique(profile.characters,card.data.name,'.png',bytes));
            } else throw new MobileError(400,'카드 PNG 또는 로어북 JSON을 보내 주세요.');
            return ok({fileName:result.filename,duplicate:result.duplicate,
                message:result.duplicate?'실리태번에 같은 파일이 있습니다.':result.filename+' 저장 완료'});
        }
        if (method==='GET' && route==='/api/mobile/inbox') return ok({ids:(await pending(profile,'inbox')).slice(0,100).map(n=>n.slice(0,-5))});
        const item=route.match(/^\/api\/mobile\/inbox\/([a-f0-9]{64})$/);
        if (item && method==='GET') return ok({bundle:await backupItem(profile,'inbox',item[1])});
        if (item && method==='DELETE') return ok(await runWrite(()=>acknowledge(profile,'inbox',item[1])));
        if (method==='POST' && route==='/api/mobile/transfer') {
            const body=await parseBody(req,MAX_TRANSFER_BODY);
            return ok(await runWrite(()=>enqueueTransfer(profile,body?.kind,body?.payload)));
        }
        if (method==='POST' && route==='/api/mobile/restore') {
            const body=await parseBody(req,MAX_TRANSFER_BODY);
            try { await readPNG(Buffer.from(String(body?.png||'').split(',')[1] || '','base64')); }
            catch { throw new MobileError(400,'복원할 캐릭터 카드 PNG를 확인해 주세요.'); }
            return ok(await runWrite(()=>enqueue(profile,'restore',body)));
        }
        throw new MobileError(404,'이 서버 플러그인에서 지원하지 않는 요청입니다.');
    }

    async function start(host) {
        const server=http.createServer({requestTimeout:60000,headersTimeout:10000,keepAliveTimeout:3000},async(req,res)=>{
            const token=String(req.headers['x-cardcaptor-sync-token']||'');
            const profile=TOKEN.test(token) ? [...profiles.values()].find(row=>equalToken(token,row.token)) : null;
            if (!profile) {
                req.resume();
                return respond(res,401,{ok:false,error:'실리태번 확장의 모바일 페어링 토큰을 확인해 주세요.'});
            }
            try { await handle(req,res,profile); }
            catch (error) { const result=jsonError(error); respond(res,result.status,{ok:false,error:result.error}); }
        });
        await new Promise((resolve,reject)=>{
            server.once('error',reject);
            server.listen(port,host,()=>{
                server.off('error',reject);
                server.on('error',error=>{startError=error.message;});
                resolve();
            });
        });
        servers.push(server);
    }

    return {
        status: req => status(profileFrom(req)),
        async init(router) {
            try {
                const rows=JSON.parse(await fs.readFile(registryFile,'utf8'));
                profiles=new Map(rows.filter(row=>['root','characters','worlds','avatars'].every(k=>path.isAbsolute(row[k]||''))&&TOKEN.test(row.token)).map(row=>[row.root,row]));
            } catch (error) {
                if (error.code!=='ENOENT') {
                    startError='모바일 연동의 기존 페어링 설정을 읽을 수 없습니다.';
                    return;
                }
            }
            for (const host of ['127.0.0.1', ...(bind && isTailscaleAddress(bind) ? [bind] : [])]) {
                try { await start(host); }
                catch (error) { startError=error.code==='EADDRINUSE' ? '47316 포트를 기존 브리지가 사용 중입니다.' : '모바일 브리지 포트를 열지 못했습니다.'; }
            }
            if (bind && !isTailscaleAddress(bind)) startError='CCS_MOBILE_BIND에 이 기기의 Tailscale IPv4 주소를 지정해 주세요.';
            router.post('/mobile/pair',routes(async(profile,req)=>runWrite(async()=>{
                if (!servers.length) throw new MobileError(503,startError || '모바일 브리지가 꺼져 있습니다.');
                const old=profiles.get(profile.root);
                const token=(!req.body?.rotate && old?.token) || randomBytes(24).toString('hex');
                if (old?.token!==token) {
                    const next=new Map(profiles);
                    next.set(profile.root,{...profile,token});
                    await save(registryFile,JSON.stringify([...next.values()]));
                    profiles=next;
                }
                return {...status(profile),token};
            })));
            router.post('/mobile/enqueue',routes(async(profile,req)=>{
                if (!profiles.has(profile.root)) throw new MobileError(409,'확장 설정에서 모바일 연결을 먼저 등록해 주세요.');
                const {avatar,name,activeChat,scope}=req.body||{};
                if (!cleanName(avatar)||!avatar.endsWith('.png')||typeof name!=='string'||name.length>1000) throw new MobileError(400,'백업할 캐릭터를 확인해 주세요.');
                const bundle=await snapshot(req.user,avatar,scopeFor(scope,Boolean(scope?.chats)),name,activeChat);
                return runWrite(()=>enqueue(profile,'inbox',bundle));
            }));
            router.post('/mobile/restore-list',routes(async profile=>({ids:(await pending(profile,'restore')).slice(0,100).map(n=>n.slice(0,-5))})));
            router.post('/mobile/restore-read',routes(async(profile,req)=>({bundle:await backupItem(profile,'restore',req.body?.id)})));
            router.post('/mobile/restore-claim',routes((profile,req)=>runWrite(async()=>{
                const id=req.body?.id;
                if (!RECEIPT.test(id)) throw new MobileError(400,'백업 번호가 올바르지 않습니다.');
                await regularFile(subdir(profile,'restore'),id+'.json',MAX_BACKUP);
                const claim=randomUUID();
                try { await save(path.join(subdir(profile,'restore'),id+'.claim'),claim,true); }
                catch(error) {
                    if(error.code==='EEXIST')throw new MobileError(409,'이미 복원을 시작한 요청입니다. 실리태번의 캐릭터 목록을 확인해 주세요.');
                    throw error;
                }
                return {claim};
            })));
            router.post('/mobile/restore-ack',routes((profile,req)=>runWrite(async()=>{
                const {id,claim}=req.body||{};
                if (!RECEIPT.test(id) || typeof claim!=='string') throw new MobileError(400,'복원 번호를 확인해 주세요.');
                const file=path.join(subdir(profile,'restore'),id+'.claim');
                if ((await fs.readFile(file,'utf8'))!==claim) throw new MobileError(409,'복원 확인 번호가 일치하지 않습니다.');
                const result=await acknowledge(profile,'restore',id);
                await fs.rm(file,{force:true});
                return result;
            })));
            router.post('/mobile/poll',routes(profile=>runWrite(async()=>{
                const now=Date.now();
                lastPollByProfile.set(profile.root,now);
                for (const [key,claim] of activeClaims) {
                    if (claim.expires < now) activeClaims.delete(key);
                }
                const claimedIds=new Set([...activeClaims.values()].filter(c=>c.root===profile.root).map(c=>c.id));
                const list=await pending(profile,'transfer');
                const dir=subdir(profile,'transfer');
                const candidates=[];
                for (const name of list) {
                    const id=name.slice(0,-5);
                    if (claimedIds.has(id)) continue;
                    const stat=await fs.lstat(path.join(dir,name)).catch(()=>null);
                    if (stat?.isFile()) candidates.push({id,mtime:stat.mtimeMs});
                }
                candidates.sort((a,b)=>a.mtime-b.mtime);
                for (const next of candidates) {
                    try {
                        const entry=await regularFile(dir,next.id+'.json',MAX_TRANSFER_BODY);
                        const bytes=await fs.readFile(entry.file);
                        if (sha(bytes)!==next.id) {
                            await fs.rm(entry.file,{force:true}).catch(()=>{});
                            continue;
                        }
                        const parsed=JSON.parse(bytes.toString('utf8'));
                        if (!['card','backup','lore'].includes(parsed?.kind) || !parsed?.payload) {
                            await fs.rm(entry.file,{force:true}).catch(()=>{});
                            continue;
                        }
                        const receipt=randomUUID();
                        activeClaims.set(receipt,{id:next.id,root:profile.root,expires:now+120000});
                        return {receipt,id:next.id,kind:parsed.kind,payload:parsed.payload};
                    } catch {
                        // Skip unreadable transfer entry.
                    }
                }
                return {empty:true};
            })));
            router.post('/mobile/sent',routes((profile,req)=>runWrite(async()=>{
                const {receipt,id,ok,message}=req.body||{};
                if (typeof receipt!=='string' || !RECEIPT.test(id)) throw new MobileError(400,'전송 확인 번호가 올바르지 않습니다.');
                const claim=activeClaims.get(receipt);
                if (!claim || claim.root!==profile.root || claim.id!==id) {
                    throw new MobileError(409,'전송 확인이 만료되었습니다.');
                }
                activeClaims.delete(receipt);
                if (!ok) {
                    console.error('[cardcaptor-silly-mobile] transfer failed:', String(message||'').slice(0,300));
                }
                await acknowledge(profile,'transfer',id);
                return {acknowledged:true};
            })));
        },
        async exit() {
            const active=servers;
            servers=[];
            await Promise.all(active.map(server=>new Promise(resolve=>{
                server.close(resolve);
                server.closeAllConnections();
            })));
        },
    };
}
