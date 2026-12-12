import { rawDebugCache } from './raw-debug.js';
import { storyLayoutDebugScope } from './sentence-debug.js';
const storyExtraKey='tavernAudioSpeaker';
const storyIdPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function storyStamp(message,swipe=message.swipe_id || 0){
    const value=message.swipe_info?.[swipe]?.extra?.[storyExtraKey] ??
        (swipe===(message.swipe_id || 0) ? message.extra?.[storyExtraKey] : undefined);
    return typeof value?.floorId==='string' && storyIdPattern.test(value.floorId) &&
        typeof value?.replyId==='string' && storyIdPattern.test(value.replyId) ? value : null;
}

function storyLegacyIdentity(chat,message,floor){
    const swipe=message.swipe_id || 0;
    const sent=message.send_date || message.swipe_info?.[swipe]?.send_date;
    return [chat,message.node || (sent ? ['sent',message.name || '',sent] : floor),swipe,'story'];
}

function storyMessageIdentity(chat,message,floor){
    const stamp=storyStamp(message);
    return stamp ? [chat,['floor',stamp.floorId],stamp.replyId,'story'] : storyLegacyIdentity(chat,message,floor);
}

// Both hosts mirror the selected swipe's extra on the message itself.
function captureStoryStamp(context,message){
    const swipe=message.swipe_id || 0;
    const existing=storyStamp(message,swipe);
    const count=message.swipes?.length || 1;
    const others=Array.from({length:count},(_,i)=>storyStamp(message,i));
    const group=others.find(Boolean);
    const duplicate=existing && others.slice(0,swipe).some(stamp=>stamp?.floorId===existing.floorId && stamp.replyId===existing.replyId);
    if(existing && !duplicate)return {stamp:existing};
    const save=context.saveChat || context.saveChatConditional;
    if(typeof save!=='function')return {};
    const stamp={floorId:existing?.floorId || group?.floorId || crypto.randomUUID(),replyId:crypto.randomUUID()};
    const previous=message.extra?.[storyExtraKey];
    const extra={...message.extra,[storyExtraKey]:stamp};
    const infos=Array.isArray(message.swipe_info) ? [...message.swipe_info] : [];
    const oldInfo=infos[swipe];
    infos[swipe]={...oldInfo,extra:{...(oldInfo?.extra || message.extra),[storyExtraKey]:stamp}};
    message.extra=extra;
    message.swipe_info=infos;
    const ready=Promise.resolve().then(()=>save.call(context)).catch(error=>{
        if(infos[swipe]?.extra?.[storyExtraKey]===stamp){
            if(oldInfo?.extra && Object.hasOwn(oldInfo.extra,storyExtraKey))
                infos[swipe].extra[storyExtraKey]=oldInfo.extra[storyExtraKey];
            else delete infos[swipe].extra[storyExtraKey];
        }
        if(message.extra?.[storyExtraKey]===stamp){
            if(previous===undefined)delete message.extra[storyExtraKey];
            else message.extra[storyExtraKey]=previous;
        }
        throw error;
    });
    return {stamp,ready};
}

async function legacyStoryProgress(source,library){
    const [chat,id,swipe]=source.legacyIdentity || source.identity;
    if(!source.raw || (!source.legacyIdentity && !Array.isArray(id)))return;
    const fingerprint=await readingHash(source.raw);
    const identities=[...(source.legacyIdentity ? [source.legacyIdentity] : []),
        ...[source.floor,source.floor+1,source.floor-1].filter(floor=>floor>=0).map(floor=>[chat,floor,swipe,'story'])];
    for(const identity of identities){
        const progress=await library.record('progress-'+await readingHash(identity));
        if(progress?.source===fingerprint)return {identity,progress};
    }
}

