function bindVoice(profile, settings) {
    if (!profile) return null;
    if (!profile.bindings) return profile.voice || profile.referenceAudio ? profile : null;
    const binding = profile.bindings[voiceService(settings)];
    return binding && (binding.voice || binding.referenceAudio) ? { ...profile, ...binding } : null;
}

function acceptsVoiceReference(settings, cfg) {
    if(settings.transport==='comfy'){
        if(cfg.forWholeRound)return wholeWorkflowReferences(cfg.roundWorkflow);
        return workflowHas(cfg.speechWorkflow,'reference') || (!cfg.speechWorkflow && wholeWorkflowReferences(cfg.roundWorkflow));
    }
    return cfg.template ? cfg.template.includes('{{voice.referenceAudio}}') : isLocalVoxCPM(settings);
}

const builtInDefaultVoice = '内置旁白';

function defaultReadingVoice(settings, cfg) {
    if(settings.transport==='comfy' && settings.voice===builtInDefaultVoice &&
        builtInNarrator?.reference && acceptsVoiceReference(settings,cfg))return builtInNarrator.reference;
    return {voice:settings.voice};
}

function dedicatedVoice(profile, settings, cfg) {
    const binding=bindVoice(profile,settings);
    return binding && (binding.voice || acceptsVoiceReference(settings,cfg)) ? binding : null;
}

function roleVoiceStatus(profile, settings, cfg) {
    if(dedicatedVoice(profile,settings,cfg))return '已保存当前服务的专属音色。';
    return cfg.allowDefault===false
        ? '当前角色尚无专属音色。按你的设置，朗读会暂停并提示绑定。'
        : '当前角色尚无专属音色，朗读时会用通用默认音色。';
}

function voiceFor(segment, settings, cfg) {
    const actor = segment.speaker;
    const preset = speakerPreset(actor);
    if (preset) {
        const profile = resolveVoicePreset(settings, preset, cfg);
        if (!profile.voice && !acceptsVoiceReference(settings, cfg))
            throw new Error('请给「'+preset.name+'」绑定当前服务的音色，或选择支持参考录音的模板。');
        return profile;
    }
    if (actor.startsWith('UNKNOWN')) return defaultReadingVoice(settings,cfg);
    const named=findProfile(settings.profiles,actor);
    const profile = segment.speakerId ? settings.profiles.find(p=>p.actorId===segment.speakerId) ||
        (named?.actorId ? null : named) : named;
    const binding = dedicatedVoice(profile,settings,cfg);
    if (!binding && cfg.allowDefault===false) throw new Error('请给「'+actor+'」'+(segment.speakerId?'（人物标识 '+segment.speakerId+'）':'')+'绑定当前服务的音色，或启用默认声回退。');
    return binding || {...defaultReadingVoice(settings,cfg),language:profile?.language,instructions:profile?.instructions,voiceGuide:profile?.voiceGuide};
}

function attachReferencePlayback(doc, before, {key,stopAudio}={}) {
    const play=doc.createElement('button');
    play.type='button';
    play.className='menu_button aistudio-reference-play';
    play.textContent='播放原始参考录音';
    play.hidden=true;
    const audio=doc.createElement('audio');
    audio.className='aistudio-reference-audio';
    audio.ariaLabel='原始参考录音';
    audio.controls=true;
    audio.hidden=true;
    const status=doc.createElement('p');
    status.role='status';
    before.before(play,audio,status);
    let reference,request,objectUrl;
    function stop(){
        request?.abort();
        request=undefined;
        if(objectUrl){
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
            URL.revokeObjectURL(objectUrl);
            objectUrl=undefined;
        }
        audio.hidden=true;
        play.disabled=false;
        status.textContent='';
    }
    play.onclick=async()=>{
        if(!reference)return;
        const {binding,path,current}=reference;
        stopAudio?.();
        stop();
        const task=new AbortController();
        request=task;
        play.disabled=true;
        status.textContent='正在读取参考录音…';
        try{
            let blob;
            if(binding.referenceAudio){
                const bytes=Uint8Array.from(atob(binding.referenceAudio),c=>c.charCodeAt(0));
                blob=new Blob([bytes],{type:voiceAudioTypes[audioExtension(bytes,binding)]});
            }else{
                const token=await key?.(current);
                task.signal.throwIfAborted();
                blob=await readComfyReference(current,path,token,task.signal);
            }
            if(request!==task)return;
            objectUrl=URL.createObjectURL(blob);
            audio.src=objectUrl;
            audio.hidden=false;
            status.textContent='';
            await audio.play();
        }catch(error){
            if(request!==task)return;
            status.textContent=error.name==='NotAllowedError' ? '请点击录音播放器上的播放键。' :
                error.name==='NotSupportedError' ? '浏览器无法播放这段参考录音。' : error.message;
        }finally{
            if(request===task){request=undefined;play.disabled=false;}
        }
    };
    return {stop,select(binding,path,current){
        stop();
        reference=(binding?.referenceAudio || path)?{binding,path,current}:undefined;
        play.hidden=!reference;
    }};
}

