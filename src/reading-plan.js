import { beginRawDebug, rawDebugError } from './raw-debug.js';
export function publishedStory(raw) {
    const content = /<content(?:\s[^>]*)?>([\s\S]*?)(?:<\/content\s*>|$)/iu.exec(raw)?.[1] ?? raw;
    // Only narration and inline typography belong in a reading request. Non-prose
    // metadata may contain nested blocks.
    const hidden = [];
    let plain = '', position = 0;
    for (const tag of content.matchAll(/<(\/?)([\p{L}_][\p{L}\p{N}_:-]*)(?:\s[^<>]*?)?\s*(\/?)>/gu)) {
        if (!hidden.length) plain += content.slice(position, tag.index);
        position = tag.index + tag[0].length;
        const name = tag[2].toLowerCase();
        if (tag[1]) {
            const closing = hidden.lastIndexOf(name);
            if (closing >= 0) hidden.length = closing;
            if (!hidden.length && /^(p|div|li|blockquote)$/u.test(name)) plain += '\n';
        } else if (name === 'br') {
            if (!hidden.length) plain += '\n';
        } else if (!tag[3] && !/^(?:content|p|div|span|b|strong|i|em|ruby|u|li|ol|ul|blockquote|a|img|hr)$/u.test(name)) {
            hidden.push(name);
        }
    }
    if (!hidden.length) plain += content.slice(position);
    const pieces = [];
    const add = (name, text) => {
        if (!name) text = text.replace(/^[ \t]*>+(?=\s|[\p{L}“「『])/u, '');
        text = text.replace(/^[ \t]*(?:#{1,6}|>)\s+/gmu,'').replace(/\*\*([^*]+)\*\*/gu,'$1').trim();
        if (text) pieces.push({ name, text });
    };
    for (const line of plain.split(/\r?\n/u)) {
        let from = 0;
        for (const match of line.matchAll(/\[(UNKNOWN\|(?:男声|女声)|[^|[\]\n]{1,40})\|([^|[\]]+?)\]/gu)) {
            add('',line.slice(from,match.index));
            const who = match[1].trim();
            add(who,match[2]);
            from = match.index + match[0].length;
        }
        add('',line.slice(from));
    }
    return pieces;
}

export function readingUnits(pieces) {
    const units = [];
    for (const [anchor, piece] of pieces.entries()) {
        const push = (text, offset, dialogue) => {
            if (text.trim()) units.push({ anchor, offset, text, name: piece.name || '', dialogue });
        };
        if (piece.name) {
            push(piece.text, 0, true);
            continue;
        }
        // Unquoted speech introduced by a verb and colon ends at its first
        // sentence boundary. Keep the attribution and the following prose.
        function prose(text, base) {
            let end = 0;
            for (const m of text.matchAll(/(?:说(?:道)?|问(?:道)?|答(?:道)?|喊(?:道)?|叫(?:道)?|嚷(?:道)?|回应|提醒)[：:][ \t]*([^。！？!?；;\n]+[。！？!?；;]*)/gu)) {
                const start = m.index + m[0].length - m[1].length;
                push(text.slice(end,start), base+end, false);
                push(m[1], base+start, true);
                end = start + m[1].length;
            }
            push(text.slice(end),base+end,false);
        }
        let offset = 0;
        for (const quote of piece.text.matchAll(/“[^”]+”|「[^」]+」|『[^』]+』|"[^"\n]+"/gu)) {
            prose(piece.text.slice(offset, quote.index), offset);
            push(quote[0], quote.index, true);
            offset = quote.index + quote[0].length;
        }
        prose(piece.text.slice(offset), offset);
    }
    return units;
}

export function splitSpeech(text, limit, keepWhitespace=false) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('单次字符数必须为正整数。');
    const parts = [];
    let current = [];
    for (const sentence of text.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|[。！？!?；;\n]+/gu) || []) {
        const chars = Array.from(sentence);
        if (current.length && current.length + chars.length > limit) {
            parts.push(current.join(''));
            current = [];
        }
        for (const ch of chars) {
            if (current.length === limit) {
                parts.push(current.join(''));
                current = [];
            }
            current.push(ch);
        }
    }
    if (current.length) parts.push(current.join(''));
    return keepWhitespace ? parts : parts.filter(part => part.trim());
}

export function readPath(object, path) {
    let value = object;
    for (const key of path.split('.').filter(Boolean)) {
        if (!value || !Object.hasOwn(value, key)) return undefined;
        value = value[key];
    }
    return value;
}

function peopleTable(variables, path) {
    const address=path.trim();
    if(!address || address.split('.').some(key=>!key))return null;
    const value = readPath(variables,address);
    return value && typeof value === 'object' ? value : null;
}

function designVoiceTarget(character,presetId) {
    if(['女声','男声','中性声线'].includes(character.voiceTarget))return character.voiceTarget;
    if(presetId==='female')return '女声';
    if(presetId==='male')return '男声';
    const gender=String(character.gender || '').normalize('NFKC').trim().toLowerCase();
    if(/^(?:女|女性|女声|女性角色|female|woman|f|♀)$/u.test(gender))return '女声';
    if(/^(?:男|男性|男声|男性角色|male|man|m|♂)$/u.test(gender))return '男声';
    return '';
}