// Stable paragraph identities stay on the device. Reading order and DOM elements
// are reconstructed from the current floor, including after an insertion.
async function storyParagraphs(source,cfg,profiles=[]) {
    const seen=new Map();
    const fingerprint=[source.identity,cfg.mode,cfg.extractor,cfg.llmUrl,cfg.llmModel,cfg.actorPath,cfg.books];
    if(cfg.engine)fingerprint.push(cfg.engine,cfg.voiceDefaults,cfg.voxPerformance,'tts-response-v3');
    if(cfg.engine==='fish')fingerprint.push(cfg.maxChars);
    const guidance=extractionOverride(cfg) || cfg.promptPreset?.extraction;
    if(guidance)fingerprint.push(guidance);
    const scope=await readingHash(fingerprint);
    const attributedScope=cfg.extractor==='off' ? scope : await readingHash([scope,'model-speaker']);
    const configuredLanguages=cfg.extractor==='off' ? [] : profiles
        .filter(profile=>profile.language?.trim())
        .sort((a,b)=>a.name.localeCompare(b.name));
    return Promise.all(source.pieces.map(async(piece,anchor)=>{
        const units=readingUnits([piece]).map(unit=>({...unit,anchor}));
        const before=source.pieces[anchor-1];
        const needsContext=!piece.name && (units.some(u=>u.dialogue) || /[他她它]|那人|对方/u.test(piece.text));
        const previous=before && needsContext ? [before.name,before.text.slice(-160)].filter(Boolean).join('：') : '';
        const signature=JSON.stringify([piece.name||'',piece.text,previous]);
        const occurrence=seen.get(signature)||0;
        seen.set(signature,occurrence+1);
        const id=await readingHash([source.identity,signature,occurrence]);
        const keyParts=[piece.name ? attributedScope : scope,id];
        if(configuredLanguages.length){
            const material=[piece.name,piece.text,previous].join(' ');
            const mentioned=configuredLanguages.filter(profile=>[profile.name,...(profile.aliases || [])]
                .some(name=>name && material.includes(name)));
            if(mentioned.length)keyParts.push(mentioned.map(({name,language})=>[name,language.trim()]));
        }
        return {anchor,units,previous,text:piece.text,name:piece.name||'',key:'paragraph-'+await readingHash(keyParts),
            recordingKey:'recording-'+await readingHash(['paragraph',cfg.mode,id])};
    }));
}

function* storyTextBatches(paragraphs,limit) {
    let batch=[],size=0;
    for(const p of paragraphs){
        const length=Array.from(p.text).length;
        if(size && size+length>limit){yield batch;batch=[];size=0;}
        if(length<=limit){
            batch.push({p,units:p.units,last:true});size+=length;continue;
        }
        let units=[];
        for(const u of p.units){
            let offset=0;
            for(const text of splitSpeech(u.text,limit,true)){
                const chars=Array.from(text).length;
                if(size && size+chars>limit){yield [{p,units,last:false}];units=[];size=0;}
                offset=u.text.indexOf(text,offset);
                units.push({...u,text,offset:u.offset+offset});offset+=text.length;size+=chars;
            }
        }
        batch.push({p,units,last:true});
    }
    if(batch.length)yield batch;
}

function storyPlanFingerprint(paragraph,rows,profiles) {
    const input=[paragraph.people,paragraph.books];
    const languages=new Map();
    for(const {speaker,speakerId} of rows){
        const profile=(speakerId && profiles.find(person=>person.actorId===speakerId)) || findProfile(profiles,speaker);
        if(profile?.language?.trim())languages.set(profile.name,profile.language.trim());
    }
    if(languages.size)input.push([...languages].sort(([a],[b])=>a.localeCompare(b)));
    return readingHash(input);
}