function attachVoiceFields(panel, settings, config, readArchiveDossier, onDossierChange, referenceOptions) {
    const button = panel.querySelector('[data-field="saveProfile"]');
    function field(label,type) {
        const row = panel.ownerDocument.createElement('label');
        row.textContent=label;
        const input=panel.ownerDocument.createElement(type==='textarea'?'textarea':'input');
        if(type!=='textarea')input.type=type;
        input.className='text_pole';row.append(input);button.before(row);
        return input;
    }
    const actorId=field('宿主人物标识（可选）','text'), gender=field('角色性别','text');
    const targetRow=panel.ownerDocument.createElement('label');targetRow.textContent='设计目标声线';
    const voiceTarget=panel.ownerDocument.createElement('select');voiceTarget.className='text_pole';
    for(const [value,label] of [['','自动（有设定时沿用，否则由 LLM 建议）'],['女声','女声'],['男声','男声'],['中性声线','中性声线']]){
        const option=panel.ownerDocument.createElement('option');option.value=value;option.textContent=label;voiceTarget.append(option);
    }
    targetRow.append(voiceTarget);button.before(targetRow);
    const personality=field('角色性格','textarea');personality.rows=2;personality.maxLength=800;
    personality.placeholder='默认沿用档案，可改写。例如：对生人寡言，对熟人爱开玩笑。';
    const archive=field('用于声音设计的人物档案','textarea'), notes=field('补充角色设定','textarea');
    archive.readOnly=true;archive.rows=5;archive.placeholder='选定人物后读取游戏档案；资料暂缺时可在下方补充。';
    notes.rows=3;notes.maxLength=3000;notes.placeholder='写这个人长期的身份、经历、说话方式或典型台词。保存后，声线设计和商议提取都会参考。';
    const lang=field('默认语言','text');
    const doc=panel.ownerDocument;
    const referenceStatus=doc.createElement('p');
    referenceStatus.className='aistudio-reading-hint aistudio-reference-status';
    referenceStatus.role='status';
    const reference=doc.createElement('input');
    reference.type='file';
    reference.accept='audio/*';
    reference.hidden=true;
    const chooseReference=doc.createElement('button');
    chooseReference.type='button';
    chooseReference.className='menu_button';
    chooseReference.textContent='选择新的参考录音';
    chooseReference.onclick=()=>reference.click();
    const pendingReference=doc.createElement('p');
    pendingReference.className='aistudio-reading-hint aistudio-reference-pending';
    pendingReference.role='status';
    reference.onchange=()=>{
        const file=reference.files?.[0];
        pendingReference.textContent=file ? '待保存：'+file.name+'。点「保存角色音色」后生效。' : '';
        pendingReference.hidden=!file;
    };
    button.before(referenceStatus);
    const referencePlayback=attachReferencePlayback(doc,button,referenceOptions);
    button.before(chooseReference,reference,pendingReference);
    const referenceText=field('参考录音原文','text');
    const nameInput=panel.querySelector('[data-field="name"]');
    gender.maxLength=80;gender.placeholder='自动读取人物档案，也可手填；未注明可留空';
    let genderSource='',customPersonality=false,dossier={}, lookupId, lookup, revision=0;
    function showArchive(){
        archive.value=Object.entries(dossierLabels).filter(([k])=>dossier[k]).map(([k,label])=>label+'：'+dossier[k]).join('\n');
    }
    function syncDossier(){
        const name=nameInput.value?.trim(), id=actorId.value?.trim();
        const target=JSON.stringify([name,id]);
        if(lookupId===target || gender.disabled || !name || !readArchiveDossier)return;
        if(lookupId!==undefined){
            dossier={};showArchive();
            if(genderSource==='archive'){gender.value='';genderSource='';}
            if(!customPersonality)personality.value='';
        }
        lookupId=target;
        const version=++revision;
        lookup=readArchiveDossier(name,id).then(value=>{
            if(version!==revision || nameInput.value.trim()!==name || actorId.value.trim()!==id)return;
            dossier={...dossier,...speakerDossier(value)};showArchive();
            if(genderSource!=='manual' && dossier.gender){gender.value=dossier.gender;genderSource='archive';}
            if(!customPersonality)personality.value=dossier.personality || '';
            onDossierChange?.();
        }).catch(()=>{}); // An unavailable game archive still permits manual editing.
    }
    gender.oninput=()=>{genderSource=gender.value.trim()?'manual':'';};
    personality.oninput=()=>{customPersonality=Boolean(personality.value.trim());};
    nameInput.addEventListener?.('change',syncDossier);actorId.onchange=syncDossier;
    function characterDraft(){
        const value=gender.value?.trim() || dossier.gender || '';
        return {actorId:actorId.value?.trim() || '',gender:value,genderSource:value?(genderSource || 'archive'):'',voiceTarget:voiceTarget.value || '',
            personalityOverride:customPersonality?personality.value.trim():'',dossier:{...dossier},roleNotes:notes.value?.trim() || '',language:lang.value?.trim() || ''};
    }
    async function readCharacter(){
        syncDossier();await lookup;
        return characterDraft();
    }
    actorId.placeholder='宿主传入已绑定的标识时，优先按标识选声';
    function showReference(profile,binding,current) {
        const prefix='当前服务参考录音：';
        const audioName=binding?.referenceName?.trim();
        const path=current.transport==='comfy' && comfyReferencePath(binding?.voice);
        referencePlayback.select(binding,path,current);
        if(binding?.referenceAudio){
            const source=binding.builtInReference?'内置':'已保存';
            referenceStatus.textContent=prefix+source+(audioName?'「'+audioName+'」':'录音');
        }else if(path){
            referenceStatus.textContent=prefix+'ComfyUI 文件「'+path+'」';
        }else{
            const bindings=profile?.bindings || current.voicePresets?.[profile?.presetId]?.bindings || {};
            const savedElsewhere=Object.values(bindings).some(voice=>voice.referenceAudio);
            referenceStatus.textContent=prefix+(savedElsewhere?'录音已绑定到其他服务':'尚未绑定');
        }
    }
    async function readBinding(voice, previous, current, useDefault=false) {
        const previousBinding=bindVoice(previous,current);
        const replaceDefault=previousBinding?.builtInReference && voice;
        const existing=replaceDefault ? {} : previousBinding || {};
        const transcript=referenceText.value.trim();
        const binding={voice,referenceText:replaceDefault && transcript===previousBinding.referenceText?'':transcript,
            referenceAudio:existing.referenceAudio,referenceType:existing.referenceType,referenceName:existing.referenceName};
        if(existing.designDescription) binding.designDescription=existing.designDescription;
        const file=reference.files?.[0];
        if(!voice && !file && !binding.referenceAudio){
            if(!useDefault || config().allowDefault===false)throw new Error('请填写音色，或选择参考录音。');
            return defaultReadingVoice(current,config());
        }
        if(!binding.voice && !acceptsVoiceReference(current,config())){
            if(useDefault && !file && config().allowDefault!==false)return defaultReadingVoice(current,config());
            throw new Error('仅使用参考录音时，请选择本机 VoxCPM2 或包含参考录音变量的合成模板。');
        }
        if(file){
            if(isLocalVoxCPM(current) && !config().template && file.size>9*1024*1024) throw new Error('本机 VoxCPM2 请选择 9 MB 以内、最长 30 秒的参考录音。');
            const reader=new FileReader();
            binding.referenceAudio=await new Promise((resolve,reject)=>{
                reader.onload=()=>resolve(reader.result.split(',')[1]);
                reader.onerror=()=>reject(reader.error);reader.readAsDataURL(file);
            });
            binding.referenceName=file.name;binding.referenceType=file.type;
            delete binding.designDescription;
        }
        return binding;
    }
    return {
        characterInputs:[gender,voiceTarget,personality,notes,lang,actorId],characterDraft,readCharacter,
        stopReference:referencePlayback.stop,
        setVoiceTarget(value){voiceTarget.value=value;},
        editProfile(profile) {
            actorId.disabled=Boolean(profile?.presetId);
            actorId.value=profile?.actorId || '';
            revision++;lookup=lookupId=undefined;
            gender.disabled=Boolean(profile?.presetId);
            voiceTarget.value=profile?.voiceTarget || '';
            archive.disabled=gender.disabled;
            dossier=speakerDossier(profile?.dossier);showArchive();notes.value=profile?.roleNotes || '';
            customPersonality=Boolean(profile?.personalityOverride);
            personality.value=profile?.personalityOverride || dossier.personality || '';
            gender.value=profile?.gender || '';
            genderSource=gender.value ? profile.genderSource || 'manual' : '';
            syncDossier();
            const current=settings(),binding=bindVoice(profile,current);
            lang.value=profile?.language||'';
            reference.value='';
            pendingReference.textContent='';
            pendingReference.hidden=true;
            referenceText.value=binding?.referenceText||'';
            showReference(profile,binding,current);
        },
        async previewProfile(draft,previous,current) {
            return {...draft,language:lang.value.trim(),...await readBinding(draft.voice,previous,current,true)};
        },
        async saveProfile(profile,previous,designed) {
            const s=settings(), id=voiceService(s);
            const identity=actorId.value.trim();
            if(identity && (identity.length>128 || s.profiles.some(p=>p.name!==previous?.name && p.actorId===identity)))throw new Error('人物标识过长或已绑定到其他角色。');
            const language=lang.value.trim();
            profile={...profile,...await readCharacter()};
            if(designed?.guideOnly || (!designed && !profile.voice && !reference.files?.[0] && !bindVoice(previous,s)))
                return {...profile,actorId:identity,language};
            const binding=designed ? designed.binding : await readBinding(profile.voice,previous,s);
            return {...profile,actorId:identity,language,bindings:{...previous?.bindings,[id]:binding}};
        }
    };
}

