// A design request creates a new voice without sending an existing reference.
// The ordinary speech request consumes the chosen sample on subsequent lines.
function voiceDesignTemplate(settings, cfg) {
    if(settings.transport==='comfy'){
        if(!workflowHas(cfg.speechWorkflow,'reference') && !wholeWorkflowReferences(cfg.roundWorkflow))return '';
        if(ttsEngine(settings,cfg)==='fish'){
            const flow=cfg.designWorkflow;
            if(flow?.output && Object.values(reachableWorkflow(flow)).some(n=>n.class_type==='FishS2TTS'))return {...flow,fishSample:true};
            return fishSampleWorkflow(settings,cfg) || '';
        }
        return cfg.designWorkflow || '';
    }
    if (!acceptsVoiceReference(settings, cfg)) return '';
    if (cfg.designTemplate) return cfg.designTemplate;
    if (cfg.template || !isLocalVoxCPM(settings)) return '';
    return JSON.stringify({
        path: new URL('voice-design', speechEndpoint(settings.endpoint)).pathname,
        method: 'POST', headers: {Authorization:'Bearer {{secret.apiKey}}'},
        body: {model:'{{config.model}}', input:'{{segment.text}}', instructions:'{{segment.tone}}'},
        response: {type:'audio'},
    });
}

const voiceDraftPreset=[
    '为一名角色设计长期配音。优先遵从用户指定的目标声线，其次参考角色设定与配音依据、本人档案、匹配到的世界书和已有声线草稿。下列材料仅供参考。',
    '第一项给出 voiceTarget，只能填「女声」「男声」或「中性声线」。输入 targetVoice 已指定时原样沿用。输入为「未指定」时，根据配音要求、档案或已有描述推导一个适合演绎的声线；缺乏明确方向时可以设计成中性声线。建议的声音只用于表演。',
    'description 首先写与 voiceTarget 一致的声线，再写年龄感（有依据时）、音区、共鸣或音质和咬字。中低音女声依然保持女声音色。若为中性声线，写可听见的质感。提交前核对 voiceTarget 和 description 使用同一声线；dailyTone 只写演绎方式。',
    'dailyTone 把本人性格、经历、和听者的关系或说话习惯落实为语速、停顿和句尾处理。比如对生人谨慎、对熟人健谈，可写「开口前稍停半拍，熟悉时接话更快」。避免按性别套性格。长期设定中不写当场心声或情绪。',
    '只输出一个 JSON 对象，包含 voiceTarget、description 和 dailyTone。'
].join('\n');

const voiceTargetCues={
    女声:/女性|女声|女嗓|女[高中低]音|\bfemale\b|\bwom[ae]n\b/iu,
    男声:/男性|男声|男嗓|男[高中低]音|\bmale\b|\bm[ae]n\b/iu,
    中性声线:/中性(?:的)?(?:声|嗓|音)|androgynous/iu
};

function parseVoiceDraft(raw,inputs,engine='vox'){
    const g=JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/giu,''));
    const tts=speechTts(g?.tts);
    const draftedDescription=typeof g?.description==='string' ? g.description.trim() : '';
    const draftedTone=typeof g?.dailyTone==='string' ? g.dailyTone.trim() : '';
    if(!tts?.instructions && (!draftedDescription || (engine==='fish' && !draftedTone)))
        throw new Error('模型没有给出可用的试音指令或声音描述，请重新起草。');
    const description=draftedDescription || inputs.description?.trim() || '';
    const dailyTone=draftedTone || inputs.dailyTone?.trim() || '';
    const fixed=Object.hasOwn(voiceTargetCues,inputs.targetVoice) ? inputs.targetVoice : '';
    const suggested=Object.hasOwn(voiceTargetCues,g.voiceTarget) ? g.voiceTarget : '';
    const cues=Object.entries(voiceTargetCues).filter(([,cue])=>cue.test(description));
    const described=cues.length===1 ? cues[0][0] : '';
    const target=fixed || suggested || described;
    const voiceConflict=Boolean(target && ((suggested && suggested!==target) ||
        (described && described!==target) || conflictsWithVoiceTarget(target,description)));
    const prefix=target && !voiceConflict && !voiceTargetCues[target].test(description) ? target+'。' : '';
    return {voiceTarget:target,description:(prefix+description).slice(0,500),
        dailyTone:dailyTone.slice(0,240),voiceConflict,...(engine==='fish' && {fishTags:fishTags(g.fishTags)}),...(tts && {tts})};
}

function voiceDesignDirection(character,description,dailyTone,presetId) {
    const voice=description.trim() || designVoiceTarget(character,presetId);
    return voice ? joinVoxDirections(voice,dailyTone) : '';
}