async function loadReadingPlan(source,runtime,signal) {
    const {library,settings,cfg,getContext,secret,rememberPeople}=runtime;
    const allParagraphs=runtime.paragraphs || await storyParagraphs(source,cfg,settings.profiles);
    const paragraphs=allParagraphs.filter(p=>!runtime.recorded?.has(p.anchor));
    if(!paragraphs.length)return [];
    const units=allParagraphs.flatMap(p=>p.units);
    const records=await Promise.all(paragraphs.map(async p=>await library.record(p.key) ||
        (p.legacy && await library.record(p.legacy.key))));
    signal.throwIfAborted();
    let ctx,offline;
    try{ctx=getContext();}catch(error){offline=error;}
    const {candidates,books}=offline || cfg.extractor==='off' ? {candidates:[],books:[]} :
        await contextForFloor(ctx,source.floor,cfg,units,settings.profiles);
    const explicitBooks=new Set(cfg.books.split('\n').map(line=>line.trim().split('#')[1]).filter(Boolean));
    const result=[],missing=[],hits=[],cachedDossiers=[];
    const languageProfiles=cfg.extractor==='off' ? [] : settings.profiles;
    function publish(p,rows){
        signal.throwIfAborted();
        result[p.anchor]=rows.map(row=>({...row,anchor:p.anchor}));
    }
    for(const [index,p] of paragraphs.entries()){
        const material=[p.name,p.text,p.previous].join(' ');
        p.people=candidates.filter(c=>[c.name,...(c.aliases||[])].some(n=>n && material.includes(n)));
        p.books=books.filter(b=>explicitBooks.has(b.name) || p.people.some(c=>b.name.includes(c.name)));
        const cached=records[index];
        const formerRows=cached?.rows || [];
        if(formerRows.length && (offline || cached.fingerprint===await storyPlanFingerprint(p,formerRows,languageProfiles))){
            publish(p,cached.rows);
            hits.push(p);
            cachedDossiers.push(...withCharacterDossiers(result[p.anchor],p.people).filter(row=>row.dossier));
        }
        else {
            const speakers=new Set(formerRows.map(row=>row.speaker).filter(Boolean));
            p.planPeople=candidates.filter(person=>p.people.includes(person) ||
                [person.name,...(person.aliases || [])].some(name=>speakers.has(name)));
            missing.push(p);
        }
    }
    if(cachedDossiers.length)rememberPeople(cachedDossiers);
    if(hits.length)await runtime.onBatch?.(hits,result);
    if(missing.length){
        // An exact 0.5.22 cache hit can seed the per-paragraph records without another request.
        const legacyKey='plan-'+await readingHash([3,source.identity,units,cfg.mode,cfg.extractor,cfg.llmUrl,cfg.llmModel,cfg.actorPath,cfg.books]);
        const old=cfg.voxPerformance || extractionOverride(cfg) || cfg.promptPreset?.extraction ? null : await library.record(legacyKey);
        const migrate=old?.plan && (offline || old.fingerprint===await readingHash([candidates,books]));
        if(offline && !migrate)throw offline;
        const start=runtime.startAnchor||0;
        const ordered=missing.filter(p=>p.anchor>=start).concat(missing.filter(p=>p.anchor<start));
        const partial=new Map();
        for(const batch of storyTextBatches(ordered,cfg.storyTextChars ?? readerDefaults.storyTextChars)){
            signal.throwIfAborted();
            let rows;
            if(migrate)rows=old.plan;
            else {
                const batchUnits=batch.flatMap(({p,units})=>units.map(u=>({...u,previous:p.previous,people:p.planPeople.map(c=>c.name)})));
                const people=[...new Set(batch.flatMap(({p})=>p.planPeople))].map(({archive,...actor})=>actor);
                rows=await extractPlan(batchUnits,people,[...new Set(batch.flatMap(({p})=>p.books))],{...cfg,storyBatch:true,requireAll:true,debugScope:runtime.debugScope},
                    (system,input,op)=>readingModel(cfg,secret,system,input,signal,op));
            }
            signal.throwIfAborted();
            await Promise.all(batch.map(async({p,last})=>{
                if(migrate && !last)return;
                const saved=(partial.get(p)||[]).concat(rows.filter(row=>row.anchor===p.anchor).map(({previous,people,...row})=>row));
                if(!last){partial.set(p,saved);return;}
                partial.delete(p);
                if(!saved.length)throw new Error('正文提取缺少第 '+(p.anchor+1)+' 段。');
                await library.saveRecord(p.key,{fingerprint:await storyPlanFingerprint(p,saved,languageProfiles),rows:saved});
                publish(p,saved);
            }));
            const finished=batch.filter(entry=>entry.last).map(entry=>entry.p);
            if(finished.length){
                if(!offline)rememberPeople(finished.flatMap(p=>withCharacterDossiers(result[p.anchor],p.people)));
                await runtime.onBatch?.(finished,result);
            }
        }
    }
    return result.flat();
}

async function storySpeechChunks(rows,cfg,queue,library) {
    const limit=cfg.maxChars;
    const chunks=rows.flatMap(row=>splitSpeechSegments(row,limit));
    function canJoin(a,b){
        return a && !a.tts && !b.tts && a.offset+a.text.length===b.offset && a.speaker===b.speaker && a.speakerId===b.speakerId && a.tone===b.tone && a.language===b.language &&
            Array.from(a.text).length+Array.from(b.text).length<=limit;
    }
    if(!chunks.some((row,i)=>canJoin(chunks[i-1],row)))return chunks;
    // Keep existing individual clips playable after an upgrade or a partial edit.
    const cached=await Promise.all(chunks.map(async row=>{
        // Keep an unbound voice separate so its error only affects its own clip.
        try{return Boolean(await library.clip(await queue.identify(row)));}catch{return true;}
    }));
    const merged=[];
    for(const [i,row] of chunks.entries()){
        const last=merged.at(-1);
        if(!cached[i] && !cached[i-1] && canJoin(last,row))last.text+=row.text;
        else merged.push({...row});
    }
    return merged;
}


