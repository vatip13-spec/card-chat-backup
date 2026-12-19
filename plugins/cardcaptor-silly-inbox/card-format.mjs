// Character Card V1/V2/V3 and PNG metadata. All processing stays in the browser.
export const MAX_FILE = 64 * 1024 * 1024;
const MAX_TEXT = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const signature = new Uint8Array([137,80,78,71,13,10,26,10]);
export const textFields = ['name','description','personality','scenario','first_mes','mes_example','creator_notes','system_prompt','post_history_instructions','creator','character_version'];
export const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
export const clone = x => JSON.parse(JSON.stringify(x));

export function blankCard() {
  return {spec:'chara_card_v2',spec_version:'2.0',data:{...Object.fromEntries(textFields.map(k=>[k,''])),alternate_greetings:[],tags:[],extensions:{}}};
}
// Folder scans need stronger evidence than the permissive legacy card editor.
export function isCharacterCardDocument(raw) {
  if (!isObject(raw)) return false;
  if (/^chara_card_v[23]$/.test(raw.spec ?? '')) return true;
  if (raw.spec || Object.hasOwn(raw, 'entries') || typeof raw.name !== 'string' || !raw.name.trim()) return false;
  const hasTextField = key => Object.hasOwn(raw, key) && typeof raw[key] === 'string';
  return hasTextField('first_mes') || hasTextField('mes_example') ||
    ['description', 'personality', 'scenario'].every(hasTextField);
}
export function cardSourceUrl(card) {
  const extensions=card?.data?.extensions;
  const source=extensions?.cardcaptor_source_url ?? extensions?.janitorai?.url;
  return typeof source==='string'?source:'';
}

export function validateCardSourceUrl(value) {
  if(typeof value==='string'&&value.trim().length<=4096){
    const address=value.trim();
    if(!address)return '';
    if(/^https?:\/\//i.test(address)&&!/[\u0000-\u0020\u007f]/u.test(address)){
      try{
        const url=new URL(address);
        if((url.protocol==='https:'||url.protocol==='http:')&&!url.username&&!url.password)return url.href;
      }catch{}
    }
  }
  throw new Error('http:// 또는 https://로 시작하는 링크를 입력해 주세요.');
}