function helperApi(name) {
    return globalThis.TavernHelper?.[name] || globalThis[name];
}

async function floorVariables(context, floor) {
    const message = context.chat?.[floor];
    const read = helperApi('getVariables');
    return read ? await read({type:'message',message_id:floor}) : message?.variables?.[message.swipe_id || 0] || {};
}

async function contextForFloor(context, floor, cfg, units, profiles) {
    const variables = cfg.actorPath ? await floorVariables(context,floor).catch(()=>({})) : {};
    const candidates = candidatePeople(variables,cfg.actorPath,units,profiles);
    const dossiers=tableSpeakerProfiles(candidates,peopleTable(variables,cfg.actorPath));
    for(const person of candidates){
        const local=profiles.find(p=>p.name===person.name);
        const source=speakerDossier(dossiers.find(p=>p.speaker===person.name));
        const archive={...speakerDossier(local?.dossier),...source};
        if(Object.keys(archive).length || local?.personalityOverride){
            person.archive=archive;
            person.profile={...archive,...(person.gender && {gender:person.gender}),...(local?.personalityOverride && {personality:local.personalityOverride})};
        }
        if(local?.roleNotes)person.roleNotes=local.roleNotes;
    }
    const getBook=helperApi('getWorldbook');
    const books=[];
    for(const line of cfg.books.split('\n').map(x=>x.trim()).filter(Boolean)) {
        if (!getBook) throw new Error('此宿主没有开放世界书读取接口。');
        const [book,entry] = line.split('#');
        const rows = await getBook(book);
        for(const item of rows) {
            const name=item.name || item.comment || '';
            if(entry ? name===entry : candidates.some(c=>name.includes(c.name))) books.push({name,text:item.content});
        }
    }
    return { candidates, books };
}

