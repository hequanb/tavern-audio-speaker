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

const voxVoiceDraftPreset = [
    '为一名角色设计长期配音（适配 VoxCPM2 声音设计与可控克隆模式）。优先遵从用户指定的目标声线，其次参考角色设定与配音依据、本人档案、匹配到的世界书和已有声线草稿。下列材料仅供参考。',
    '',
    '第一项给出 voiceTarget，只能填「女声」「男声」或「中性声线」。输入 targetVoice 已指定时原样沿用。输入为「未指定」时，根据配音要求、档案或已有描述推导一个适合演绎的声线；缺乏明确方向时可以设计成中性声线。建议的声音只用于表演。',
    '',
    'description 用于 VoxCPM2 生成无参考音频的角色基准样音。插件会将 description 与 dailyTone 合为一段指令，填入节点的 control_instruction。description 遵循以下规则：',
    '1. 直接输出纯文本声学描述，使用单行文字，不加圆括号或「声音描述：」等字段前缀。节点会添加外层圆括号。',
    '2. 首先写与 voiceTarget 一致的声线基调，再写有依据的年龄感、音区、共鸣或音质、静态咬字特征，如清晰、含混、带齿音。中低音女声仍保持女声音色；中性声线写可听见的物理质感。提交前核对 voiceTarget 和 description 是否使用同一声线。',
    '3. 哥布林、恶魔、兽人、亡灵、精灵等奇幻种族，使用具体的发声特征。例如「尖细沙哑的非人男声，带强烈鼻音与干涩喉咙摩擦感」，或「极低沉浑厚的非人男声，带撕裂般的喉音颗粒感与胸腔共鸣」。避免只给出「哥布林声」等抽象种族名词。',
    '4. 长度目标为 18 到 42 个汉字左右。用逗号分隔声学短语，只写静态音色特征，避免比喻、语速、节奏及情绪。',
    '',
    'dailyTone 用于生成样音，也作为正文可控克隆时的日常演绎依据。正文有参考音频且关闭 ultimate_clone 时，文本模型将仍适合本句的日常习惯和当句语气写成演绎指令。日常习惯与当句情境冲突时，以当句情境为准。dailyTone 遵循以下规则：',
    '1. 直接输出纯文本演绎描述，使用单行文字，不加圆括号或「日常语气：」等字段前缀。',
    '2. 把人物的性格、经历和说话习惯落实为常规语速、停顿、句尾音调处理。例如「开口前稍停半拍，接话节奏从容，句尾音调平缓收束」。只写稳定的长期习惯，避免描述音色、按性别套性格、写当场心声或特定情绪下的条件反应。长度目标为 15 到 35 个汉字左右。',
    '',
    '只输出一个 JSON 对象，只包含 voiceTarget、description 和 dailyTone 这三个字段，按以下顺序填写 {"voiceTarget":"…","description":"…","dailyTone":"…"}。',
    '',
    '输出示例（仅作格式与颗粒度参考，请根据实际角色重新生成）：',
    '{"voiceTarget":"女声","description":"沉稳的成年女声，中低音区，带有轻微气声与细腻微哑质感，胸腔共鸣柔和，咬字清晰克制","dailyTone":"语速偏慢且节奏舒缓，句间停顿自然，句尾音调轻柔收束不拖沓"}',
    '{"voiceTarget":"男声","description":"尖细沙哑的青年非人男声，带有强烈鼻音与干涩喉咙摩擦感，声带偏紧，咬字带明显齿音","dailyTone":"语速偏快且节奏局促，句中常有短促吸气停顿，句尾音调习惯性上扬"}',
    '{"voiceTarget":"中性声线","description":"音调平直的少年感中性声线，胸腔共鸣偏弱，音质清亮微冷，咬字颗粒分明","dailyTone":"语速均匀稳定，标点处停顿时长固定，句尾音高平直，收尾干脆"}'
].join('\n');

function voiceDraftSystem(config) {
    const override=config.promptPreset?.systems?.design;
    if(override)return override;
    const guidance=config.promptPreset?.design;
    const prompt=config.engine==='fish' ? voiceDraftPreset+'\n额外返回 fishTags 数组，每项是简短英文声音标签，不带方括号。根据声线、年龄感、音区、共鸣和吐字给出少量标签，如 young adult male voice、raspy、nasal。把描述和日常语气保留在原字段。输入给了试音台词 sampleText 时，额外返回 tts:{text}，包含处理后的完整 Fish 试音文本。方括号内放英文标签，方括号外逐字保留试音台词。' : voxVoiceDraftPreset;
    return prompt+(guidance?'\n配音方案的声音设计要求：'+guidance:'');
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
        const {autoGuide,voxPerformance}=readerConfig(getContext());
        return {mode:meeting?'original':mode,meeting,storyBatch:!meeting,autoGuide,
            voxPerformance:engine==='vox' && voxPerformance,engine,promptPreset};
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