function characterGender(local, fromArchive) {
    const archived=typeof fromArchive==='string' ? fromArchive.trim().slice(0,80) : '';
    if(local?.gender && local.genderSource!=='archive')return local.gender;
    return archived || local?.gender || '';
}

function guestVoice(name,person,suggestion){
    if(name==='UNKNOWN|男声' || name==='默认男声')return 'UNKNOWN|男声';
    if(name==='UNKNOWN|女声' || name==='默认女声')return 'UNKNOWN|女声';
    const target=designVoiceTarget({voiceTarget:person?.voiceTarget,gender:person?.profile?.gender});
    if(target)return target==='中性声线'?'UNKNOWN':'UNKNOWN|'+target;
    // Only an explicit descriptive speaker label counts here. A name, profession
    // or mention of someone else in the dialogue does not identify this voice.
    const label=String(name||'').trim().replace(/^(?:(?:一位|一名|一个|路过|过路|陌生|无名|神秘|年轻|年迈)的?)*/u,'');
    const match=/^([男女])(?:声|子|人|孩(?:子)?|性|路人|旅人|旅客|客人|守卫|侍卫|村民|摊主|商贩|店员)$/u.exec(label);
    if(match)return 'UNKNOWN|'+match[1]+'声';
    return suggestion==='UNKNOWN|男声' || suggestion==='UNKNOWN|女声' ? suggestion : 'UNKNOWN';
}

function conflictsWithVoiceTarget(target,description) {
    const male=/男声|男[高中低]音|男性嗓音|\bmale voice\b/iu.test(description);
    const female=/女声|女[高中低]音|女性嗓音|\bfemale voice\b/iu.test(description);
    return target==='女声' && male || target==='男声' && female || target==='未指定' && (male || female);
}

export function candidatePeople(variables, path, units, profiles) {
    const body = units.map(unit => unit.name + ' ' + unit.text).join('\n');
    const table = peopleTable(variables, path) || {};
    const candidates = new Map();
    const add = (name, data) => {
        if (!name || candidates.has(name)) return;
        const info = data && typeof data === 'object' ? data : {};
        const local=profiles.find(p=>p.name===name);
        const gender=characterGender(local,info.gender || info.性别);
        candidates.set(name, { name, identity: String(info.identity || info.relationship || info.身份 || '').slice(0,120),
            aliases: local?.aliases || [],...(gender && {gender}) });
    };
    const byName = Array.isArray(table)
        ? Object.fromEntries(table.filter(p=>typeof (p?.姓名 || p?.name)==='string').map(p=>[p.姓名 || p.name,p]))
        : table;
    for (const unit of units) if (unit.name) add(unit.name, byName[unit.name]);
    for (const [name, data] of Object.entries(byName)) {
        if (name && body.includes(name)) add(name, data);
    }
    for (const p of profiles) if ([p.name, ...p.aliases].some(n => n && body.includes(n))) add(p.name, byName[p.name]);
    return [...candidates.values()];
}


export function fishTags(value) {
    if(!Array.isArray(value))return [];
    return [...new Set(value.slice(0,12).flatMap(tag=>{
        const label=typeof tag==='string' ? tag.trim().toLowerCase() : '';
        return /^[a-z][a-z0-9 ,'’-]{0,47}$/u.test(label) && !/^speaker(?:\s|$)/u.test(label) ? [label] : [];
    }))].slice(0,6);
}

export function legacyFishTags(value) {
    const source=String(value || '').trim();
    return /^(?:\s*\[[^\[\]\r\n]+\])+\s*$/u.test(source)
        ? fishTags([...source.matchAll(/\[([^\]]+)\]/gu)].map(match=>match[1]))
        : [];
}

function roleFishTags(profile) {
    return Array.isArray(profile?.voiceGuide?.fishTags)
        ? fishTags(profile.voiceGuide.fishTags)
        : fishTags([...String(profile?.voiceGuide?.description ?? profile?.designDescription ?? '').matchAll(/\[([^\]\r\n]+)\]/gu)].map(match=>match[1]));
}

function speechLiteral(text) {
    return text.replaceAll('[','［').replaceAll(']','］');
}

function fishText(text,voiceTags,legacyTone='') {
    const tags=[...new Set([...fishTags(voiceTags),...legacyFishTags(legacyTone)])];
    return tags.map(tag=>'['+tag+'] ').join('')+speechLiteral(text);
}

function fishTranscript(value, original) {
    if(typeof value!=='string' || !value.trim())return null;
    const parts=value.trim().split(/\[([^\[\]\r\n]{1,48})\]/u);
    let tags=0;
    const words=[];
    for(const [i,part] of parts.entries()){
        if(i%2){
            if(!fishTags([part]).length || ++tags>24)return null;
        }else{
            if(/[\[\]]/u.test(part))return null;
            words.push(part);
        }
    }
    const spoken=words.join('').trim();
    const separated=words.map((part,i)=>i?part.replace(/^ /u,''):part).join('').trim();
    if(original!==undefined){
        const expected=speechLiteral(original).trim();
        return expected && (spoken===expected || separated===expected) ? original.trim() : null;
    }
    return spoken || null;
}