function renderSpeech(segment,profile,settings,cfg,key,signal) {
    if(settings.transport==='comfy')return callComfyWorkflow(cfg.speechWorkflow,{settings,profile,text:segment.text,
        tone:segment.tone||profile.instructions||settings.instructions||'',language:segment.language||profile.language||'',key,signal});
    if(cfg.template) return templateRequest(cfg.template,settings,segment,profile,key,signal);
    const tone=segment.tone || profile.instructions || settings.instructions;
    const language=segment.language || profile.language;
    const instructions=[language && ('朗读语言 '+language),tone].filter(Boolean).join('。');
    return synthesize({settings,profile,text:segment.text,instructions,key,signal});
}

function withCharacterDossiers(rows,candidates) {
    return rows.map(row=>{
        if(!row.speaker || row.aliasFor || row.speaker.startsWith('UNKNOWN') || speakerPreset(row.speaker))return row;
        const person=candidates.find(c=>(c.name===row.speaker || c.signature===row.speaker) && c.speakerId===row.speakerId);
        const dossier=speakerDossier(person?.archive || person?.profile || person);
        return Object.keys(dossier).length ? {...row,dossier} : row;
    });
}

function readingSpeakerKey(row,source,profiles){
    if(row.speakerId || source?.speakerId)return 'id:'+(row.speakerId || source.speakerId);
    const name=row.speaker?.startsWith('UNKNOWN') && source?.name ? source.name : row.speaker;
    const profile=findProfile(profiles,name);
    return profile?.actorId?'id:'+profile.actorId:'name:'+normalizedName(profile?.name || name || '旁白');
}