function contiguousStoryNarration(pages,slots,limit){
    const groups=[];
    for(const p of pages){
        const chunks=slots[p.anchor].chunks;
        const row=chunks.length===1 ? chunks[0] : null;
        const pure=row && !row.dialogue && !row.speakerId && (!row.speaker || row.speaker==='旁白');
        const spoken=pure ? row.tts?.text || row.text : '';
        const length=Array.from(spoken).length;
        const previous=groups.at(-1);
        if(pure && previous?.pure && previous.pages.at(-1).anchor+1===p.anchor &&
            previous.row.language===row.language && previous.length+1+length<=limit){
            previous.pages.push(p);
            previous.length+=1+length;
        }else groups.push({pages:[p],row,pure,length});
    }
    return groups;
}

function mergeStoryNarration(groups,slots){
    for(const {pages:members,row} of groups){
        if(members.length===1)continue;
        const rows=members.map(p=>slots[p.anchor].chunks[0]);
        const text=rows.map(r=>r.text).join('\n');
        const speech=rows.map(r=>r.tts?.text || r.text).join('\n');
        const merged={...row,text,narrationSpan:[members[0].anchor,members.at(-1).anchor],
            narrationSources:rows.map(r=>({sourceText:r.sourceText ?? r.text,tone:r.tone}))};
        if(speech!==text || row.tts?.text)merged.tts={...row.tts,text:speech};
        slots[members[0].anchor].chunks=[merged];
    }
}

// One ComfyUI prompt can return several independent files. Each paragraph still
// owns its exact audio boundaries, including with custom voices and styles.
function enqueueStoryAudioBatch(entries,runtime){
    const {cfg,settings,signal,library,pendingClips}=runtime;
    for(const e of entries){
        e.promise=new Promise((resolve,reject)=>{e.resolve=resolve;e.reject=reject;});
        e.promise.catch(()=>{});
        e.slot.batchAudio[e.index]=e.promise;
    }
    async function render(){
        const lookups=await Promise.allSettled(entries.map(async e=>{
            const row=e.slot.chunks[e.index],profile=voiceFor(row,settings,cfg);
            const hash=await e.slot.queue.identify(row,profile);
            e.slot.hashes[e.index]=hash;
            return {hash,cached:await library.clip(hash),input:speechInput(row,profile,settings,cfg,runtime.debugScope)};
        }));
        signal.throwIfAborted();
        const owners=[];
        for(const [i,lookup] of lookups.entries()){
            const e=entries[i];
            if(lookup.status==='rejected'){e.reject(lookup.reason);continue;}
            const {hash,cached,input}=lookup.value;
            if(cached){diagnosticEvent('cache','hit');rawDebugCache(runtime.debugScope,[e.slot.chunks[e.index]]);e.resolve(cached);continue;}
            if(pendingClips.has(hash)){e.resolve(pendingClips.get(hash));continue;}
            pendingClips.set(hash,e.promise);
            owners.push({hash,input,entry:e});
        }
        if(!owners.length)return;
        try{
            const key=await runtime.key;
            signal.throwIfAborted();
            const results=await callComfyWorkflow(cfg.speechWorkflow,{settings,signal,key,batch:owners.map(o=>o.input)});
            await Promise.all(owners.map(async({entry,hash},i)=>{
                try{
                    signal.throwIfAborted();
                    const result=results[i];
                    if(result.status==='rejected')throw result.reason;
                    await library.saveClip(hash,result.value,cfg);
                    entry.resolve(result.value);
                }catch(error){entry.reject(error);}
            }));
        }catch(error){for(const o of owners)o.entry.reject(error);}
        finally{for(const o of owners)pendingClips.delete(o.hash);}
    }
    runtime.runAudio(render,signal).catch(error=>entries.forEach(e=>e.reject(error)));
}