const voxInlineTags = [
    'laughing', 'sigh', 'Uhm', 'Shh',
    'Question-ah', 'Question-ei', 'Question-en', 'Question-oh',
    'Surprise-wa', 'Surprise-yo', 'Dissatisfaction-hnn'
];

export function speechTts(input) {
    function fields(value){
        const text=typeof value?.text==='string' ? value.text.trim() : '';
        const instructions=typeof value?.instructions==='string' ? value.instructions.trim() : '';
        return {...(text && {text}),...(instructions && {instructions})};
    }
    const tts=fields(input);
    if(Array.isArray(input?.segments) && input.segments.length){
        const segments=Array.from(input.segments,fields);
        if(segments.every(segment=>segment.text))tts.segments=segments;
    }
    if(tts.text || tts.instructions || tts.segments)return tts;
}

function speechSynthesisRows(row){
    const tts=row.tts;
    if(!tts?.segments?.length)return [row];
    return tts.segments.map(segment=>({...row,tts:{
        ...(tts.instructions && {instructions:tts.instructions}),...segment
    }}));
}

function splitPreparedSpeech(text,limit) {
    if(Array.from(text).length<=limit)return [text];
    const cues=[];
    let removed=0;
    const spoken=text.replace(/\[[^\[\]\r\n]+\]|\([^()\r\n]+\)/gu,(tag,index)=>{
        cues.push({offset:index-removed,length:tag.length});
        removed+=tag.length;
        return '';
    });
    const parts=spoken.split('\n').flatMap(line=>splitSpeech(line,limit));
    if(parts.length<=1)return [text];
    let spokenEnd=0, textEnd=0, cueIndex=0, cueLength=0;
    // Slice the model's own text at spoken boundaries, leaving cues intact.
    return parts.map((part,index)=>{
        const offset=spoken.indexOf(part,spokenEnd);
        spokenEnd=offset+part.length;
        while(cueIndex<cues.length && cues[cueIndex].offset<spokenEnd){
            cueLength+=cues[cueIndex].length;
            cueIndex++;
        }
        const end=index===parts.length-1 ? text.length : spokenEnd+cueLength;
        const chunk=text.slice(textEnd,end);
        textEnd=end;
        return chunk;
    });
}

function splitSpeechSegments(row,limit) {
    return speechSynthesisRows(row).flatMap(part=>splitSpeechRow(part,limit));
}

function splitSpeechRow(row,limit) {
    if(row.tts?.text)return splitPreparedSpeech(row.tts.text,limit).map(text=>
        text===row.tts.text ? row : {...row,tts:{...row.tts,text}});
    let end=0;
    return splitSpeech(row.text,limit).map(text=>{
        const at=row.text.indexOf(text,end);
        end=at+text.length;
        return {...row,text,offset:(row.offset||0)+at};
    });
}