function waitForSpeechTurn(previous,speaker,signal,pauseMs){
    signal.throwIfAborted();
    if(previous.endedAt===undefined || previous.speaker===speaker)return;
    const remaining=pauseMs-(performance.now()-previous.endedAt);
    if(remaining<=0)return;
    return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{
            signal.removeEventListener('abort',abort);
            resolve();
        },remaining);
        function abort(){clearTimeout(timer);reject(signal.reason);}
        signal.addEventListener('abort',abort,{once:true});
    });
}

function meetingQueue(rows, plan, runtime, rememberPeople, candidates=[]) {
    runtime.signal.throwIfAborted();
    const resolved=plan.map(row=>{
        const source=rows[row.anchor];
        if(source.transientSpeaker || ['UNKNOWN','UNKNOWN|男声','UNKNOWN|女声'].includes(row.speaker)){
            const candidate=candidates.find(c=>(c.name===source.name || c.signature===source.name) && c.speakerId===source.speakerId);
            // Reconcile cached extractions too. An explicit voice tag on this
            // utterance is an override even if its speaker has a different profile.
            const explicit=source.transientSpeaker;
            const speaker=explicit || guestVoice(source.name,candidate,row.speaker);
            return {...row,speaker,aliasFor:'',...(source.speakerId && {speakerId:source.speakerId})};
        }
        return source.speakerId ? {...row,speakerId:source.speakerId} : row;
    });
    const profiles=rememberPeople(withCharacterDossiers(resolved.filter(row=>!rows[row.anchor].transientSpeaker),candidates));
    if(Array.isArray(profiles))runtime.settings={...runtime.settings,profiles};
    let index = 0;
    const groups = rows.map(()=>[]);
    const segments=resolved.map(row=>({...row,turnSpeaker:readingSpeakerKey(row,rows[row.anchor],runtime.settings.profiles)}));
    for(const row of segments) {
        for(const text of splitSpeech(row.text,runtime.cfg.maxChars))
            groups[row.anchor].push({index:index++,row:{...row,text}});
    }
    return {queue:audioQueue(runtime),groups,segments};
}

function prepareMeetingRound(rows, runtime, rememberPeople, processing='provided') {
    runtime.signal.throwIfAborted();
    const units = readingUnits(rows);
    if(processing==='extract')return extractMeetingRound(rows,units,runtime,rememberPeople);
    const metadata = units.map(({anchor},id)=>({id,language:rows[anchor].language,tone:rows[anchor].tone}));
    return meetingQueue(rows,finishPlan(units,metadata,'original',[]),runtime,rememberPeople);
}

