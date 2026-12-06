const defaultPromptPresets = Object.freeze({
    vox: Object.freeze({id:'builtin-vox',name:'VoxCPM2 · 内置',extraction:'',design:''}),
    fish: Object.freeze({
        id:'builtin-fish',name:'Fish S2-Pro · 内置',
        extraction:'按实际台词标注轻声、重音、语气转折和停顿。只在原文或场景支持时添加 Fish 句内标签。',
        design:'Fish 的情绪标签留给本句演绎。长期标签优先描述年龄感、音区、共鸣、音质和吐字。'
    })
});

function ttsScheme(value) {
    return value==='fish' ? 'fish' : 'vox';
}

function modelUsesFish(model) {
    return /(?:^|[^a-z0-9])(?:fish(?:[\s._/-]*audio)?|s2[\s._/-]*pro)(?=$|[^a-z0-9])/iu.test(String(model||''));
}

function ttsEngine(settings,config={}) {
    if(settings.engineMode==='fish' || settings.engineMode==='vox')return settings.engineMode;
    const workflow=config.speechWorkflow || config.roundWorkflow;
    if(settings.transport==='comfy' && workflow?.output){
        const nodes=Object.values(reachableWorkflow(workflow));
        if(nodes.some(n=>/^FishS2(?:TTS|VoiceCloneTTS|MultiSpeakerTTS|MultiSpeakerSplitTTS)$/u.test(n.class_type)))return 'fish';
        if(nodes.some(n=>/VoxCPM/u.test(n.class_type)))return 'vox';
    }
    return modelUsesFish(settings.model)?'fish':'vox';
}

function activePromptPreset(settings, scheme=ttsEngine(settings)) {
    const library=settings.promptPresets;
    return library?.custom?.find(p=>p.id===library.assignments?.[scheme]) ?? defaultPromptPresets[scheme];
}

function changePromptPresets(settings, {action,scheme,id,fields}) {
    const current=settings.promptPresets || {};
    let custom=[...(current.custom || [])];
    const assignments={...current.assignments};
    const index=custom.findIndex(p=>p.id===id);
    if(action==='assign'){
        if(id===defaultPromptPresets[scheme].id)delete assignments[scheme];
        else if(index>=0)assignments[scheme]=id;
        else throw new Error('找不到此自定义预设。');
    }else if(action==='delete'){
        if(index<0)throw new Error('内置预设不能删除。');
        custom.splice(index,1);
        for(const name of Object.keys(assignments))if(assignments[name]===id)delete assignments[name];
    }else if(action==='create' || action==='save'){
        if(action==='save' && index<0)throw new Error('内置预设不能修改，请先复制。');
        const name=fields.name.trim();
        if(!name)throw new Error('请填写预设名称。');
        const preset={id:action==='create'?crypto.randomUUID():id,name,
            extraction:fields.extraction?.trim() || '',design:fields.design?.trim() || ''};
        const systems=Object.fromEntries(['original','summary','meeting','design']
            .map(key=>[key,fields.systems?.[key]?.trim()]).filter(([,value])=>value));
        if(Object.keys(systems).length)preset.systems=systems;
        if(action==='create')custom.push(preset);
        else custom[index]=preset;
        return {custom,assignments,id:preset.id};
    }
    return {custom,assignments};
}

function voiceDraftSystem(config) {
    const override=config.promptPreset?.systems?.design;
    const guidance=config.promptPreset?.design;
    const contract=config.engine==='fish'?'\n额外返回 fishTags 数组，每项是简短英文声音标签，不带方括号。根据声线、年龄感、音区、共鸣和吐字给出少量标签，如 young adult male voice、raspy、nasal。把描述和日常语气保留在原字段。输入给了试音台词 sampleText 时，额外返回 tts:{text}，包含处理后的完整 Fish 试音文本。方括号内放英文标签，方括号外逐字保留试音台词。':'';
    if(override)return override;
    return voiceDraftPreset+contract+(guidance?'\n配音方案的声音设计要求：'+guidance:'');
}