export function normalize(raw) {
  if (!isObject(raw)) throw new Error('캐릭터카드 JSON 객체가 필요합니다.');
  const modern = typeof raw.spec === 'string' && /^chara_card_v[23]$/.test(raw.spec);
  if (raw.spec && !modern) throw new Error('지원하는 카드 형식은 V1·V2·V3입니다.');
  const source = modern ? raw.data : raw;
  if (!isObject(source) || !['name','description','first_mes','personality','scenario','mes_example'].some(k=>Object.hasOwn(source,k))) throw new Error('캐릭터카드 항목을 찾지 못했습니다. 챗파일이나 로어북 단독 파일인지 확인해 주세요.');
  const card = modern ? clone(raw) : {...blankCard(),data:clone(raw)};
  const d = card.data;
  // Some exports keep alternative greetings only at the top level.
  // An explicit data array (including an empty one) remains authoritative.
  if(modern)for(const k of ['alternate_greetings','group_only_greetings'])if(d[k]==null&&Array.isArray(raw[k]))d[k]=clone(raw[k]);
  for (const k of textFields) {
    if (d[k] == null) d[k] = '';
    if (typeof d[k] !== 'string') throw new Error(`${k} 항목은 텍스트여야 합니다.`);
  }
  for (const k of ['tags','alternate_greetings','group_only_greetings']) {
    if (d[k] == null && (k !== 'group_only_greetings' || card.spec === 'chara_card_v3')) d[k] = [];
    if (d[k] !== undefined && (!Array.isArray(d[k]) || d[k].some(x=>typeof x !== 'string'))) throw new Error(`${k} 항목은 텍스트 배열이어야 합니다.`);
  }
  if (d.extensions == null) d.extensions = {};
  if (!isObject(d.extensions)) throw new Error('extensions 항목은 JSON 객체여야 합니다.');
  // Real cards also encode an absent optional lorebook as null.
  // Preserve that value on export; validate entries only when a book exists.
  if (d.character_book != null) {
    const book = d.character_book;
    if (!isObject(book) || !Array.isArray(book.entries) || book.entries.some(x=>!isObject(x))) throw new Error('내장 로어북의 entries 배열을 확인해 주세요.');
    for (const e of book.entries) {
      if (typeof e.content !== 'string' || !Array.isArray(e.keys) || e.keys.some(x=>typeof x!=='string')) throw new Error('로어북 항목에는 content 텍스트와 keys 배열이 필요합니다.');
    }
  }
  return card;
}
export function importCard(raw,otherSources=[]){
  const card=normalize(raw),sources=[raw,...otherSources];
  for(const source of sources){
    if(!isObject(source))continue;
    const data=isObject(source.data)?source.data:source;
    // Only reconcile metadata belonging to the same character.
    if(typeof data.name==='string'&&data.name!==card.data.name)continue;
    for(const key of ['alternate_greetings','group_only_greetings']){
      for(const value of [data[key],source[key]]){
        if(!Array.isArray(value)||value.some(x=>typeof x!=='string'))continue;
        if(value.length>(card.data[key]?.length||0))card.data[key]=clone(value);
      }
    }
  }
  return card;
}
export function exportCard(card, version='v2') {
  const out = normalize(card);
  out.spec = version === 'v3' ? 'chara_card_v3' : 'chara_card_v2';
  out.spec_version = version === 'v3' ? '3.0' : '2.0';
  if (version === 'v3') {
    out.data.group_only_greetings ??= [];
    if (out.data.character_book) {
      out.data.character_book.extensions ??= {};
      for (const e of out.data.character_book.entries) e.use_regex ??= false;
    }
  }
  // Card exports can carry duplicate V1 fields at the top level.
  for (const k of [...textFields,'tags','alternate_greetings','group_only_greetings','character_book','extensions']) if (Object.hasOwn(out,k) && Object.hasOwn(out.data,k)) out[k] = clone(out.data[k]);
  return out;
}
export function parseJSON(text) {
  if (text.length > MAX_TEXT) throw new Error('카드 텍스트가 너무 큽니다. 최대 32MB까지 열 수 있습니다.');
  try { return normalize(JSON.parse(text.replace(/^\uFEFF/,''))); }
  catch (e) { if (e instanceof SyntaxError) throw new Error('JSON 문법이 올바르지 않습니다. 파일 내용을 확인해 주세요.'); throw e; }
}
const crcTable = Uint32Array.from({length:256},(_,n)=>{for(let k=0;k<8;k++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
export function crc32(bytes) {let crc=0xffffffff;for(const b of bytes)crc=crcTable[(crc^b)&255]^(crc>>>8);return (crc^0xffffffff)>>>0;}
export function concat(parts) {const result=new Uint8Array(parts.reduce((n,x)=>n+x.length,0));let p=0;for(const b of parts){result.set(b,p);p+=b.length;}return result;}
export function pngChunks(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes=new Uint8Array(bytes);
  if (bytes.length > MAX_FILE) throw new Error('PNG 파일은 64MB 이하로 선택해 주세요.');
  if (!signature.every((b,i)=>bytes[i]===b)) throw new Error('올바른 PNG 파일이 아닙니다.');
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength), chunks=[];
  let p=8,ended=false;
  while (p<bytes.length) {
    if(p+12>bytes.length)throw new Error('PNG 파일이 잘려 있습니다.');
    const length=view.getUint32(p);
    if(p+length+12>bytes.length)throw new Error('PNG 데이터 길이가 올바르지 않습니다.');
    const type=String.fromCharCode(...bytes.subarray(p+4,p+8));
    if(crc32(bytes.subarray(p+4,p+8+length))!==view.getUint32(p+8+length))throw new Error('PNG 파일이 손상되었습니다. CRC 확인에 실패했습니다.');
    const data=bytes.subarray(p+8,p+8+length);
    chunks.push({type,data,raw:bytes.subarray(p,p+length+12)});
    p+=length+12;
    if(type==='IEND'){ended=true;break;}
  }
  if(!ended||chunks[0]?.type!=='IHDR'||chunks[0].data.length!==13||chunks.at(-1).data.length!==0||!chunks.some(c=>c.type==='IDAT'))throw new Error('PNG 필수 데이터가 없습니다.');
  return chunks;
}
export function makeChunk(type,data) {
  const bytes=new Uint8Array(data.length+12),view=new DataView(bytes.buffer);
  view.setUint32(0,data.length);bytes.set(encoder.encode(type),4);bytes.set(data,8);
  view.setUint32(data.length+8,crc32(bytes.subarray(4,data.length+8)));
  return bytes;
}
export function encode64(bytes) {let s='';for(let p=0;p<bytes.length;p+=0x8000)s+=String.fromCharCode(...bytes.subarray(p,p+0x8000));return btoa(s);}
export function decode64(text) {const s=atob(text.replace(/\s/g,''));return Uint8Array.from(s,c=>c.charCodeAt(0));}
const keyword = c => {
  if(!['tEXt','zTXt','iTXt'].includes(c.type))return '';
  const end=c.data.indexOf(0);
  return end<0?'':String.fromCharCode(...c.data.subarray(0,Math.min(end,80))).toLowerCase();
};
async function inflate(bytes) {
  if(typeof DecompressionStream==='undefined')throw new Error('압축 카드 메타데이터를 읽으려면 최신 브라우저가 필요합니다.');
  const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const parts=[];let length=0;
  try {while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>MAX_TEXT)throw new Error('압축을 푼 카드 내용이 32MB를 초과합니다.');parts.push(value);}}
  catch(e){await reader.cancel().catch(()=>{});throw e;}
  return concat(parts);
}
async function chunkText(c) {
  let p=c.data.indexOf(0)+1;
  if(!p)throw new Error('PNG 텍스트 키가 없습니다.');
  if(c.type==='tEXt')return decoder.decode(c.data.subarray(p));
  if(c.type==='zTXt') {
    if(c.data[p++]!==0)throw new Error('지원하지 않는 PNG 압축 방식입니다.');
    return decoder.decode(await inflate(c.data.subarray(p)));
  }
  const compressed=c.data[p++],method=c.data[p++];
  if(compressed>1||method!==0)throw new Error('PNG 국제 텍스트 형식이 올바르지 않습니다.');
  for(let i=0;i<2;i++){const end=c.data.indexOf(0,p);if(end<0)throw new Error('PNG 국제 텍스트 헤더가 손상되었습니다.');p=end+1;}
  return decoder.decode(compressed?await inflate(c.data.subarray(p)):c.data.subarray(p));
}
export async function readPNG(bytes) {
  const chunks=pngChunks(bytes),candidates=chunks.filter(c=>['ccv3','chara'].includes(keyword(c))).sort((a,b)=>(keyword(a)==='ccv3'?0:1)-(keyword(b)==='ccv3'?0:1));
  if(!candidates.length){
    const error=new Error('이미지만 있고 캐릭터카드 정보가 없습니다. 사진으로 쓰시려면 ‘사진 추가’를 이용해 주세요.');
    error.code='NO_CHARACTER_CARD_METADATA';
    throw error;
  }
  let lastError;const parsed=[];
  for(let i=0;i<candidates.length;i++){
    try{const value=await chunkText(candidates[i]),json=value.trim().startsWith('{')?value:decoder.decode(decode64(value));const card=parseJSON(json),raw=JSON.parse(json.replace(/^\uFEFF/,''));parsed.push({card,raw,index:i});}catch(e){lastError=e;}
  }
  if(parsed.length){
    const first=parsed[0],card=importCard(first.raw,parsed.slice(1).map(x=>x.raw)),warnings=[];
    if(first.index>0)warnings.push('V3 정보를 읽지 못해 V2 정보로 열었습니다. 원본 파일도 보관해 주세요.');
    if((card.data.alternate_greetings?.length||0)>(first.card.data.alternate_greetings?.length||0))warnings.push(`PNG 메타데이터를 함께 확인해 대체 첫 메시지 ${card.data.alternate_greetings.length}개를 읽었습니다.`);
    return {card,warning:warnings.join('\n')};
  }
  throw new Error(`PNG의 캐릭터 정보를 읽지 못했습니다. ${lastError?.message||''}`);
}
export function writePNG(image,card,version='v2') {
  const chunks=pngChunks(image),out=exportCard(card,version),parts=[signature];
  const textChunk=(key,value)=>makeChunk('tEXt',concat([encoder.encode(key),new Uint8Array([0]),encoder.encode(encode64(encoder.encode(JSON.stringify(value))))]));
  for(const c of chunks){
    if(['chara','ccv3'].includes(keyword(c)))continue;
    if(c.type==='IEND'){
      parts.push(textChunk('chara',exportCard(out,'v2')));
      if(version==='v3')parts.push(textChunk('ccv3',out));
    }
    parts.push(c.raw);
  }
  return concat(parts);
}
export function splitTranslation(text,maxBytes=3600) {
  // Keep URL-encoded text short enough for a normal browser link, including CJK.
  const parts=[];let buffer='',size=0;
  for(const char of text){const n=encodeURIComponent(char).length;if(size+n>maxBytes&&buffer){parts.push(buffer);buffer='';size=0;}buffer+=char;size+=n;}
  if(buffer)parts.push(buffer);
  return parts.length?parts:[''];
}