async function meetingActors(rows, runtime, ctx, floor) {
    const {cfg,settings,signal}=runtime;
    const supplied=meetingProfiles(rows,runtime.profiles);
    const variables=floor>=0 && cfg.actorPath ? await floorVariables(ctx,floor).catch(()=>({})) : {};
    signal.throwIfAborted();
    const table=peopleTable(variables,cfg.actorPath);
    const actors=new Map();
    for(const row of rows){
        if(!row.name || row.name==='旁白' || /^UNKNOWN(?:\||$)/u.test(row.name) || row.transientSpeaker)continue;
        const key=JSON.stringify([row.name,row.speakerId || '']);
        if(actors.has(key))continue;
        const named=findProfile(settings.profiles,row.name);
        const local=row.speakerId ? settings.profiles.find(p=>p.actorId===row.speakerId) || (named?.actorId?null:named) : named;
        const name=local?.name || row.name;
        const lookup=[{name,speakerId:row.speakerId}];
        const ambiguous=rows.some(other=>other.name===row.name && other.speakerId!==row.speakerId);
        let fromTable;
        if((!ambiguous && (!named?.actorId || !row.speakerId || local)) || (local && local.name!==row.name)){
            fromTable=tableSpeakerProfiles(lookup,table)[0];
        }
        const fromHost=supplied.find(p=>p.speaker===row.name && (p.speakerId || '')===(row.speakerId || ''));
        const actor={name,...(name!==row.name && {signature:row.name}),...(row.speakerId && {speakerId:row.speakerId})};
        if(local){
            if(local.aliases?.length)actor.aliases=local.aliases;
            if(bindVoice(local,settings))actor.bound=true;
            if(local.instructions)actor.voiceStyle=local.instructions.slice(0,240);
            if(local.voiceGuide){actor.voiceGuide=local.voiceGuide.description;actor.voiceBasis=local.voiceGuide.basis;actor.guideOrigin=local.voiceGuide.origin;}
            if(local.language)actor.language=local.language;
            if(local.voiceTarget)actor.voiceTarget=local.voiceTarget;
        }
        const {speaker,speakerId,currentThought,...source}={...fromTable,...fromHost};
        const archive={...speakerDossier(local?.dossier),...speakerDossier(source)};
        const profile={...archive,...(typeof source.companion==='boolean' && {companion:source.companion})};
        if(local?.roleNotes)actor.roleNotes=local.roleNotes;
        actor.archive=archive;
        const gender=characterGender(local,profile.gender);
        if(gender)profile.gender=gender;
        if(local?.personalityOverride)profile.personality=local.personalityOverride;
        if(Object.keys(profile).length)actor.profile=profile;
        if(currentThought)actor.currentThought=currentThought;
        actors.set(key,actor);
    }
    return [...actors.values()];
}

async function meetingPeopleContext(rows, runtime, ctx, floor) {
    const {cfg,signal}=runtime;
    const candidates=await meetingActors(rows,runtime,ctx,floor), books=[];
    const getBook=helperApi('getWorldbook');
    if(!candidates.length || !getBook)return {candidates,books};
    let sources=cfg.books.split('\n').map(b=>b.trim()).filter(Boolean);
    if(!sources.length){
        const [bound,chat]=await Promise.all(['getCharWorldbookNames','getChatWorldbookName'].map(async api=>{
            try{return await helperApi(api)?.('current');}catch{return null;}
        }));
        sources=[bound?.primary,...(bound?.additional || []),chat].filter(Boolean);
    }
    const titles=new Map();
    for(const actor of candidates){
        for(const label of [actor.name,actor.signature,...(actor.aliases || [])].filter(Boolean)){
            for(const title of [label,label+'档案',label+'的档案',label+'人设',label+'设定','人物档案·'+label,'角色设定·'+label]){
                const key=normalizedName(title);
                titles.set(key,titles.has(key) && titles.get(key)!==actor?null:actor);
            }
        }
    }
    const seen=new Set();
    for(const source of new Set(sources)){
        signal.throwIfAborted();
        const [name,entry]=source.split('#');
        let entries;
        try{entries=await getBook(name);}catch{continue;}
        for(const item of entries || []){
            const title=item.name || item.comment || '', actor=titles.get(normalizedName(title));
            const key=JSON.stringify([name,item.uid ?? title]);
            if(!actor || (entry && entry!==title) || item.enabled===false || item.disable===true || seen.has(key) || typeof item.content!=='string' || !item.content.trim())continue;
            seen.add(key);
            books.push({name:title,speaker:actor.name,...(actor.speakerId && {speakerId:actor.speakerId}),text:item.content.trim().slice(0,1500)});
        }
    }
    return {candidates,books};
}