export function finishPlan(units, answer, mode, candidates, meeting=false, guideBooks=null, storySpeaker=false) {
    const rows = new Map();
    for (const row of answer) {
        if (!Number.isInteger(row?.id) || row.id < 0 || row.id >= units.length || rows.has(row.id)) {
            throw new Error('提取结果的段号有误，请重试。');
        }
        rows.set(row.id, row);
    }
    const known = new Set(candidates.map(person => person.name));
    const names = storySpeaker ? new Set(candidates.flatMap(person=>[person.name,...(person.aliases || [])])) : known;
    function resolve(unit, row) {
        const label = typeof row.speaker === 'string' ? row.speaker.trim().slice(0,64) : null;
        const anonymous = ['UNKNOWN|男声','UNKNOWN|女声','UNKNOWN'].includes(label);
        const knownLabel = label && (names.has(label) || units.some(u => u.text.includes(label) || u.name === label));
        // A localized spelling can fall back to the request's candidate reference.
        // An explicit narrator, unknown speaker, or known name takes priority.
        const mightNeedRef = label===null || (label && label!=='旁白' && !anonymous && !knownLabel);
        const referenced = storySpeaker && mightNeedRef && Number.isInteger(row.speakerRef)
            ? candidates[row.speakerRef] : null;
        const tts=speechTts(row.tts);
        const language=String(row.language || '').slice(0,32);
        const targetLanguage=language.toLowerCase().split('-')[0];
        // Some providers localize the name and omit the candidate reference.
        // Fall back to an explicit attribution only if the translated row agrees
        // with that character's configured language.
        const attributed = storySpeaker && mightNeedRef && label && unit.name &&
            targetLanguage && (tts?.text || tts?.segments?.length)
            ? candidates.find(person=>person.name===unit.name &&
                person.language?.toLowerCase().split('-')[0]===targetLanguage)
            : null;
        const identified = referenced?.language ? referenced : attributed;
        const actor = identified?.name || label || '';
        const modelSpeaker = storySpeaker && (label!==null || Boolean(identified));
        const named = knownLabel || Boolean(identified);
        const dialogue = (!modelSpeaker && unit.dialogue) || Boolean(actor && actor !== '旁白');
        let speaker = (!modelSpeaker && unit.name) || (dialogue ? (anonymous || named ? actor : 'UNKNOWN') : '');
        const cast=typeof row.cast==='string' ? row.cast : row.cast?.type;
        if(meeting && (['transient','uncertain'].includes(cast) || (!cast && anonymous))){
            const dossier=candidates.find(c=>(c.name===unit.name || c.signature===unit.name) && c.speakerId===unit.speakerId);
            if(!dossier?.bound && !dossier?.profile?.companion){
                speaker=guestVoice(unit.name,dossier,actor);
            }
        }
        if (/^(?:一个|一名|一位)?(?:陌生|无名|神秘)?(?:男人|男子|男声)$/u.test(speaker)) speaker='UNKNOWN|男声';
        if (/^(?:一个|一名|一位)?(?:陌生|无名|神秘)?(?:女人|女子|女声)$/u.test(speaker)) speaker='UNKNOWN|女声';
        if (/^(?:陌生人|未知|不明声音|某人)$/u.test(speaker)) speaker=anonymous ? actor : 'UNKNOWN';
        let alias='',aliasFor='';
        if(modelSpeaker){
            const proposed=typeof row.alias === 'string' ? row.alias.trim() : '';
            if(speaker && !speaker.startsWith('UNKNOWN') && known.has(speaker) &&
                proposed && proposed.length<=64 && normalizedName(proposed)!==normalizedName(speaker) &&
                (proposed===unit.name || unit.text.includes(proposed))){
                alias=proposed;
                aliasFor=speaker;
            }
        }else if(unit.name && actor!==unit.name && known.has(actor) && !speaker.startsWith('UNKNOWN')){
            aliasFor=actor;
        }
        const summary = typeof row.summary === 'string' ? row.summary.trim() : '';
        const canShorten = mode === 'summary' && !dialogue && !/[“”「」『』"]/u.test(unit.text) && summary && summary.length < unit.text.length;
        let guide;
        if(guideBooks && cast==='recurring' && !aliasFor && speaker && !speaker.startsWith('UNKNOWN') && speaker!=='旁白'){
            const who=candidates.find(c=>(c.name===speaker || c.signature===speaker) && c.speakerId===unit.speakerId);
            const g=row.voiceGuide;
            if(who && who.guideOrigin!=='manual' && typeof g?.basis==='string' && typeof g.description==='string' && typeof g.dailyTone==='string'){
                const evidence=g.basis.trim();
                const material=[who.roleNotes,...Object.values(who.profile||{}),...guideBooks.filter(b=>b.speaker===who.name && b.speakerId===who.speakerId).map(b=>b.text)];
                const target=designVoiceTarget({gender:who.profile?.gender,voiceTarget:who.voiceTarget});
                if(evidence.length>=2 && evidence.length<=240 && material.some(v=>typeof v==='string' && v.includes(evidence)) && g.description.trim() && g.dailyTone.trim()
                    && (!target || !g.voiceTarget || target===g.voiceTarget) && !conflictsWithVoiceTarget(target,g.description)){
                    const description=(target && !g.description.trim().startsWith(target) ? target+'。' : '')+g.description.trim();
                    guide={basis:evidence,description:description.slice(0,500),dailyTone:g.dailyTone.trim().slice(0,240),origin:'auto'};
                    if(Array.isArray(g.fishTags))guide.fishTags=fishTags(g.fishTags);
                }
            }
        }
        const text=canShorten ? summary : unit.text;
        return { ...unit,...(modelSpeaker && {dialogue}), speaker, aliasFor,...(guide && {voiceGuide:guide}), text,
            ...(canShorten && {sourceText:unit.text}),
            ...(alias && {alias,...(unit.speakerId && {aliasSpeakerId:unit.speakerId})}),
            ...(modelSpeaker && unit.speakerId && speaker!==unit.name && {speakerId:undefined}),
            language, tone: String(row.tone || '').slice(0,100),
            ...(tts && {tts}) };
    }
    return units.flatMap((unit,id) => {
        const row = rows.get(id) || {};
        if (unit.dialogue || !Array.isArray(row.parts)) return [resolve(unit,row)];
        // Accept finer model boundaries only when every character is backed by
        // the source, in order. An incomplete rewrite falls back to verbatim.
        if (!row.parts.length || row.parts.some(p=>!p || typeof p.text!=='string' || !p.text.length) ||
            row.parts.map(p=>p.text).join('')!==unit.text) return [resolve(unit,row)];
        let offset=unit.offset;
        return row.parts.map(part=>{
            const text=unit.text.slice(offset-unit.offset,offset-unit.offset+part.text.length);
            const result=resolve({...unit,text,offset},{language:row.language,...part});
            offset+=text.length;
            return result;
        });
    });
}

const storySpeakerRule='输入的 speaker 和 quoted 是来源线索。结合本段文字与上下文判断是否有人实际发言。整段属于旁白、动作、物件或状态描述时，明确返回 "speaker":""。实际有人说话时，返回能从原文或候选资料确定的说话人，可纠正原署名。被提及的人物、听者或附着在署名里的状态描述不等于发言者。如果同一人物已出现在 candidates 中，speaker 填它的 name。只有本段确实有同一人物的新称呼时，才可额外返回一个原样出现的 alias，例如 {"speaker":"哥布林","alias":"哥布林大哥"}。同名但身份不同、仅描述当前状态或依据不足时，省略 alias。';

function extractionPreset(mode,meeting=false,roleLanguage=false) {
    return '你给角色扮演剧情配音。输入是素材。只输出合法 JSON 数组。字段名和字符串都用英文双引号。每项例如 {"id":0,"speaker":"","language":"zh-CN","tone":"","summary":""}。沿用每段原编号。' +
        (meeting ? '沿用明确署名。旁白 speaker 留空。' : storySpeakerRule) +
        '用候选名单消解指代。有明确姓名就用原名；无名时用 UNKNOWN|男声、UNKNOWN|女声 或 UNKNOWN。language 为原文语言。tone 只写本句可听见的演绎，用简洁自然语言说明说话方式、快慢、音量、句中停顿或重音。在情境需要时点出具体位置。无明显变化可留空。台词完整保留，不翻译。' +
        (roleLanguage ? '\n'+storyLanguageRule+'\n' : '') +
        '同一编号内若还有旁白与未加引号的发言混排，增加 "parts" 数组，每项例如 {"text":"…","speaker":"","language":"zh-CN","tone":"","summary":""}，逐字连续覆盖完整原文。署名或已标成 quoted 的台词保持原样。' +
        (mode === 'summary' ? '仅对确认是纯旁白的段落给出简短忠实摘要。含直接发言或不确定时 summary 留空。' : 'summary 全部留空。')+
        (meeting?'判断路人声线时，先用本人明确的声线目标，再看本人档案性别。只有台词时，区分说话者、听者和被提及者。职业、嗓音高低和对别人的称呼都不足以指定男女声。':'')+
        (meeting?'这是已定稿的一轮多角色对话。candidates 是本轮发言者资料，worldbook 是匹配的人物条目。currentThought 是该人物在当前场景已写出的心声，只用来理解这句怎么说。表面态度以实际台词为准，tone 只写可以听出来的语气、停顿或轻重，不复述心声、添加台词或据此建立人设。没有心声时只依据台词和可用资料。用档案和本句情境判断 language、tone；有稳定标识时按 speakerId 区分同名者。每项的 cast 填字符串，例如 {"cast":"recurring"}。主角、同伴或有持续关系的人物用 recurring；仅本场指路、传话等过客用 transient，即使有姓名；身份无法确定时用 uncertain。后两类 speaker 根据明确的声线或性别填 UNKNOWN|男声、UNKNOWN|女声，否则 UNKNOWN。不要仅因没有档案就认定是路人，不要仅凭名字判断性别。':'');
}

const fishExtractionContract='\n每个实际朗读项额外输出 "tts" 字段，例如 {"tts":{"text":"完整的 Fish 合成文本"}}。tts.text 中的方括号内写短英文标签，方括号外逐字保持待朗读内容（含标点，原文的 ASCII 方括号转为全角）。有 parts 时，每项各写自己的 tts。仅纯旁白采用 summary 时按 summary 标注。句首沿用该人物已有的 fishTags，旁白和无名人物可查 defaultVoices，按需要把 [whispering]、[short pause]、[emphasis] 等标签放到对应词句前。无表演变化时保留原文。不要加入角色名、解释、括号外的音色说明或虚构台词。连续的标签可直接贴在词句前。若同时返回 voiceGuide，可附长期英文标签数组 fishTags。';
const naturalExtractionContract='\n每个实际朗读项返回 "tts" 字段，例如 {"tts":{"instructions":"最终演绎指令","text":"完整的合成文本"}}。tts.text 返回待朗读的原文，纯旁白采用 summary 时返回该摘要。把该角色已有的听感声线、日常说话习惯与此刻的音量、速度、停顿、情绪变化等合成一段简洁自然的指令。旁白和无名人物可查 defaultVoices。稳定声线在前，本句具体演绎在后。只保留实际能听出来的要求，优先突出本句最重要的变化。资料、角色履历、内心独白和台词保留在各自字段。没有根据的听感要求可以省略。';

const voxExtractionContract='\n每个实际朗读项给出 "tts" 字段，例如 {"tts":{"instructions":"本句的最终演绎指令","text":"完整的 VoxCPM2 合成文本"}}，parts 中的每项也按自己的场景生成。先判断当句真正需要的语气、速度、停顿和轻重。用人物或默认声线的 voiceStyle 补充仍适合本句的日常习惯，再写场景所需的变化。两者冲突时只保留场景需要的演法，例如平时慢条斯理、此刻急着警告，就写急促的警告，不要求慢速。参考录音负责音色；指令只写怎么说，不写性别、听觉年龄、音区、嗓音质感、人物资料或台词本身。使用一段简洁的纯文字，不加外层括号或字段标题。';

const voxInlineRule='tts.text 是完整的 VoxCPM2 合成文本。使用原台词或旁白原文，纯旁白采用 summary 时改用该摘要。按场景可在对应位置少量插入这些标签：'+
    voxInlineTags.map(tag=>'['+tag+']').join('、')+'。不要新增标签、使用圆括号作行内指令或为标签添加空格。除插入标签和把原有半角方括号转为全角外，保留待朗读文字、标点和空白。没有合适的标签时直接返回待朗读文本。';

function voxStoryExtractionPreset(mode,roleLanguage=false) {
    return [
        '你给角色扮演剧情配音（适配 VoxCPM2 可控克隆模式）。输入是素材。只输出合法 JSON 数组。字段名和字符串都用英文双引号。每项包含 id、speaker、language、tone、summary 和 tts，混排时可加 parts。',
        '',
        '### 一、角色归属与基础字段',
        '1. paragraphs 是输入的正文段落。每个输入 id 按原编号返回一次。'+storySpeakerRule,
        '2. 用 candidates（人物资料）、本段的 people（匹配的人名）和 previous（前文）辅助判断实际说话的人。previous 仅用于消解指代。确定姓名时填原名，无名时填 UNKNOWN|男声、UNKNOWN|女声 或 UNKNOWN。只有依据明确时才指定男女声。不要将听者、被提及者或其他在场人物当作发言人。',
        '3. language 填原文语言代码，如 zh-CN、en、ja。插件按 id 核对待朗读文字。保持台词原样，不翻译，也不将前文或相邻段落的台词移入本段。',
        '4. 同一编号内若有旁白与未加引号的发言混排，可增加 "parts" 数组，每项例如 {"text":"…","speaker":"","language":"zh-CN","tone":"","summary":"","tts":{"instructions":"","text":"…"}}。按顺序拼接各项外层 text 必须逐字等于此段原文，包括标点和空白。已有署名或标为 quoted 的台词保持原样，跳过拆分。同一个人前后语气变化可以留在同一份 tts.text 里，不需要为此拆 parts。',
        mode==='summary'
            ? '5. 当前模式为「旁白摘要加完整对话」。仅对确定是纯旁白的段落或 parts 项填写简短、忠实且比原文短的 summary。含对白或无法确定时留空。若生成摘要，按摘要实际朗读的内容设计语气。'
            : '5. 当前模式为「原文朗读」。所有 summary 都留空字符串。',
        '',
        '### 二、当句语气和 VoxCPM2 演绎指令',
        '每个实际朗读项，包括 parts 中的每一项，都填写 "tone" 和 "tts" 字段，结构例如 {"tone":"","tts":{"instructions":"…","text":"…"}}。',
        '1. tone 只写本句可听见的变化，如语速、音量、停顿、重音或发声方式。场景需要时可用「隔着门压低声音喊」之类的描述。无明确的演绎变化时留空。',
        '2. tts.instructions 是插件直接交给 VoxCPM2 节点 control_instruction 的整段演绎指令，直接写自然语言，内容不加括号，允许留空。先判断整段需要怎样说，再从该人物或 defaultVoices 中对应默认声线的 voiceStyle（平时的说话习惯）保留适合本句的部分。场景需求优先，只舍弃与场景冲突的习惯。例如角色平时慢条斯理，此刻急着警告，就写「急促地压低声音警告」，仍可保留相容的「句尾轻收」。',
        '3. 参考音频负责提供音色。指令只写可听见的演法，如语速、停顿、音量、重音、呼吸、发声动作。省略性别、年龄感、音区、嗓音质感、无声动作、人物背景和台词正文。',
        '4. 使用一行连贯的中文短语，可用逗号分隔，长度目标约为 12 到 35 个汉字。演绎指令放在合法的 JSON 字符串中，字符串内容不加圆括号、重复引号、字段标题或换行。节点会负责加外层圆括号，参考音频和台词由插件另传。',
        '5. tts.text 返回完整的待朗读文字。采用旁白摘要时用 summary 作为底稿，其他情况用原文。需要叹气、笑声等副语言表现时，用 [sigh]、[laughing] 这类方括号标签，放在实际发生的位置。同一段可以放多个标签（这两个只是示例，不限固定名单）。行内 () 目前仅用于显式实验，不要把它当成已经验证的逐句语气控制指令。除插入标签和把原有半角方括号转为全角外，完整保留待朗读文字、标点和空白。',
        ...(roleLanguage ? [storyLanguageRule] : []),
        '6. 同一个朗读项需要分次合成时，可以给出 tts.segments，按朗读顺序列出每次合成的 text 和可选的 instructions。示例 {"tts":{"segments":[{"text":"我还以为你不来了……","instructions":"低声说，有些失落"},{"text":"太好了！","instructions":"语气转为轻快"}]}}。各段使用同一角色和参考录音，连起来覆盖实际要读的全文。分段用的文字也可以在相应位置加演绎标记。用 tts.segments 时，无须再返回完整 tts.text；某段未写 instructions 时可沿用顶层 tts.instructions。',
        '',
        '### 三、输出示例',
        '只参考结构和粒度，按实际输入生成。只输出 JSON 数组。',
        '[',
        '  {"id":0,"speaker":"林舟","language":"zh-CN","tone":"先叹气，后转为轻快","summary":"","tts":{"instructions":"开头低声说，后半句转为轻快","text":"[sigh]我还以为你不来了。[laughing]太好了，你终于到了！"}},',
        '  {"id":1,"speaker":"","language":"zh-CN","tone":"平缓叙述","summary":"","tts":{"instructions":"语速平稳从容，句间停顿自然","text":"走廊又安静了下来。"}}',
        ']'
    ].join('\n');
}

function extractionOverride(settings) {
    const variant=settings.meeting?'meeting':settings.mode==='summary'?'summary':'original';
    return settings.promptPreset?.systems?.[variant];
}

const storyLanguageRule=[
    '【角色默认语言】先用输出的 speaker 匹配 candidates 中的角色名或别名。匹配角色明确配置了 language 时，speaker 原样复制 candidates 中的 name（保留原字形和简繁），并返回该候选的数字 speakerRef；tts.text 使用该角色的 language；若使用 tts.segments，则每项 text 遵循同一语言。目标语言与原文不同时，把人物说出口的台词译成自然的目标语言，这一条优先于预设中通用的保留原文、禁止翻译和填写原语言要求。输出项的 language 填实际朗读的语言代码，例如 ja、zh-CN。段号、人物标识和用于对齐的 parts[].text 按原来的规则保留。旁白、身份不明或角色未配置 language 时，继续遵循预设的原文或摘要规则。',
    '逐项核对 tts.text 或 tts.segments[].text 里的台词确实用了目标语言；只改 language 字段或只换简繁体都没有完成翻译。同一批里的角色可以各用自己的语言。',
    '语言示例仅展示相关字段，实际结果继续按当前预设补齐其他必需字段。候选「竹音」的 language 为 ja、speakerRef 为 0，「许远」的 language 为 en、speakerRef 为 1。三段原文依次是竹音说「请等我一下。」、许远说「我来开门。」和旁白「雨还在下。」。',
    '[{"id":0,"speaker":"竹音","speakerRef":0,"language":"ja","tts":{"text":"ちょっと待ってください。"}},{"id":1,"speaker":"许远","speakerRef":1,"language":"en","tts":{"text":"I’ll open the door."}},{"id":2,"speaker":"","language":"zh-CN","tts":{"text":"雨还在下。"}}]'
].join('\n');

function insertStoryLanguageRule(prompt) {
    if(prompt.includes(storyLanguageRule))return prompt;
    const lines=prompt.split('\n');
    const field=/^[ \t]*(?:\d+[.)、][ \t]*|[-*][ \t]+)?[\x60*"“「]*(?:tts\.text|language)\b/iu;
    const at=lines.findIndex(line=>field.test(line));
    const insertion=at>=0 && at<lines.length-1 ? at+1 : Math.max(0,at);
    lines.splice(insertion,0,storyLanguageRule);
    return lines.join('\n');
}

function extractionSystem(settings, hasRoleLanguage) {
    const roleLanguage=settings.storyBatch && !settings.meeting && hasRoleLanguage!==false;
    const override=extractionOverride(settings);
    if(override)return roleLanguage && hasRoleLanguage ? insertStoryLanguageRule(override) : override;
    const guidance=settings.promptPreset?.extraction;
    const supplement=guidance?'\n配音方案的本句语气要求：'+guidance:'';
    if(settings.voxPerformance && settings.engine!=='fish' && !settings.meeting)
        return voxStoryExtractionPreset(settings.mode,roleLanguage)+supplement;
    const contract=settings.engine==='fish'?fishExtractionContract:settings.voxPerformance?voxExtractionContract+'\n'+voxInlineRule:naturalExtractionContract;
    const maintain=settings.meeting && settings.autoGuide==='on';
    const guideRule=' 对有持续关系且有档案依据的 recurring 发言者，可在其首项附声音设定，结构例如 {"voiceGuide":{"voiceTarget":"…","basis":"…","description":"…","dailyTone":"…"}}。第一项 voiceTarget 为女声、男声、中性声线或未指定。优先沿用本人明确的 voiceTarget，其次参考明确的性别或声线资料。缺少依据时保留未指定。basis 须逐字引用本人的 profile、roleNotes 或 worldbook 的短句。description 先写已知声线，再把性格、身份与说话习惯转成音区、质感、语速或停顿；低音区与沙哑只修饰已知的声线。dailyTone 描述日常表演。当前心声和本轮情绪只用于逐句 tone，不作长期依据。手工设定、路人、证据不足者省略 voiceGuide。';
    const storyRule=settings.storyBatch?' 每项独立按 id 返回。previous 是该段的前文，只用来消解指代。people 是匹配这段的人物。请勿把前文或另一段台词写入本段。':'';
    return extractionPreset(settings.mode,settings.meeting,roleLanguage)+storyRule+(maintain?guideRule:'')+contract+supplement;
}

function voxDailyTone(value='') {
    return value.trim().replace(/^用自然的[男女]声说话，语速适中。$/u,'自然地说话，语速适中');
}

function parseConsecutiveExtractionArrays(json) {
    if(!json.startsWith('['))return;
    const arrays=[];
    let depth=0,start=0;
    for(const {0:token,index} of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]]/gu)){
        if(token==='['){
            if(depth===0 && index!==start)return;
            depth++;
        }else if(token===']' && --depth===0){
            const end=index+1;
            arrays.push(JSON.parse(json.slice(start,end)));
            const remaining=json.slice(end).trimStart();
            if(!remaining)return arrays.flat();
            if(!remaining.startsWith('['))return;
            start=json.length-remaining.length;
        }
    }
}