function enqueueStoryAudioBatches(pages,slots,runtime,startAnchor){
    const limit=runtime.cfg.maxChars;
    let batch=[],size=0,last=-1;
    function flush(){
        if(batch.length)enqueueStoryAudioBatch(batch,runtime);
        batch=[];size=0;
    }
    for(const {anchor} of pages){
        const slot=slots[anchor],lengths=slot.chunks.map(c=>Array.from(c.tts?.text || c.text).length);
        const total=lengths.reduce((a,b)=>a+b,0);
        if(anchor<=last || (last<startAnchor && anchor>=startAnchor) || size+total>limit)flush();
        for(const [index,length] of lengths.entries()){
            if(size+length>limit)flush();
            batch.push({slot,index});size+=length;
        }
        last=anchor;
    }
    flush();
}

async function openStoryPipeline(source,runtime,{startAnchor=0,archived=false,onMark,legacyRecording}={}) {
    const {cfg,library,signal}=runtime;
    const archive=source.archive && library.saveStoryArchive ? source.archive : null;
    const refreshRecording=cfg.extractor!=='off' && cfg.llmUrl && cfg.llmModel;
    const staged=new Map(), records={}, legacyRecordings=new Set();
    let stagedBytes=0, tooLarge=false, archiveChanged=false;
    const limit=cfg.maxMiB ? cfg.maxMiB*1048576 : Infinity;
    const audioLibrary=archive ? {...library,
        clip:key=>staged.get(key) || library.clip(key),
        saveClip(key,blob){
            if(tooLarge || staged.has(key))return;
            stagedBytes+=blob.size;
            if(stagedBytes>limit){tooLarge=true;staged.clear();}
            else staged.set(key,blob);
        }
    } : library;
    runtime={...runtime,debugScope:await storyLayoutDebugScope(source),library:audioLibrary,pendingClips:new Map(),runAudio:runtime.runAudio || readingRequestQueue(cfg.concurrency)};
    if(archive)await library.pinStory(archive.key,signal);
    let continuous=cfg.continuousNarration==='on';
    const groupedMode=cfg.mode+'-continuous';
    let archiveMode=continuous ? groupedMode : cfg.mode;
    const [paragraphs,legacy,preferredRows]=await Promise.all([storyParagraphs(source,cfg,runtime.settings.profiles),
        legacyStoryProgress(source,library),archive && library.readStoryArchive(archive.key,archiveMode)]);
    const former=legacy?.identity || source.legacyIdentity;
    let archivedRows=preferredRows,layout,narrationRevision;
    async function groupedKey(anchor){
        layout??=readingHash(paragraphs.map(p=>p.recordingKey));
        return 'recording-'+await readingHash(['continuous',await layout,anchor]);
    }
    if(archived && paragraphs.length){
        // Choose one recording layout for this whole replay. Mixing individual
        // clips and group clips halfway through could repeat a paragraph.
        const alternateMode=continuous ? cfg.mode : groupedMode;
        const alternate=archive && await library.readStoryArchive(archive.key,alternateMode);
        async function storedAt(rows,grouped,i){
            const key=grouped ? await groupedKey(i) : paragraphs[i].recordingKey;
            return rows?.[key] || await library.record(key);
        }
        // An interrupted recording may have a valid opening clip in both layouts.
        // Count consecutive playable paragraphs, skipping the tail of each joined clip.
        async function playablePrefix(rows,grouped,first){
            let i=0,rec=first;
            while(rec?.chunks?.length && rec.chunks.every((_,n)=>rec.hashes?.[n])){
                // Reply archives retain their index if a disk file is removed independently.
                if(rows && !(await Promise.all(rec.chunks.map((_,n)=>library.hasClip(rec.hashes[n])))).every(Boolean))break;
                const end=grouped ? rec.chunks[0].narrationSpan?.[1] ?? i : i;
                if(!Number.isInteger(end) || end<i || end>=paragraphs.length)break;
                i=end+1;
                if(i===paragraphs.length)break;
                rec=await storedAt(rows,grouped,i);
            }
            return i;
        }
        const alternativeFirst=await storedAt(alternate,!continuous,0);
        if(alternativeFirst?.chunks?.length){
            const first=await storedAt(archivedRows,continuous,0);
            const preferredCount=await playablePrefix(archivedRows,continuous,first);
            if(preferredCount<paragraphs.length && await playablePrefix(alternate,!continuous,alternativeFirst)>preferredCount){
                continuous=!continuous;archiveMode=alternateMode;archivedRows=alternate;
            }
        }
    }
    if(continuous){
        if(!archived)narrationRevision=await readingHash([cfg.maxChars,paragraphs.map(p=>p.key)]);
        await Promise.all(paragraphs.map(async p=>{p.recordingKey=await groupedKey(p.anchor);}));
    }else if(former){
        const old=await storyParagraphs({...source,identity:former},cfg,runtime.settings.profiles);
        paragraphs.forEach((p,i)=>{p.legacy=old[i];});
    }
    signal.throwIfAborted();
    const slots=paragraphs.map(()=>{
        let resolve,reject;
        const ready=new Promise((ok,fail)=>{resolve=ok;reject=fail;});
        ready.catch(()=>{});
        return {ready,resolve,reject,state:''};
    });
    let listener=onMark,prepareAudio=Promise.resolve();
    function mark(anchor,state){
        if(signal.aborted)return;
        slots[anchor].state=state;listener?.(anchor,state);
    }
    function track(p,slot,members=[p]){
        const {queue,chunks}=slot;
        const markMembers=state=>members.forEach(member=>mark(member.anchor,state));
        markMembers('合成中');
        const hashes={};
        let checkpoint=Promise.resolve();
        function paragraphRecord(member){
            if(member!==p)return {hashes:{},narrationOwner:p.recordingKey};
            return {chunks,hashes:{...hashes},...(continuous && {narrationRevision}),
                ...(cfg.voxPerformance && {voxPerformance:true}),...(refreshRecording && {planKey:p.key})};
        }
        const jobs=(slot.batchAudio || chunks.map((row,i)=>queue.get(i,row))).map((job,i)=>job.then(async clip=>{
            hashes[i]=slot.hashes?.[i] ?? queue.hash(i);
            if(archive)return clip;
            // Commit each playable clip before handing it to playback. Other clips may be interrupted.
            const write=checkpoint.then(()=>{
                signal.throwIfAborted();
                return Promise.all(members.map(member=>library.saveRecord(member.recordingKey,paragraphRecord(member))));
            });
            checkpoint=write.catch(()=>{});
            await write;
            return clip;
        }));
        slot.batchAudio=null;
        function release(i){jobs[i]=null;queue.release(i);}
        const saved=Promise.all(jobs).then(async()=>{
            signal.throwIfAborted();
            if(archive){
                for(const member of members)records[member.recordingKey]=paragraphRecord(member);
                archiveChanged=true;
                markMembers('已生成');
                return;
            }
            if(cfg.maxMiB){
                const retained=await library.record(p.recordingKey);
                if(Object.keys(retained?.hashes||{}).length!==chunks.length){markMembers('录音待补齐');return;}
            }else chunks.forEach((_,i)=>release(i));
            markMembers('已存录音');
        });
        for(const member of members)slots[member.anchor].saved=saved;
        saved.catch(()=>markMembers('合成未完成'));
        return {chunks,async get(i){
            const clip=jobs[i] ? await jobs[i] : (hashes[i] && await audioLibrary.clip(hashes[i])) || await queue.get(i,chunks[i]);
            if(i===chunks.length-1)await saved;
            return clip;
        },release(i){
            // The index needs every hash, including chunks that have already played.
            saved.then(()=>release(i),()=>release(i));
        }};
    }
    let oldRecording;
    const fallbackRecordings=new Map();
    async function readRecording(p){
        if(archivedRows?.[p.recordingKey])return {...archivedRows[p.recordingKey],hashes:{...archivedRows[p.recordingKey].hashes}};
        let record=await library.record(p.recordingKey);
        if(archive && record?.chunks?.length)legacyRecordings.add(p.recordingKey);
        if(!record && p.legacy){
            const old=await library.record(p.legacy.recordingKey);
            if(old?.chunks?.length){
                signal.throwIfAborted();
                record={...old};
                if(old.planKey===p.legacy.key)record.planKey=p.key;
                if(archive)legacyRecordings.add(p.legacy.recordingKey);
                else await library.saveRecord(p.recordingKey,record);
            }
        }
        if(!continuous && !record && legacyRecording){
            oldRecording??=legacyRecording();
            const legacy=await oldRecording;
            if(legacy?.chunks){
                const chunks=[],hashes={};
                legacy.chunks.forEach((row,i)=>{if(row.anchor===p.anchor){hashes[chunks.length]=legacy.hashes[i];chunks.push(row);}});
                if(chunks.length)record={chunks,hashes};
            }
        }
        return record;
    }
    function recordingTrack(p,record,repair=false){
        const chunks=record.chunks.map(row=>({...row,anchor:p.anchor}));
        let queue;
        mark(p.anchor,record.chunks.every((_,i)=>record.hashes[i])?'已存录音':'录音待补齐');
        return {chunks,async get(i){
            const clip=record.hashes[i] && await library.clip(record.hashes[i]);
            if(clip){rawDebugCache(runtime.debugScope,[chunks[i]]);return clip;}
            if(!repair)throw new Error('这段录音已被清理，可点「朗读本楼」补生成。');
            queue??=audioQueue(runtime);
            const restored=await queue.get(i,chunks[i]);
            record.hashes[i]=queue.hash(i);
            if(!archive)await library.saveRecord(p.recordingKey,record);
            return restored;
        },release(i){queue?.release(i);}};
    }
    async function stored(p){
        let record=await readRecording(p);
        if(record?.narrationOwner)record=archivedRows?.[record.narrationOwner] || await library.record(record.narrationOwner);
        if(!record?.chunks?.length)throw new Error('第 '+(p.anchor+1)+' 段没有已保存录音，可点「朗读本楼」补生成。');
        return recordingTrack(p,record);
    }
    async function reuseRecordings(){
        const queue=audioQueue(runtime),recorded=new Set(),partial=new Set();
        const legacyVoxQueue=cfg.voxPerformance && audioQueue({...runtime,cfg:{...cfg,voxPerformance:false}});
        await Promise.all(paragraphs.map(async p=>{
            let record;
            try{
                record=await readRecording(p);
                if(!record?.chunks?.length || !Object.values(record.hashes || {}).some(Boolean))return;
                if(continuous && record.narrationRevision!==narrationRevision)return;
                const previous=legacyVoxQueue && !record.voxPerformance;
                const expected=previous ? legacyVoxQueue : queue;
                const exact=await Promise.all(record.chunks.map(async(row,i)=>{
                    const hash=record.hashes?.[i];
                    if(!hash)return !previous;
                    if(hash!==await expected.identify(row))return false;
                    if((previous || archive) && !await library.clip(hash)){
                        if(previous)return false;
                        delete record.hashes[i];
                    }
                    return true;
                }));
                if(!exact.every(Boolean))return;
            }catch{ return; }
            signal.throwIfAborted();
            if(refreshRecording && record.planKey!==p.key){
                fallbackRecordings.set(p,record);
                return;
            }
            const span=record.chunks[0]?.narrationSpan;
            const members=span ? paragraphs.slice(span[0],span[1]+1) : [p];
            if(record.chunks.every((_,i)=>record.hashes[i])){
                if(archive){
                    for(const member of members)records[member.recordingKey]=member===p ? record : {hashes:{},narrationOwner:p.recordingKey};
                    if(!archivedRows?.[p.recordingKey])archiveChanged=true;
                }
                const cached=recordingTrack(p,record,true);
                for(const member of members){
                    if(member!==p)mark(member.anchor,'已存录音');
                    slots[member.anchor].resolve(cached);recorded.add(member.anchor);
                }
            }else{
                if(span)return;
                slots[p.anchor].chunks=record.chunks.map(row=>({...row,anchor:p.anchor}));
                partial.add(p);
            }
            recorded.add(p.anchor);
        }));
        const ordered=paragraphs.filter(p=>partial.has(p) && p.anchor>=startAnchor)
            .concat(paragraphs.filter(p=>partial.has(p) && p.anchor<startAnchor));
        if(ordered.length)await stageAudio(ordered);
        return recorded;
    }
    async function recoverOldRecordings(error){
        if(!fallbackRecordings.size || signal.aborted)throw error;
        // Let successful extraction batches publish before recovering the rest.
        await prepareAudio;
        await Promise.all([...fallbackRecordings].map(async ([p,record])=>{
            const slot=slots[p.anchor];
            if(slot.state)return;
            const available=await Promise.all(record.chunks.map((_,i)=>{
                const hash=record.hashes[i];
                return hash && library.clip(hash);
            })).then(clips=>clips.every(Boolean),()=>false);
            signal.throwIfAborted();
            if(available)slot.resolve(recordingTrack(p,record));
        }));
        if(slots.some(slot=>!slot.state))throw error;
    }
    function group(anchor){
        const slot=slots[anchor];
        if(!archived)return slot.ready;
        slot.recording??=stored(paragraphs[anchor]);
        return slot.recording;
    }
    const pendingPages=new Map();
    const order=continuous ? paragraphs.slice(startAnchor).concat(paragraphs.slice(0,startAnchor)) : [];
    let nextPage=0, tail=[];
    function submitGroups(groups){
        if(runtime.settings.transport==='comfy')enqueueStoryAudioBatches(groups.map(group=>group[0]),slots,runtime,startAnchor);
        for(const members of groups){
            const p=members[0],t=track(p,slots[p.anchor],members);
            for(const member of members)slots[member.anchor].resolve(t);
        }
    }
    // Cache hits can arrive before earlier uncached LLM batches. Keep only the
    // last open narration group once the preceding pages are known.
    function scheduleContinuous(ready,finish=false){
        for(const p of ready)pendingPages.set(p.anchor,p);
        const pages=tail;tail=[];
        while(nextPage<order.length){
            const p=order[nextPage];
            if(pendingPages.delete(p.anchor))pages.push(p);
            else if(!finish && !['已存录音','合成未完成'].includes(slots[p.anchor].state))break;
            nextPage++;
        }
        const groups=contiguousStoryNarration(pages,slots,cfg.maxChars);
        const last=groups.at(-1);
        if(nextPage<order.length && last?.pure && last.length<cfg.maxChars)tail=groups.pop().pages;
        mergeStoryNarration(groups,slots);
        submitGroups(groups.map(g=>g.pages));
    }
    async function stageAudio(pages,result){
        signal.throwIfAborted();
        const comfy=runtime.settings.transport==='comfy';
        const prepared=await Promise.allSettled(pages.map(async p=>{
            const slot=slots[p.anchor];
            slot.queue=audioQueue(runtime);
            slot.chunks??=await storySpeechChunks(result[p.anchor],cfg,slot.queue,library);
            if(!slot.chunks.length)throw new Error('第 '+(p.anchor+1)+' 段没有可朗读文本。');
            if(comfy){slot.batchAudio=[];slot.hashes=[];}
        }));
        signal.throwIfAborted();
        const ready=pages.filter(({anchor},i)=>{
            const page=prepared[i];
            if(page.status==='fulfilled')return true;
            slots[anchor].reject(page.reason);
            mark(anchor,'合成未完成');
            return false;
        });
        if(continuous)scheduleContinuous(ready);
        else submitGroups(ready.map(p=>[p]));
    }
    const complete=archived?Promise.resolve():reuseRecordings().then(recorded=>loadReadingPlan(source,{...runtime,paragraphs,recorded,startAnchor,onBatch(pages,result){
        for(const {anchor} of pages)mark(anchor,'已提取');
        const ordered=pages.filter(p=>p.anchor>=startAnchor).concat(pages.filter(p=>p.anchor<startAnchor));
        // Stage batches in order. Neither extraction nor playback drives the TTS queue.
        prepareAudio=prepareAudio.then(()=>stageAudio(ordered,result)).catch(error=>{
            for(const {anchor} of pages){slots[anchor].reject(error);mark(anchor,'合成未完成');}
        });
    }},signal)).then(()=>prepareAudio).catch(async error=>{
        if(continuous && !signal.aborted){await prepareAudio;scheduleContinuous([],true);}
        return recoverOldRecordings(error);
    });
    complete.catch(error=>{slots.forEach((slot,i)=>{
        if(!slot.state || slot.state==='已提取'){mark(i,'提取未完成');slot.reject(error);}
    });});
    const archiveResult=archive && !archived ? complete.then(async()=>{
        await Promise.all(slots.map(slot=>slot.saved));
        if(!archiveChanged || Object.keys(records).length!==paragraphs.length)return;
        if(tooLarge)return 'oversize';
        signal.throwIfAborted();
        const result=await library.saveStoryArchive({replyKey:archive.key,mode:archiveMode,records,staged,legacyRecordings,
            valid:archive.valid},{maxReplies:cfg.maxFiles,maxMiB:cfg.maxMiB});
        if(result==='saved'){
            staged.clear();
            paragraphs.forEach(p=>mark(p.anchor,'已存录音'));
        }
        return result;
    }).catch(error=>{
        if(!signal.aborted){diagnosticError('storage',error);return 'failed';}
    }) : Promise.resolve();
    return {group,complete,archiveResult,observe(fn){listener=fn;slots.forEach((slot,i)=>{if(slot.state)fn(i,slot.state);});}};
}
