// A design request creates a new voice without sending an existing reference.
// The ordinary speech request consumes the chosen sample on subsequent lines.
function voiceDesignTemplate(settings, cfg) {
    if(settings.transport==='comfy')return (workflowHas(cfg.speechWorkflow,'reference') || wholeWorkflowReferences(cfg.roundWorkflow)) && cfg.designWorkflow || '';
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
    '只输出 JSON 对象，字段顺序为 {"voiceTarget":"…","description":"…","dailyTone":"…"}。'
].join('\n');

const voiceTargetCues={
    女声:/女性|女声|女嗓|女[高中低]音|\bfemale\b|\bwom[ae]n\b/iu,
    男声:/男性|男声|男嗓|男[高中低]音|\bmale\b|\bm[ae]n\b/iu,
    中性声线:/中性(?:的)?(?:声|嗓|音)|androgynous/iu
};

function parseVoiceDraft(raw,inputs){
    const g=JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/giu,''));
    if(typeof g?.description!=='string' || !g.description.trim() || typeof g.dailyTone!=='string' || !g.dailyTone.trim())
        throw new Error('模型没有给出声音描述和日常语气，请重新起草。');
    const description=g.description.trim();
    const fixed=Object.hasOwn(voiceTargetCues,inputs.targetVoice) ? inputs.targetVoice : '';
    const suggested=Object.hasOwn(voiceTargetCues,g.voiceTarget) ? g.voiceTarget : '';
    const cues=Object.entries(voiceTargetCues).filter(([,cue])=>cue.test(description));
    const described=cues.length===1 ? cues[0][0] : '';
    const target=fixed || suggested || described;
    const voiceConflict=Boolean(target && ((suggested && suggested!==target) ||
        (described && described!==target) || conflictsWithVoiceTarget(target,description)));
    const prefix=target && !voiceConflict && !voiceTargetCues[target].test(description) ? target+'。' : '';
    return {voiceTarget:target,description:(prefix+description).slice(0,500),
        dailyTone:g.dailyTone.trim().slice(0,240),voiceConflict};
}

function voiceDesignDirection(character,description,dailyTone,presetId) {
    const facts={...character.dossier,gender:character.gender,personality:character.personalityOverride || character.dossier.personality,
        language:character.language || character.dossier.language};
    const target=designVoiceTarget(character,presetId);
    const missingTarget=target && !voiceTargetCues[target].test(description) ? target : '';
    const voice=[missingTarget,description.trim()].filter(Boolean).join('，');
    const lines=[];
    const add=(label,value,limit)=>{if(value?.trim())lines.push(label+'：'+value.trim().replace(/\s+/gu,' ').slice(0,limit));};
    add('声音描述',voice,260);add('日常语气',dailyTone,140);add('性格',facts.personality,180);
    for(const key of ['voice','speechStyle','accent','catchphrase','language','age'])add(dossierLabels[key],facts[key],80);
    add('补充角色设定',character.roleNotes,200);
    for(const key of ['identity','occupation','species','origin','relationship','addressTerms','background','history','appearance'])add(dossierLabels[key],facts[key],120);
    if(!target)add('角色性别',facts.gender,80);
    return Array.from(lines.join('\n')).slice(0,1450).join('');
}