function attachPromptPresets(group,getContext,stop) {
    const doc=group.ownerDocument;
    readerNote(group,'每种 TTS 方案可选一份文本 LLM 提示词。预设保存在插件里，切换服务地址、端口、存档或 ComfyUI 实例时可继续使用。');
    readerNote(group,'内置预设可查看和复制。自定义预设可直接编辑完整提示词，保存后生效。请保留提示词要求的 JSON 字段供插件读取。');
    function field(label,tag) {
        const row=doc.createElement('label'), input=doc.createElement(tag);
        row.textContent=label;input.className='text_pole';row.append(input);group.append(row);
        return input;
    }
    function button(label,action) {
        const el=doc.createElement('button');
        el.type='button';el.className='menu_button';el.textContent=label;
        el.onclick=()=>{try{action();}catch(error){status.textContent=error.message;}};
        actions.append(el);return el;
    }
    function fill(select,items,value) {
        select.replaceChildren();
        for(const [key,label] of items){
            const option=doc.createElement('option');option.value=key;option.textContent=label;select.append(option);
        }
        select.value=value;
    }
    const scheme=field('为哪个 TTS 方案选择预设','select');
    fill(scheme,[['vox','VoxCPM2 / 通用 TTS'],['fish','Fish S2-Pro']],'vox');
    const assigned=field('这个方案正在使用的预设','select');
    const selected=field('查看或编辑预设','select');
    const name=field('预设名称','input');name.maxLength=80;
    const previewMode=field('查看哪种朗读的提示词','select');
    fill(previewMode,[['original','正文原文'],['summary','正文旁白摘要'],['meeting','商议发言者档案']],'original');
    const extraction=field('提取人物与当句语气的完整提示词','textarea');
    const design=field('起草角色声音设定的完整提示词','textarea');
    extraction.rows=9;design.rows=7;
    extraction.maxLength=design.maxLength=16000;
    const actions=doc.createElement('div');actions.className='aistudio-tts-actions';group.append(actions);
    const status=doc.createElement('p');status.setAttribute('role','status');group.append(status);
    const current=()=>readSettings(getContext());
    const presets=()=>[...Object.values(defaultPromptPresets),...(current().promptPresets?.custom || [])];
    function commit(change) {
        const {id,...promptPresets}=changePromptPresets(current(),change);
        writeSettings(getContext(),{promptPresets});
        return id;
    }
    let draft, mode;
    function promptSettings(promptPreset){
        const engine=promptPreset.id.startsWith('builtin-')?promptPreset.id.slice(8):scheme.value;
        const meeting=mode==='meeting';
        return {mode:meeting?'original':mode,meeting,storyBatch:!meeting,
            autoGuide:readerConfig(getContext()).autoGuide,engine,promptPreset};
    }
    function showPrompts(){
        extraction.value=extractionSystem(promptSettings(draft));
        design.value=voiceDraftSystem(promptSettings(draft));
    }
    function readDraft(){
        const baseline={...draft,systems:undefined},systems={...draft.systems};
        const fields=[
            [mode,extraction.value,extractionSystem(promptSettings(baseline))],
            ['design',design.value,voiceDraftSystem(promptSettings(baseline))]
        ];
        for(const [key,value,base] of fields){
            if(value.trim() && value.trim()!==base.trim())systems[key]=value.trim();
            else delete systems[key];
        }
        return {...draft,name:name.value,systems};
    }
    const save=button('保存自定义预设',()=>{
        stop();show(commit({action:'save',id:selected.value,fields:readDraft()}));status.textContent='已保存自定义预设。';
    });
    const remove=button('删除自定义预设',()=>{
        if(!doc.defaultView.confirm('删除此预设？使用它的方案将恢复内置预设。'))return;
        stop();commit({action:'delete',id:selected.value});show();status.textContent='已删除。';
    });
    button('复制为自定义预设',()=>{
        const id=commit({action:'create',fields:{...readDraft(),name:(name.value.slice(0,75)+' · 副本')}});
        show(id);status.textContent='已创建副本。编辑并保存后，在上方为方案选用。';
    });
    button('新建自定义预设',()=>{
        const id=commit({action:'create',fields:{...defaultPromptPresets[scheme.value],name:'新预设'}});
        show(id);name.focus();status.textContent='已创建。填写名称和提示词后保存。';
    });
    previewMode.onchange=()=>{
        draft=readDraft();
        mode=previewMode.value;
        showPrompts();
    };
    function edit() {
        const preset=presets().find(p=>p.id===selected.value) || activePromptPreset(current(),scheme.value);
        const builtin=preset.id.startsWith('builtin-');
        draft=preset;
        mode=previewMode.value;
        name.value=preset.name;
        name.readOnly=extraction.readOnly=design.readOnly=save.disabled=remove.disabled=builtin;
        showPrompts();
    }
    function show(id) {
        const list=presets(), active=activePromptPreset(current(),scheme.value).id;
        const options=list.map(p=>[p.id,p.name]);
        fill(assigned,options.filter(([key])=>key===defaultPromptPresets[scheme.value].id || !key.startsWith('builtin-')),active);
        fill(selected,options,id || active);
        edit();
    }
    assigned.onchange=()=>{
        try{
            stop();commit({action:'assign',scheme:scheme.value,id:assigned.value});show();
            status.textContent='该方案将使用选中的预设。';
        }catch(error){status.textContent=error.message;show();}
    };
    scheme.onchange=()=>{show();status.textContent='';};
    selected.onchange=()=>{edit();status.textContent='';};
    return ()=>{
        scheme.value=readerConfig(getContext()).engine;show();status.textContent='';
    };
}