export async function extractPlan(sourceUnits, candidates, books, settings, runModel) {
    if (settings.extractor === 'off') return finishPlan(sourceUnits, [], 'original', candidates);
    const units=settings.engine==='fish' && settings.maxChars ? sourceUnits.flatMap(u=>{
        if(Array.from(u.text).length<=settings.maxChars)return [u];
        let end=0;
        return splitSpeech(u.text,settings.maxChars,true).map(text=>{
            const at=u.text.indexOf(text,end);
            end=at+text.length;
            return {...u,text,offset:(u.offset||0)+at};
        });
    }) : sourceUnits;
    const {voiceDefaults}=settings;
    const omitTimbre=({voiceGuide,...actor})=>actor.voiceStyle
        ? {...actor,voiceStyle:voxDailyTone(actor.voiceStyle)} : actor;
    const storySpeaker=Boolean(settings.storyBatch && !settings.meeting);
    const promptActors=candidates.map((actor,speakerRef)=>{
        const data=settings.voxPerformance ? omitTimbre(actor) : actor;
        return storySpeaker && actor.language ? {...data,speakerRef} : data;
    });
    const promptDefaults=settings.voxPerformance && voiceDefaults
        ? Object.fromEntries(Object.entries(voiceDefaults).map(([id,actor])=>[id,omitTimbre(actor)])) : voiceDefaults;
    const input = JSON.stringify({ candidates:promptActors, worldbook:books,...(promptDefaults && {defaultVoices:promptDefaults}), paragraphs: units.map((u,id) => ({ id, text:u.text, speaker:u.name,...(u.speakerId && {speakerId:u.speakerId}), quoted:u.dialogue,
        ...(u.previous && {previous:u.previous}),...(u.people && {people:u.people}) })) });
    const maintain=settings.meeting && settings.autoGuide==='on';
    const op=beginRawDebug(settings.meeting?'llm.meeting':'llm.story',settings.debugScope,units.map(u=>u.anchor));
    try{
        const raw=await runModel(extractionSystem(settings,promptActors.some(actor=>actor.language)),input,op);
        return parsedReadingPlan(raw,units,settings,candidates,maintain,books,storySpeaker,op);
    }catch(error){rawDebugError(op,error);throw error;}
}