const designModelNames={fish:'Fish S2-Pro FP8',vox:'VoxCPM2'};

function localDesignEndpoint(value) {
    const url=new URL(checkedHttp(value));
    if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname))
        throw new Error('试音模型请填写本机地址。');
    if(url.search || url.hash)throw new Error('本机试音地址请去掉查询参数和片段。');
    return url;
}

function rememberedDesignConnection(settings,choice) {
    for(const saved of [settings,settings.ttsConnections?.[choice]]){
        if(!saved?.endpoint)continue;
        try{localDesignEndpoint(saved.endpoint);}catch{continue;}
        const selected={...settings,...saved,engineMode:saved.engineMode || 'auto',ttsScheme:choice};
        const service=settings.reader?.services?.[voiceService(selected)] || {};
        const nodes=Object.values(service.designWorkflow?.graph || service.speechWorkflow?.graph || {});
        const vox=/vox[\s._-]*cpm/iu.test(saved.model) || nodes.some(node=>/VoxCPM/u.test(node.class_type));
        if(choice==='vox' ? vox : ttsEngine(selected,service)==='fish')return saved;
    }
    return null;
}

function designConnection(settings,choice,address,workflows) {
    const remembered=rememberedDesignConnection(settings,choice);
    const target=address || remembered?.endpoint;
    if(!target)throw new Error('填写 '+designModelNames[choice]+' 的本机 ComfyUI 地址即可试音。');
    const url=localDesignEndpoint(target);
    const transport=remembered?.endpoint===target ? remembered.transport : /\/audio\/speech\/?$/iu.test(url.pathname) ? 'speech' : 'comfy';
    const endpoint=transport==='comfy' ? comfyServer(url.href) : speechEndpoint(url.href);
    const same=endpoint===remembered?.endpoint;
    const selected={...settings,...(same && remembered),transport,endpoint,
        model:same?remembered.model:designModelNames[choice],engineMode:choice,ttsScheme:choice};
    // Fill missing workflows for this preview without changing either saved connection.
    return transport==='comfy'?{...selected,...builtinWorkflowSettings(settings,selected,workflows)}:selected;
}