function attachVoiceDesign(panel, {settings, config, getContext, key, saveEditedProfile, stopAudio, draftGuide, character}) {
    const missingTarget='请先在「设计目标声线」选择女声、男声或中性声线。';
    const field = name => panel.querySelector('[data-field="'+name+'"]');
    const editor = field('edit'), name = field('name'), text = field('sampleText'), daily=field('instructions');
    const doc = panel.ownerDocument;
    const section = doc.createElement('fieldset');
    section.innerHTML = '<legend>设计角色声音</legend><p data-design="help"></p>'
        + '<label>长期配音依据<textarea data-design="basis" rows="2" maxlength="1200" class="text_pole" placeholder="例如：常年行医，习惯低声解释。可写自己的要求或人物档案摘录。"></textarea></label>'
        + '<p class="aistudio-reading-hint">供文本 LLM 起草声线与日常语气，随角色设定保存。选「自动」时，插件会沿用明确的角色性别或内置声线；资料里没有明确声线时，交给 LLM 建议。生成样音前可以修改建议声线。</p>'
        + '<details><summary>查看文本 LLM 的资料和默认预设</summary><button data-design="inspect" type="button" class="menu_button">预览本角色的 LLM 资料</button><pre data-design="material" style="white-space:pre-wrap"></pre><pre data-design="preset" style="white-space:pre-wrap"></pre></details>'
        + '<button type="button" class="menu_button" data-design="draft">请文本 LLM 起草声线与日常语气</button>'
        + '<label>声音描述<textarea data-design="description" rows="2" class="text_pole" placeholder="例如：年轻女药师，声音清亮偏低，咬字轻柔从容"></textarea></label>'
        + '<button type="button" class="menu_button" data-design="guideSave">保存角色配音设定</button>'
        + '<details><summary>查看本次实际发送的声音设计指令</summary><pre data-design="direction" style="white-space:pre-wrap"></pre></details>'
        + '<div class="aistudio-tts-actions"><button type="button" class="menu_button" data-design="generate">生成并试听</button>'
        + '<button type="button" class="menu_button" data-design="save" disabled>用这段作为角色参考音</button></div>'
        + '<audio data-design="audio" controls hidden></audio><p data-design="status" role="status"></p>';
    field('samplePlayback').after(section);
    const ui = Object.fromEntries([...section.querySelectorAll('[data-design]')].map(el=>[el.dataset.design,el]));
    ui.preset.textContent=voiceDraftPreset;
    const template = () => voiceDesignTemplate(settings(), config());
    let presetId='';
    const direction = () => voiceDesignDirection(character.characterDraft(),ui.description.value,daily.value,presetId);
    function refreshDirection(){ui.direction.textContent=direction() || '填写人物设定或声音描述后，这里将显示发给声音设计工作流的指令。';}
    const identity = () => JSON.stringify([profileScope(getContext()), editor.value, name.value.trim(),
        voiceService(settings()), template(), direction(), text.value.trim()]);
    let pending, writing, sample, objectUrl;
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
        ui.generate.disabled = !template();
        ui.status.textContent = '';
        ui.material.textContent='';
        refreshDirection();
    }
    function editProfile(profile) {
        const binding = bindVoice(profile,settings());
        presetId=profile?.presetId || '';
        ui.basis.value=profile?.voiceGuide?.basis||'';
        ui.description.value = profile?.voiceGuide?.description ?? binding?.designDescription ?? '';
        clear();
        ui.help.textContent = ui.generate.disabled
            ? '仍可维护文字设定。要生成样音，可导入设计工作流并在朗读工作流中绑定参考音，或选用本机 VoxCPM2 配音适配器。'
            : '用声音描述、日常语气和人物设定指导试听台词的演绎。可展开下方预览核对发给 TTS 的指令。';
    }
    const inputs=[name,text,daily,ui.description,ui.basis,...character.characterInputs];
    for (const input of inputs) input.addEventListener('input',clear);
    async function requestGuide(previewOnly){
        clear();
        if(!name.value.trim()){ui.status.textContent='请先选择角色或填写新角色名。';return;}
        const task=new AbortController();writing=task;ui.draft.disabled=true;
        ui.status.textContent=previewOnly?'正在整理角色资料…':'正在用已配置的文本模型起草…';
        try{
            const profile=await character.readCharacter(),target=identity();
            task.signal.throwIfAborted();
            const targetVoice=designVoiceTarget(profile,presetId);
            const g=await draftGuide({name:name.value.trim(),speakerId:profile.actorId,character:profile,targetVoice,
                basis:ui.basis.value.trim(),description:ui.description.value.trim(),dailyTone:daily.value.trim(),signal:task.signal,previewOnly,
                onInputs:inputs=>{if(writing===task)ui.material.textContent=JSON.stringify(inputs,null,2);}});
            if(writing!==task || !panel.isConnected || target!==identity())return;
            if(previewOnly){ui.status.textContent='已显示本次起草会发送的角色资料。';return;}
            if(!targetVoice && g.voiceTarget)character.setVoiceTarget(g.voiceTarget);
            ui.description.value=g.description;daily.value=g.dailyTone;ui.basis.value=g.basis;refreshDirection();
            const label=g.voiceTarget ? (targetVoice?'目标声线：':'建议声线：')+g.voiceTarget+'。' : '';
            ui.status.textContent=label+'已填入声音描述和日常语气。'+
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
        const current = settings(), recipe = template(), description = ui.description.value.trim(), line = text.value.trim();
        if (!recipe) return;
        if (!designVoiceTarget(character.characterDraft(),presetId)) {ui.status.textContent=missingTarget;return;}
        if (!name.value.trim() || !line) {
            ui.status.textContent = '请先填写角色名和试听台词。';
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
            const target=identity(),instruction=direction();
            if(!instruction)throw new Error('请填写声音描述或补充角色设定，也可先从人物档案起草声线。');
            const token = await key(current);
            task.signal.throwIfAborted();
            const blob = await traceDiagnostic('voice.design',()=>current.transport==='comfy' ?
                callComfyWorkflow(recipe,{settings:current,text:line,tone:instruction,key:token,signal:task.signal,design:true}) :
                templateRequest(recipe,current,{text:line,tone:instruction},null,token,task.signal));
            if (pending !== task || identity() !== target || !panel.isConnected) return;
            if (blob.size > 9*1024*1024) throw new Error('样音超过 9 MB，请缩短试听台词。');
            sample = {blob,target,description,line};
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
            if (pending === task) {pending=undefined;ui.generate.disabled=!template();}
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
                ui.status.textContent='已保存「'+binding.referenceName+'」。下次商议会使用这段参考音。';
            } else if (isCurrent()) ui.status.textContent=field('status').textContent;
        } catch (error) {if (isCurrent()) ui.status.textContent=error.message;}
        finally {if (isCurrent()) ui.save.disabled=false;}
    };
    editProfile(null);
    return {editProfile,refreshDirection,guide:()=>({basis:ui.basis.value.trim(),description:ui.description.value.trim()}), pause(){
        if (pending) clear();
        else ui.audio.pause();
    }, dispose(){
        clear();
        for (const input of inputs) input.removeEventListener('input',clear);
        section.remove();
    }};
}