async function extractMeetingRound(rows,units,runtime,rememberPeople) {
    const {cfg,settings,signal}=runtime;
    if(cfg.extractor==='off')throw new Error('当前朗读设置已关闭文本提取。');
    const ctx=runtime.getContext();
    const floor=(ctx.chat || []).findLastIndex(m=>m && !m.is_user && !m.is_system);
    const {candidates,books}=await meetingPeopleContext(rows,runtime,ctx,floor);
    for(const unit of units)if(rows[unit.anchor].speakerId)unit.speakerId=rows[unit.anchor].speakerId;
    signal.throwIfAborted();
    // A guide generated by this round must not invalidate a replay of its own extraction.
    const promptActors=candidates.map(({archive,...actor})=>actor);
    const sourceActors=promptActors.map(actor=>{
        if(actor.guideOrigin!=='auto')return actor;
        const {voiceGuide,voiceBasis,voiceStyle,guideOrigin,...source}=actor;
        return source;
    });
    const cacheKey=runtime.archiveKey && 'plan-'+await readingHash([6,runtime.archiveKey,units,sourceActors,books,cfg.autoGuide,cfg.extractor,cfg.llmUrl,cfg.llmModel]);
    const savedPlan=cacheKey && await runtime.library.record(cacheKey);
    let plan=savedPlan;
    signal.throwIfAborted();
    if(!plan){
        plan=await extractPlan(units,promptActors,books,{...cfg,mode:'original',requireAll:true,meeting:true},(system,input)=>{
            runtime.onExtract?.(candidates.filter(c=>c.profile || c.bound || books.some(b=>b.speaker===c.name && b.speakerId===c.speakerId)).length,candidates.length);
            return readingModel(cfg,runtime.secret,system,input,signal);
        });
        signal.throwIfAborted();
        if(cacheKey)await runtime.library.saveRecord(cacheKey,plan);
    }
    const forReading=plan.map(row=>{
        const supplied=rows[row.anchor];
        const result={...row,language:supplied.language || row.language,tone:supplied.tone || row.tone};
        if(savedPlan && row.voiceGuide){
            const actor=(row.speakerId && settings.profiles.find(p=>p.actorId===row.speakerId)) || findProfile(settings.profiles,row.speaker);
            if(actor?.voiceGuide)delete result.voiceGuide;
        }
        return result;
    });
    return meetingQueue(rows,forReading,runtime,rememberPeople,candidates);
}

function prefetchMeetingAudio({queue,groups,wholeClip},anchor) {
    if(wholeClip)return wholeClip();
    const pending=groups[anchor].map(chunk=>queue.get(chunk.index,chunk.row));
    return pending[0];
}

function readingRequestQueue(limit) {
    const waiting=[];
    let running=0;
    function pump(){
        while(waiting.length && running<limit){
            const {start,signal,resolve,reject}=waiting.shift();
            if(signal.aborted){reject(signal.reason);continue;}
            running++;
            Promise.resolve().then(()=>{signal.throwIfAborted();return start();})
                .then(resolve,reject).finally(()=>{running--;pump();});
        }
    }
    return (start,signal)=>new Promise((resolve,reject)=>{
        waiting.push({start,signal,resolve,reject});pump();
    });
}

function audioQueue(runtime) {
    const { library, settings, cfg, key, signal }=runtime;
    const pending=new Map();
    const hashes=new Map();
    const run=runtime.runAudio || readingRequestQueue(cfg.concurrency);
    const voiceKeys=new Map();
    async function identify(segment,profile=voiceFor(segment,settings,cfg)) {
        const identity=JSON.stringify([segment.speaker,segment.speakerId]);
        let signature=voiceKeys.get(identity);
        if(!signature) {
            signature=await readingHash([voiceService(settings),settings.transport==='comfy'?cfg.speechWorkflow:cfg.template,settings.instructions,profile.voice,
                profile.instructions,profile.language,profile.referenceText,profile.referenceAudio]);
            voiceKeys.set(identity,signature);
        }
        return readingHash([signature,segment.text,segment.language,segment.tone]);
    }
    async function load(segment,index) {
        const profile=voiceFor(segment,settings,cfg),hash=await identify(segment,profile);
        hashes.set(index,hash);
        const previous=await library.clip(hash);
        signal.throwIfAborted();
        if(previous){diagnosticEvent('cache','hit');return previous;}
        const same=runtime.pendingClips?.get(hash);
        if(same)return same;
        async function render(){
            const token=await key;
            signal.throwIfAborted();
            const clip=await renderSpeech(segment,profile,settings,cfg,token,signal);
            signal.throwIfAborted();
            await library.saveClip(hash,clip,cfg);
            return clip;
        }
        const pendingClip=render();
        runtime.pendingClips?.set(hash,pendingClip);
        try{return await pendingClip;}finally{runtime.pendingClips?.delete(hash);}
    }
    return {
        identify,
        get(index,segment) {
            if(!pending.has(index)) {
                const promise=run(()=>load(segment,index),signal);
                promise.catch(()=>{});pending.set(index,promise);
            }
            return pending.get(index);
        },
        hash(index){return hashes.get(index);},
        release(index){pending.delete(index);hashes.delete(index);}
    };
}