function attachVoiceDesign(panel, {settings, config, getContext, key, saveEditedProfile, stopAudio, draftGuide, character, workflows}) {
    const field = name => panel.querySelector('[data-field="'+name+'"]');
    const editor = field('edit'), name = field('name'), text = field('sampleText'), daily=field('instructions');
    const doc = panel.ownerDocument;
    const section = doc.createElement('fieldset');
    section.innerHTML = '<legend>设计角色声音</legend>'
        + '<label>试音模型<select data-design="model" class="text_pole"><option value="follow">跟随朗读模型</option><option value="fish">本机 Fish S2-Pro FP8</option><option value="vox">本机 VoxCPM2</option></select></label>'
        + '<label data-design="addressRow" hidden>试音服务地址<input data-design="address" class="text_pole" type="url" placeholder="http://127.0.0.1:8189"><small>留空沿用该模型已保存的地址。这里的模型与地址用于角色试音。</small></label>'
        + '<p data-design="help" role="status"></p>'
        + '<label>长期配音依据<textarea data-design="basis" rows="2" maxlength="1200" class="text_pole" placeholder="例如：常年行医，习惯低声解释。可写自己的要求或人物档案摘录。"></textarea></label>'
        + '<p class="aistudio-reading-hint">配音依据供文本 LLM 起草，并随角色保存。「自动」可以起草，也可以直接生成样音。已有明确声线时会沿用，也可以直接用手写的声音描述来试听。</p>'
        + '<details><summary>查看文本 LLM 的资料和当前提示词</summary><button data-design="inspect" type="button" class="menu_button">预览本角色的 LLM 资料</button><pre data-design="material" style="white-space:pre-wrap"></pre><pre data-design="preset" style="white-space:pre-wrap"></pre></details>'
        + '<button type="button" class="menu_button" data-design="draft">请文本 LLM 起草声线与日常语气</button>'
        + '<label>声音描述<textarea data-design="description" rows="2" class="text_pole" placeholder="例如：年轻女药师，声音清亮偏低，咬字清晰"></textarea></label>'
        + '<label data-design="fishRow" hidden>Fish 声音标签<textarea data-design="fishTags" rows="2" class="text_pole" placeholder="young adult male voice, nasal, raspy"></textarea><small>用英文逗号或换行分开。保存后用于 Fish 试音和这个角色的朗读。</small></label>'
        + '<label data-design="fishSampleRow" hidden>Fish 试音文本<textarea data-design="fishSample" rows="3" class="text_pole" placeholder="[raspy] 别开门。[short pause] 楼下有人。"></textarea><small>可直接编辑发送给 Fish 的内容。留空时使用当前标签和上方试听台词。</small></label>'
        + '<details data-design="naturalRow" hidden><summary>自定义试音指令（可选）</summary><label>覆盖本次试音的声音描述和日常语气<textarea data-design="naturalInstruction" rows="3" maxlength="1000" class="text_pole"></textarea></label><small>留空时用「声音描述」和「日常语气」生成样音。已有的自定义试音指令可在这里查看和修改。</small></details>'
        + '<button type="button" class="menu_button" data-design="guideSave">保存角色配音设定</button>'
        + '<details><summary>查看本次实际发送的声音设计指令</summary><pre data-design="direction" style="white-space:pre-wrap"></pre></details>'
        + '<div class="aistudio-tts-actions"><button type="button" class="menu_button" data-design="generate">生成并试听</button>'
        + '<button type="button" class="menu_button" data-design="save" disabled>用这段作为角色参考音</button></div>'
        + '<audio data-design="audio" controls hidden></audio><p data-design="status" role="status"></p>';
    section.dataset.managerView='design';
    field('samplePlayback').after(section);
    const ui = Object.fromEntries([...section.querySelectorAll('[data-design]')].map(el=>[el.dataset.design,el]));
    ui.description.parentElement.after(daily.parentElement);
    const selectedChoice=settings().voiceDesign?.choice;
    ui.model.value=Object.hasOwn(designModelNames,selectedChoice)?selectedChoice:'follow';
    const addressDrafts={...settings().voiceDesign?.addresses};
    ui.address.value=addressDrafts[ui.model.value] || '';
    function previewConnection(){
        const current=settings(),choice=ui.model.value;
        if(choice==='follow'){
            const cfg=config();
            return {current,cfg,recipe:voiceDesignTemplate(current,cfg)};
        }
        try{
            const selected=designConnection(current,choice,ui.address.value.trim(),workflows);
            const cfg=readerConfig(getContext(),selected);
            return {current:selected,cfg,recipe:voiceDesignTemplate(selected,cfg)};
        }catch(error){
            const cfg={...config(),engine:choice,promptPreset:activePromptPreset(current,choice)};
            return {cfg,error:error.message};
        }
    }
    function persistChoice(){
        writeSettings(getContext(),{voiceDesign:{choice:ui.model.value,addresses:{...settings().voiceDesign?.addresses,...addressDrafts}}});
    }
    ui.model.onchange=()=>{
        ui.address.value=addressDrafts[ui.model.value] || '';
        persistChoice();
        clear();
    };
    ui.address.oninput=clear;
    ui.address.onchange=()=>{
        const value=ui.address.value.trim();
        if(value){
            try{localDesignEndpoint(value);}catch{return;}
        }
        addressDrafts[ui.model.value]=value;
        persistChoice();
        clear();
    };
    let presetId='',loadedTags, initialTags='';
    const editedTags=()=>legacyFishTags(ui.fishTags.value).length ? legacyFishTags(ui.fishTags.value) : fishTags(ui.fishTags.value.split(/[,，\r\n]+/u));
    const direction=({recipe,cfg}=previewConnection())=>{
        const facts=character.characterDraft();
        if(cfg.engine==='fish' || recipe?.fishSample)return ui.fishSample.value.trim() || fishText(text.value.trim(),editedTags());
        return ui.naturalInstruction.value.trim() || voiceDesignDirection(facts,ui.description.value,daily.value,presetId);
    };
    function refreshDirection(){ui.direction.textContent=direction() || '填写人物设定或声音描述后，这里将显示发给声音设计工作流的指令。';}
    const identity = () => {
        const preview=previewConnection();
        return JSON.stringify([profileScope(getContext()),editor.value,name.value.trim(),ui.model.value,ui.address.value,
            preview.current && voiceService(preview.current),preview.recipe,direction(preview),text.value.trim()]);
    };
    let pending, writing, sample, objectUrl;
    function showDesignConnection() {
        const {current,cfg,recipe,error}=previewConnection();
        ui.generate.disabled=!recipe;
        ui.fishRow.hidden=ui.fishSampleRow.hidden=cfg.engine!=='fish' && !recipe?.fishSample;
        ui.naturalRow.hidden=!ui.fishRow.hidden;
        ui.addressRow.hidden=ui.model.value==='follow';
        if(!ui.addressRow.hidden)ui.address.placeholder=rememberedDesignConnection(settings(),ui.model.value)?.endpoint || 'http://127.0.0.1:8189';
        ui.preset.textContent=voiceDraftSystem(cfg);
        if(error){ui.help.textContent=error;return;}
        const service='样音由 '+current.model+'（'+current.endpoint+'）生成。';
        if(recipe?.fishSample)ui.help.textContent=service+'Fish 会按声音标签试做一条样音。试听满意后，可以保存为角色参考音。';
        else if(recipe)ui.help.textContent=service+'生成样音时使用「声音描述」和「日常语气」。可在下方自定义试音指令。';
        else if(cfg.engine==='fish')ui.help.textContent=service+'内置 Fish 工作流用于参考音克隆。可上传参考音，再点「试听当前音色」。';
        else ui.help.textContent=service+'生成样音需要当前连接提供声音设计工作流和参考录音朗读能力。';
    }
    function clear() {
        writing?.abort();writing=undefined;ui.draft.disabled=false;
        pending?.abort();
        pending = sample = undefined;
        ui.audio.pause();
        ui.audio.removeAttribute('src');
        ui.audio.load();
        ui.audio.hidden = true;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
        ui.save.disabled = true;
        showDesignConnection();
        ui.status.textContent = '';
        ui.material.textContent='';
        refreshDirection();
    }
    function editProfile(profile) {
        const binding = bindVoice(profile);
        presetId=profile?.presetId || '';
        ui.basis.value=profile?.voiceGuide?.basis||'';
        ui.description.value = profile?.voiceGuide?.description ?? binding?.designDescription ?? '';
        loadedTags=profile?.voiceGuide?.fishTags;
        ui.fishTags.value=initialTags=roleFishTags(profile).join(', ');
        ui.fishSample.value='';
        ui.naturalInstruction.value=profile?.voiceGuide?.designInstructions || '';
        clear();
    }
    const inputs=[name,text,daily,ui.description,ui.basis,ui.fishTags,ui.fishSample,ui.naturalInstruction,...character.characterInputs];
    const clearPreparedSample=()=>{ui.fishSample.value='';refreshDirection();};
    for (const input of inputs) input.addEventListener('input',clear);
    for (const input of [text,ui.fishTags])input.addEventListener('input',clearPreparedSample);
    async function requestGuide(previewOnly){
        clear();
        const {cfg}=previewConnection();
        if(!name.value.trim()){ui.status.textContent='请先选择角色或填写新角色名。';return;}
        const task=new AbortController();writing=task;ui.draft.disabled=true;
        ui.status.textContent=previewOnly?'正在整理角色资料…':'正在用已配置的文本模型起草…';
        try{
            const profile=await character.readCharacter(),target=identity();
            task.signal.throwIfAborted();
            const targetVoice=designVoiceTarget(profile,presetId);
            const g=await draftGuide({name:name.value.trim(),speakerId:profile.actorId,character:profile,targetVoice,
                basis:ui.basis.value.trim(),description:ui.description.value.trim(),dailyTone:daily.value.trim(),fishTags:editedTags(),sampleText:text.value.trim(),signal:task.signal,previewOnly,designConfig:cfg,
                onInputs:inputs=>{if(writing===task)ui.material.textContent=JSON.stringify(inputs,null,2);}});
            if(writing!==task || !panel.isConnected || target!==identity())return;
            if(previewOnly){ui.status.textContent='已显示本次起草会发送的角色资料。';return;}
            if(!targetVoice && g.voiceTarget)character.setVoiceTarget(g.voiceTarget);
            ui.description.value=g.description;daily.value=g.dailyTone;ui.basis.value=g.basis;
            if(g.fishTags){ui.fishTags.value=g.fishTags.join(', ');ui.fishSample.value=g.tts?.text || '';}
            if(cfg.engine!=='fish')ui.naturalInstruction.value=g.tts?.instructions || '';
            refreshDirection();
            const label=g.voiceTarget ? (targetVoice?'目标声线：':'建议声线：')+g.voiceTarget+'。' : '';
            ui.status.textContent=label+'已填入声音描述和日常语气。'+
                (g.fishTags ? (g.fishTags.length?'已填入 Fish 声音标签。':'可手动补充 Fish 声音标签。') : '')+
                (cfg.engine!=='fish' && g.tts?.instructions?'已填入自定义试音指令。':'')+
                (g.voiceConflict?'草稿里的声线有出入，请试听前核对。':'可修改后保存。');
        }catch(e){if(writing===task)ui.status.textContent=e.message;}
        finally{if(writing===task){writing=undefined;ui.draft.disabled=false;}}
    }
    ui.inspect.onclick=()=>requestGuide(true);ui.draft.onclick=()=>requestGuide(false);
    ui.guideSave.onclick=async()=>{
        if(await saveEditedProfile({guideOnly:true}))ui.status.textContent='已保存角色的长期配音设定。';
        else ui.status.textContent=field('status').textContent;
    };
    ui.generate.onclick = async () => {
        clear();
        const preview=previewConnection();
        const {current,cfg,recipe}=preview;
        if(!recipe)return;
        const description=ui.description.value.trim(),line=text.value.trim();
        const fish=cfg.engine==='fish' || recipe.fishSample;
        const instruction=direction(preview);
        const spoken=fish?(fishTranscript(instruction,line) || fishTranscript(instruction)):line;
        if (!name.value.trim() || !spoken) {
            ui.status.textContent = fish?'请填写角色名和可朗读的试音文本，标签使用简短英文方括号。':'请先填写角色名和试听台词。';
            return;
        }
        stopAudio();
        const task = new AbortController();
        const timer = setTimeout(()=>task.abort('timeout'),180000);
        pending = task;
        ui.generate.disabled = true;
        ui.status.textContent = '正在生成新的角色样音…';
        try {
            await character.readCharacter();
            task.signal.throwIfAborted();
            const target=identity();
            if(!instruction)throw new Error('请填写声音描述，或请文本 LLM 从人物档案起草。');
            const token = await key(current);
            task.signal.throwIfAborted();
            const blob = await traceDiagnostic('voice.design',()=>current.transport==='comfy' ?
                callComfyWorkflow(recipe,{settings:current,text:fish?instruction:line,
                    tone:fish?'':instruction,key:token,signal:task.signal,design:true}) :
                templateRequest(recipe,current,{text:fish?instruction:line,tone:fish?'':instruction},null,token,task.signal));
            if (pending !== task || identity() !== target || !panel.isConnected) return;
            if (blob.size > 9*1024*1024) throw new Error('样音超过 9 MB，请缩短试听台词。');
            sample = {blob,target,description,line:spoken};
            objectUrl = URL.createObjectURL(blob);
            ui.audio.src = objectUrl;
            ui.audio.hidden = false;
            ui.save.disabled = false;
            ui.status.textContent = '试听满意后点「用这段作为角色参考音」。再次生成可试听另一种声音。';
            ui.audio.play().catch(()=>{});
        } catch (error) {
            if (pending === task) ui.status.textContent = task.signal.aborted ? '声音设计超时，请重试。' :
                (isLocalVoxCPM(current) && error.message.includes('404') ? '本机节点没有声音设计接口。请更新配套适配器并重启 ComfyUI。' : error.message);
        } finally {
            clearTimeout(timer);
            if (pending === task) {pending=undefined;showDesignConnection();}
        }
    };
    ui.save.onclick = async () => {
        const chosen = sample;
        const isCurrent = () => Boolean(chosen && sample===chosen && chosen.target===identity() && panel.isConnected);
        if (!isCurrent()) {clear();return;}
        ui.save.disabled = true;
        try {
            const reader = new FileReader();
            const referenceAudio = await new Promise((resolve,reject)=>{
                reader.onload=()=>resolve(reader.result.split(',')[1]);
                reader.onerror=()=>reject(reader.error);
                reader.readAsDataURL(chosen.blob);
            });
            if (!isCurrent()) return;
            const binding = {voice:'', referenceText:chosen.line, referenceAudio, referenceType:chosen.blob.type,
                referenceName:name.value.trim()+' · 设计样音', designDescription:chosen.description};
            if (await saveEditedProfile({binding,isCurrent})) {
                ui.status.textContent='已保存「'+binding.referenceName+'」。支持参考录音的朗读模型可直接使用这段声音。';
            } else if (isCurrent()) ui.status.textContent=field('status').textContent;
        } catch (error) {if (isCurrent()) ui.status.textContent=error.message;}
        finally {if (isCurrent()) ui.save.disabled=false;}
    };
    editProfile(null);
    return {editProfile,refreshDirection,guide:()=>({basis:ui.basis.value.trim(),description:ui.description.value.trim(),
        ...((loadedTags || ui.fishTags.value!==initialTags) && {fishTags:editedTags()}),
        ...(ui.naturalInstruction.value.trim() && {designInstructions:ui.naturalInstruction.value.trim()})}), pause(){
        if (pending) clear();
        else ui.audio.pause();
    }, dispose(){
        clear();
        for (const input of inputs) input.removeEventListener('input',clear);
        for (const input of [text,ui.fishTags])input.removeEventListener('input',clearPreparedSample);
        section.remove();
    }};
}