// A built-in verbatim reading can receive traditional characters for simplified
// source text (or vice versa). Preserve source glyphs only at aligned Han
// positions. A different length, punctuation or other script is ambiguous.
function restoreVoxSourceCharacters(source, parts) {
    const characters=Array.from(speechLiteral(source));
    let cursor=0, compatible=true;
    const corrected=parts.map(part=>part.text.replace(/\[[A-Za-z][A-Za-z0-9 _-]{0,63}\]|./gsu,token=>{
        if(token.startsWith('[') && token.length>1)return token;
        const original=characters[cursor++];
        if(token===original)return token;
        if(/\p{Script=Han}/u.test(token) && original && /\p{Script=Han}/u.test(original))return original;
        compatible=false;
        return token;
    }));
    if(compatible && cursor===characters.length)
        parts.forEach((part,i)=>{part.text=corrected[i];});
}

function parsedReadingPlan(raw,units,settings,candidates,maintain,books,storySpeaker,op){
    op?.add('content',raw);
    let json=String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/giu,'');
    if(/^\[(?:\s|\\[nrt])*\{(?:\s|\\[nrt])*\\"/u.test(json)){
        // Some responses escape the whole array as a JSON string and omit the outer quotes.
        const escaped=json.replace(/[\u0000-\u001f]/gu,ch=>JSON.stringify(ch).slice(1,-1));
        try{json=JSON.parse('"'+escaped+'"').trim();}catch{ /* Keep the original text for validation. */ }
    }
    let answer;
    try{answer=JSON.parse(json);}catch(error){
        // Match complete quoted strings first so their contents stay verbatim.
        const repaired=json.replace(/"(?:[^"\\]|\\[\s\S])*"|([,{]\s*)([A-Za-z_][A-Za-z0-9_]*)(?=\s*:)/gu,
            (match,prefix,key)=>key ? prefix+'"'+key+'"' : match);
        if(repaired!==json){
            try{answer=JSON.parse(repaired);}catch{ /* Check for consecutive arrays below. */ }
        }
        if(answer===undefined)answer=parseConsecutiveExtractionArrays(repaired);
        if(answer===undefined)throw error;
        op?.add('JSON repair',{name:error.name,message:error.message});
    }
    if (!Array.isArray(answer)) throw new Error('提取模型没有返回段落数组。');
    if (settings.requireAll && answer.length!==units.length) throw new Error('提取模型返回的段落数与本轮原文不一致。');
    const plan=finishPlan(units,answer,settings.mode,candidates,settings.meeting,maintain?books:null,storySpeaker);
    if(settings.engine==='vox' && settings.voxPerformance && settings.promptPreset?.id==='builtin-vox'){
        const localized=new Set(candidates.filter(actor=>actor.language).flatMap(actor=>[actor.name,...(actor.aliases || [])]));
        for(const row of plan){
            if(!row.tts || !/^zh(?:-|$)/iu.test(row.language) || localized.has(row.speaker) || localized.has(row.name))continue;
            if(row.tts.text && row.tts.text!==row.text)restoreVoxSourceCharacters(row.text,[row.tts]);
            if(row.tts.segments)restoreVoxSourceCharacters(row.text,row.tts.segments);
        }
    }
    op?.add('parsed',plan);
    op?.add('lines',plan.map(r=>({anchor:r.anchor,sourceText:r.sourceText??r.text,speaker:r.speaker,tone:r.tone,language:r.language})));
    return plan;
}
