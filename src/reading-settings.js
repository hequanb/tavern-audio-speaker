const readerDefaults = {
    mode:'original', continuousNarration:'off', autoStory:'on', nextFloor:'on', storyPauseMs:500, liveMeeting:'on', speakerPauseMs:500, extractor:'http', llmUrl:'', llmModel:'',
    storyTextChars:6000, maxChars:420, concurrency:2, narrator:'', male:'', female:'', maxFiles:0, maxMiB:100,
    actorPath:'', books:'', template:'', designTemplate:'', autoGuide:'off', line:50, allowDefault:true
};

function readerConfig(context,settings=readSettings(context)) {
    const config = settings.reader || {};
    const card = context.characters?.[context.characterId]?.avatar || context.name2 || '';
    const service=config.services?.[voiceService(settings)];
    const reading = { ...readerDefaults, ...config.general, ...config.cards?.[card], ...service,
        sendVoiceDescription:service?.sendVoiceDescription };
    reading.extractor=reading.extractor==='off' ? 'off' : 'http';
    if(settings.transport==='comfy'){
        if(reading.speechWorkflow)reading.speechWorkflow=withVoxDefaultReference(withFishChineseDefault(reading.speechWorkflow,'speechWorkflow'));
        if(reading.roundWorkflow)reading.roundWorkflow=withFishChineseDefault(reading.roundWorkflow,'roundWorkflow');
    }
    reading.engine=ttsEngine(settings,reading);
    reading.voxPerformance=usesVoxCPM(settings,reading);
    reading.promptPreset=activePromptPreset(settings,reading.engine);
    reading.voiceDefaults=Object.fromEntries(voicePresets.map(preset=>{
        const profile=resolveVoicePreset(settings,preset,reading);
        return [preset.tag || '旁白',{voiceGuide:profile.voiceGuide?.description || '',voiceStyle:profile.instructions,
            ...(reading.engine==='fish' && {fishTags:roleFishTags(profile)})}];
    }));
    return reading;
}

function readerPanel(panel, getContext, library, stop, say, meetingRule, openReader, refreshVoiceEditor, licenseComment) {
    const doc = panel.ownerDocument;
    const details = doc.createElement('details');
    details.dataset.managerReader='';
    details.innerHTML = '<summary>朗读设置 · 小队商议、正文与录音</summary>';
    panel.querySelector('.aistudio-tts-body').prepend(details);
    const fields = {};
    const savedStatus=doc.createElement('p');savedStatus.setAttribute('role','status');
    let group=readerGroup(details,'外部多角色对话',true,'meeting');
    function field(id,label,type='text',items) {
        const row = doc.createElement('label');
        row.textContent = label;
        const input = doc.createElement(items ? 'select' : type === 'area' ? 'textarea' : 'input');
        if (items) for (const [value,text] of items) input.add(new Option(text,value));
        else if (type !== 'area') input.type = type;
        if (type === 'password') input.autocomplete = 'off';
        input.className = 'text_pole';
        row.append(input); group.append(row); fields[id] = input;
        return input;
    }
    const button = (label,action) => {
        const b=doc.createElement('button'); b.type='button'; b.className='menu_button'; b.textContent=label;
        b.onclick=async()=>{try { await action(); } catch(e) { savedStatus.textContent=e.message;say(e.message); }};
        group.append(b);return b;
    };
    field('liveMeeting','接收外部多角色对话发言','',[['on','开启'],['off','关闭']]);
    const pauseOptions=[['0','无停顿'],['250','0.25 秒'],['500','0.5 秒'],['1000','1 秒'],['2000','2 秒']];
    field('speakerPauseMs','商议换人停顿','',pauseOptions);
    readerNote(group,'上一位说完后再让下一位开口。同一个人接着说时保持连贯。整轮 VoxCPM2 录音会保存所选间隔，调整后首次播放会重新合成。');
    readerNote(group,'档案来自当前人物表、场景人物牌和已绑定的角色音色；同名人物优先按稳定标识匹配。插件也会查指定参考书，未指定时查本卡和本聊天绑定的世界书，仅读取与发言者同名或明确以其命名的档案条目。缺少资料时按本轮原话判断，声线不明的路人使用通用默认声。');
    meetingGuides(group,meetingRule,licenseComment);
    group=readerGroup(details,'文本模型与内置提取预设',false,'extraction');
    field('extractor','人物与语气提取','',[['http','使用插件的文本模型（默认）'],['off','关闭提取，正文按原文朗读']]);
    const extractionHelp=readerNote(group,'');
    field('autoGuide','商议中维护角色配音设定','',[['off','仅判断当句语气'],['on','同一次提取中维护常驻角色的声音提示词']]);
    readerNote(group,'仅在整轮提取时生效。自动设定须引用该角色档案或世界书依据。路人、当场心声和已手动保存的设定不参与自动更新。参考录音由你试听后选定。');
    readerNote(group,'正文分析、桥接提交的商议和旁白摘要都使用此处配置的模型。游戏作者若接入直接配音接口，可提交已经整理好的发言供插件合成。');
    field('llmUrl','提取 API 地址').placeholder='例如 http://127.0.0.1:7860/v1';
    field('llmKey','提取 API 密钥','password');
    const vault=deviceProxyKeys(doc.defaultView);
    const keyStatus=doc.createElement('p');keyStatus.setAttribute('role','status');group.append(keyStatus);
    const forgetKey=button('忘记此地址的提取密钥',async()=>{
        const endpoint=address(),id=credentialId(endpoint);
        const draft=fields.llmKey.value;
        save.disabled=forgetKey.disabled=true;
        try {
            await vault.remove(id);
            if(address()===endpoint && fields.llmKey.value===draft)fields.llmKey.value='';
            await refreshKeyStatus();
        } catch {throw new Error('无法从本设备移除提取密钥，请检查浏览器的站点存储权限。');}
        finally {save.disabled=forgetKey.disabled=false;}
    });
    const getModels=button('获取模型',loadModels);
    const modelStatus=doc.createElement('p');
    modelStatus.setAttribute('role','status');group.append(modelStatus);
    const choices=field('modelChoices','可用模型','',[]);
    const modelInput=field('llmModel','提取模型');
    modelInput.placeholder='从列表选择，或手动填写模型名';
    let secretEndpoint='', modelRequest, statusRevision=0;
    const address=()=>fields.llmUrl.value.trim();
    const credentialId=url=>'extraction:'+extractionEndpoints(url).chat;
    async function extractionKey(url) {
        const id=credentialId(url);
        const manual=url.trim()===secretEndpoint && address()===secretEndpoint && fields.llmKey.value.trim();
        if(manual)return manual;
        try {return await vault.read(id);}
        catch {throw new Error('无法读取此设备的提取密钥。请检查浏览器的站点存储权限，或在本页填写提取 API 密钥后重试。');}
    }
    async function refreshKeyStatus(){
        const revision=++statusRevision;
        if(fields.extractor.value!=='http')return;
        if(fields.llmKey.value.trim()){keyStatus.textContent='已输入密钥。点「保存朗读设置」后，下次打开会自动使用。';return;}
        let id;
        try {id=credentialId(address());}
        catch {keyStatus.textContent='先填写提取 API 地址。';return;}
        keyStatus.textContent='正在检查此地址的提取密钥…';
        let message;
        try {message=await vault.has(id) ? '此地址已保存提取密钥。留空会沿用，输入新密钥并保存可替换。' : '此地址尚未保存提取密钥。服务需要密钥时，请填写后点「保存朗读设置」。';}
        catch {message='当前页面无法读取设备密钥库，请检查浏览器的站点存储权限。';}
        if(revision===statusRevision)keyStatus.textContent=message;
    }
    function resetModels(){
        modelRequest?.abort();modelRequest=undefined;
        getModels.disabled=false;
        choices.replaceChildren();choices.parentElement.hidden=true;
        modelStatus.textContent='';
    }
    function syncEndpoint(){
        if(secretEndpoint!==address())fields.llmKey.value='';
        secretEndpoint=address();
    }
    function showExtractionApi(){
        resetModels();
        const hidden=fields.extractor.value!=='http';
        for(const node of [fields.llmUrl.parentElement,fields.llmKey.parentElement,keyStatus,forgetKey,getModels,modelStatus,modelInput.parentElement])node.hidden=hidden;
        extractionHelp.textContent={
            http:'填写插件自己的文本 API 地址、模型，以及该服务需要的密钥。点「获取模型」选择，或手填模型名，再点「保存朗读设置」。这套连接只做配音分析，出声使用单独配置的语音服务。',
            off:'正文保留原文和已有署名。桥接商议、旁白摘要和模型设计角色声音需要开启并配置提取模型。'
        }[fields.extractor.value];
        void refreshKeyStatus();
    }
    function syncChoice(){
        const model=modelInput.value.trim();
        choices.value=[...choices.options].some(option=>option.value===model)?model:'';
    }
    choices.onchange=()=>{if(choices.value)modelInput.value=choices.value;};
    modelInput.oninput=syncChoice;
    fields.llmUrl.oninput=()=>{syncEndpoint();resetModels();void refreshKeyStatus();};
    fields.llmKey.oninput=()=>{resetModels();void refreshKeyStatus();};
    fields.extractor.onchange=showExtractionApi;
    async function loadModels(){
        if(modelRequest || fields.extractor.value!=='http')return;
        syncEndpoint();
        resetModels();
        const active=new AbortController();
        modelRequest=active;getModels.disabled=true;
        modelStatus.textContent='正在获取模型…';
        const timer=setTimeout(()=>active.abort('timeout'),20000);
        try{
            const endpoint=address(),token=await extractionKey(endpoint);
            active.signal.throwIfAborted();
            const ids=await fetchExtractionModels(endpoint,token,active.signal);
            if(modelRequest!==active)return;
            active.signal.throwIfAborted();
            choices.replaceChildren(new Option('请选择模型',''),...ids.map(id=>new Option(id,id)));
            if(ids.includes(modelInput.value.trim()))syncChoice();
            choices.parentElement.hidden=false;
            modelStatus.textContent='已获取 '+ids.length+' 个模型。';
        }catch(error){
            if(modelRequest===active)modelStatus.textContent=active.signal.reason==='timeout'?'获取模型超时，可重试或手填模型名。':error.message;
        }finally{
            clearTimeout(timer);
            if(modelRequest===active){modelRequest=undefined;getModels.disabled=false;}
        }
    }
    const reloadPromptPresets=attachPromptPresets(readerGroup(details,'文本 LLM 提示词预设',false,'presets'),getContext,stop);
    group=readerGroup(details,'人物资料与别名（可选）',false,'people');
    field('actorPath','本卡人物表字段路径');
    readerNote(group,'例如 stat_data.cast。填写当前角色卡的人物表路径，层级之间用英文点。留空会跳过人物表。');
    readerNote(group,'路径找不到时，模型仍可参考发言署名和插件已存的角色；可用的人物资料会变少。检查只读取最近一个助手楼层，不会修改游戏变量。');
    let pathRevision=0;
    const pathResult=doc.createElement('p');pathResult.setAttribute('role','status');
    const checkPath=button('检查当前存档的人物表',async()=>{
        const path=fields.actorPath.value.trim(), ctx=getContext(), revision=++pathRevision;
        const floor=ctx.chat?.findLastIndex(m=>m && !m.is_user && !m.is_system) ?? -1;
        if(!path){pathResult.textContent='路径为空。朗读会跳过人物表。';return;}
        if(floor<0){pathResult.textContent='当前没有可检查的助手楼层。打开有正文的存档后再试。';return;}
        checkPath.disabled=true;pathResult.textContent='正在读取第 '+floor+' 楼…';
        try{
            const table=peopleTable(await floorVariables(ctx,floor),path);
            const names=table ? (Array.isArray(table)?table.map(p=>p?.姓名 || p?.name).filter(n=>typeof n==='string' && n):Object.keys(table)) : [];
            if(revision!==pathRevision)return;
            pathResult.textContent=!table ? '第 '+floor+' 楼没有在该路径找到人物表。请核对字段名，或留空跳过。'
                : names.length ? '第 '+floor+' 楼读到 '+names.length+' 项，例如「'+names.slice(0,3).join('」「')+'」。请核对这些是否是角色名。'
                : '第 '+floor+' 楼找到了表，但尚未读到角色名。';
        }catch{if(revision===pathRevision)pathResult.textContent='无法读取当前楼层变量，请确认游戏已开放人物资料。';}
        finally{checkPath.disabled=false;}
    });
    fields.actorPath.oninput=()=>{pathRevision++;pathResult.textContent='';};group.append(pathResult);
    field('books','参考世界书，每行填 书名 或 书名#条目名','area');
    fields.books.placeholder='可留空。这里仅读取人物资料，配音规则可在上方复制。';
    readerNote(group,'例：同伴档案#林舟。只填书名会查条目标题里含候选人名的条目。用于补充提取资料；留空可照常使用，书架绑定保持原样。');
    const peopleGroup=group;
    group=readerGroup(details,'正文朗读与播放',false,'story');
    field('autoStory','新正文生成完毕后自动朗读','',[['on','开启'],['off','关闭']]);
    readerNote(group,'新楼从第一段开始播放。已有楼层可随时手动播放。浏览器要求先交互时，点「播放」即可开始。');
    field('storyTextChars','每次文本提取最多正文字数','number');
    readerNote(group,'文本 LLM 一批分析多少正文，默认 6000 字。尽量按整段凑到上限，单段超长才拆。人物资料、提示词和前文另计。每批结果会马上交给语音合成，后续批次继续提取。');
    field('continuousNarration','整楼连播的旁白','',[['off','逐段合成'],['on','相邻旁白连续合成']]);
    readerNote(group,'连续合成沿用首段演法，遇到对话、语言变化或字数上限时分开。整楼回放按旁白组播放；从某段单独开始或跟读时按段合成，可准确定位。');
    field('storyPauseMs','正文换段或换人停顿','',pauseOptions);
    readerNote(group,'换到下一段，或同段里旁白与人物交替、人物换人时，默认留半秒。同一段里同一人因字数拆开的录音连续播放。跟读时等阅读线和音频就绪的时间计入间隔。');
    field('nextFloor','提前准备下一楼正文','',[['on','开启'],['off','关闭']]);
    readerNote(group,'本楼提取完后，可在后台提前提取并合成下一楼已定稿的正文。关闭时只准备本楼。');
    field('mode','正文朗读方式','',[['original','原文朗读'],['summary','旁白摘要＋完整对话']]);
    readerNote(group,'原文版按段朗读；摘要版允许模型缩短纯旁白，人物台词保留原话。外部多角色对话始终读本轮发言。');
    field('line','阅读触发线位置（从顶部算，%）','number');
    readerNote(group,'50 表示阅读区中线。跟读时，段落滚到这条线才开始播放。已提取的段落会在后台合成并保存。');
    button('打开剧情朗读',openReader);
    readerNote(group,'打开当前存档的正文楼层列表，可选楼层朗读、跟读或播放已有录音。');
    group=readerGroup(details,'声音缺失与合成分段',false,'limits');
    field('allowDefault','实名角色未绑定时','',[['true','使用通用默认音色'],['false','暂停并提示绑定']]);
    readerNote(group,'新出现或自动添加的角色默认用通用音色。想给角色单独配音，在「角色音色」绑定并保存。想逐一检查角色绑定时，可以选暂停提示。路人男声、女声使用对应预设。');
    field('maxChars','每个 TTS 请求最多字符','number'); field('concurrency','语音合成并发请求','',[['1','1'],['2','2']]);
    readerNote(group,'TTS 一次合成多少文字，默认 420 字。ComfyUI 会把放得下的完整段落装进同一个任务，到上限再另开一批，各段分别返回录音。单音频 API 只合并同段连续且角色、语言、语气相同的台词。并发数控制同时提交的任务数。');
    group=readerGroup(details,'自定义语音 API（高级）',false,'template');
    readerNote(group,'支持标准语音 API 请求的服务可留空。其他语音服务可按接口说明编写 JSON 模板。示例会填入编辑框，保存后才生效。');
    field('template','自定义 HTTP 合成模板（留空使用标准语音 API 请求）','area');
    button('载入示例模板',()=>{
        if(fields.template.value.trim() && !doc.defaultView.confirm('用内置示例替换编辑框中的模板？'))return;
        fields.template.value=JSON.stringify(sampleSpeechTemplate,null,2);
    });
    const insert = field('token','可插入的模板变量','',speechTemplateVariables.map(([key,label])=>[key,label+' · '+key]));
    const tokenHint=readerNote(group,'');
    insert.onchange=()=>{const item=speechTemplateVariables.find(([key])=>key===insert.value) || speechTemplateVariables[0];tokenHint.textContent='{{'+item[0]+'}}　'+item[2];};
    insert.onchange();
    button('插入变量',()=>{const t=fields.template;t.setRangeText('{{'+insert.value+'}}',t.selectionStart,t.selectionEnd,'end');t.focus();});
    const preview = doc.createElement('pre'); preview.style.whiteSpace='pre-wrap';
    button('预览请求',async()=>{preview.textContent=await templateRequest(fields.template.value||JSON.stringify(sampleSpeechTemplate),readSettings(getContext()),{text:'别点灯。',tone:'低声',language:'zh-CN'},null,'',null,true);});
    readerNote(group,'先把光标放进模板的字段值，再点「插入变量」。点「预览请求」会用示例台词展示替换结果，预览不会发起合成。');
    group.append(preview);
    field('designTemplate','声音设计请求模板（可选）','area');
    readerNote(group,'本机 VoxCPM2 留空即可。其他服务若有从文字设计声音的接口，可按它的文档填写独立模板：{{segment.tone}} 是声音描述，{{segment.text}} 是试听台词。模板须返回可播放音频，普通合成模板须使用 {{voice.referenceAudio}} 才能复用选中的样音。');
    group=readerGroup(details,'录音保存位置与空间',false,'storage');
    const loc = doc.createElement('p');loc.setAttribute('role','status');group.append(loc);
    function updateLocation(){loc.textContent='音频位置：'+library.location();}
    library.ready.then(updateLocation,e=>say(e.message));
    button('选择或重新连接音频目录',async()=>{stop();await library.choose();updateLocation();});
    readerNote(group,'录音会存进所选文件夹下的「Tavern Audio Speaker 录音库」。若浏览器拒绝访问，本次朗读会继续，新录音转存到站点音频库。要听原目录里的录音，请重新选择原来的上一级文件夹。');
    button('使用浏览器站点音频库',async()=>{stop();await library.useBrowser();updateLocation();});
    readerNote(group,'切回这个浏览器、这个游戏站点的录音库。两种位置各自保留录音，切换后从所选位置读写，不会搬动旧文件。清除站点数据会清掉浏览器内的录音。切换会停止当前朗读。');
    field('maxFiles','最多保留录音回复数','number');field('maxMiB','游戏录音容量上限（MiB）','number');
    readerNote(group,'默认在此浏览器保留最近 100 MiB 游戏录音。正文录音按单条回复归档和淘汰，每条备选回复独立计算。容量满时先清理最早归档的录音。填 0 可取消对应上限。角色设定和参考录音单独保存。');

    const cfg = () => readerConfig(getContext());
    group=peopleGroup;
    button('确认待定别名',()=>{
        const ctx=getContext(), current=readSettings(ctx), scope=profileScope(ctx);
        const pending=current.aliasSuggestions?.[scope] || [];
        if(!pending.length){say('当前没有待确认别名。');return;}
        const profiles=current.profiles.map(p=>({...p,aliases:[...p.aliases]}));
        for(const item of pending){
            const target=findProfile(profiles,item.for);
            if(target && !findProfile(profiles,item.name) && doc.defaultView.confirm('将「'+item.name+'」绑定为「'+target.name+'」的别名？'))target.aliases.push(item.name);
        }
        writeSettings(ctx,{profiles,aliasSuggestions:{...current.aliasSuggestions,[scope]:[]}});
        say('已处理候选别名。');
    });
    readerNote(group,'逐条查看模型建议的别名。比如把「林舟姑娘」关联到「林舟」，只有你确认才会绑定。');
    group=details;
    function reload(){
        const c=cfg();
        pathRevision++;pathResult.textContent='';savedStatus.textContent='';
        for(const [k,v] of Object.entries(c)) if(fields[k]) fields[k].value=String(v);
        syncEndpoint();showExtractionApi();reloadPromptPresets();
    }
    const save=button('保存朗读设置',async()=>{
        const ctx=getContext(), settings=readSettings(ctx), reader=settings.reader||{};
        const collect = keys=>Object.fromEntries(keys.map(k=>[k,fields[k].value.trim()]));
        const general=collect(['mode','continuousNarration','autoStory','nextFloor','liveMeeting','extractor','llmUrl','llmModel','autoGuide']);
        general.speakerPauseMs=Number(fields.speakerPauseMs.value);
        general.storyPauseMs=Number(fields.storyPauseMs.value);
        if(general.extractor==='http' && (general.llmUrl || general.llmModel || fields.llmKey.value.trim()))extractionEndpoints(general.llmUrl);
        if(general.extractor==='off' && general.mode==='summary') throw new Error('摘要模式需要提取模型。');
        const oldService=reader.services?.[voiceService(settings)] || {};
        const oldAllowDefault=cfg().allowDefault;
        const service=collect(['template','designTemplate']);
        if(service.designTemplate){
            try{JSON.parse(service.designTemplate);}catch{throw new Error('声音设计请求模板的 JSON 格式有误。');}
            if(!acceptsVoiceReference(settings,{...oldService,...service}))throw new Error('请在合成模板中使用 {{voice.referenceAudio}}，让角色能复用设计好的录音。');
        }
        if(service.template){
            try{JSON.parse(service.template);}catch{throw new Error('自定义语音 API 模板的 JSON 格式有误，请检查引号、逗号和括号。');}
        }
        for(const [k,min,max] of [['maxChars',1,1e7],['storyTextChars',1,1e7],['concurrency',1,2],['line',1,99],['maxFiles',0,1e7],['maxMiB',0,1e7]]){
            const n=Number(fields[k].value);
            if(!fields[k].value || !Number.isSafeInteger(n)||n<min||n>max) throw new Error('「'+fields[k].parentElement.textContent.trim()+'」需要填写 '+min+' 到 '+max+' 之间的整数。');
            if(k==='maxChars'||k==='concurrency')service[k]=n;else general[k]=n;
        }
        service.allowDefault=fields.allowDefault.value==='true';
        const card=ctx.characters?.[ctx.characterId]?.avatar||ctx.name2||'';
        syncEndpoint();
        const cardFields=collect(['actorPath','books']);
        const token=general.extractor==='http' ? fields.llmKey.value.trim() : '';
        save.disabled=forgetKey.disabled=true;
        try {
            if(token) {
                try {await vault.save(credentialId(general.llmUrl),token);}
                catch {throw new Error('提取密钥未保存。请检查浏览器的站点存储权限，输入框已保留。');}
            }
            stop();
            const current=readSettings(ctx).reader || {};
            writeSettings(ctx,{reader:{...current,general,services:{...current.services,[voiceService(settings)]:{...current.services?.[voiceService(settings)],...service}},cards:{...current.cards,[card]:cardFields}}});
            if(token && address()===general.llmUrl && fields.llmKey.value.trim()===token)fields.llmKey.value='';
            void refreshKeyStatus();
            if((oldService.template||'')!==service.template || (oldService.designTemplate||'')!==service.designTemplate ||
                oldAllowDefault!==service.allowDefault) refreshVoiceEditor?.();
            savedStatus.textContent=token?'已保存朗读设置和此地址的提取密钥。':'已保存朗读设置。';say(savedStatus.textContent);
        } finally {save.disabled=forgetKey.disabled=false;}
    });
    save.title='应用以上选项并停止当前朗读';details.append(savedStatus);
    readerNote(details,'改完选项点「保存朗读设置」生效，同时停止当前朗读。复制规则、检查人物表和切换录音位置可直接使用。');
    const saveBar=doc.createElement('div');
    saveBar.dataset.managerReaderSave='';saveBar.className='tas-reader-save';
    saveBar.append(save,savedStatus);details.append(saveBar);
    reload();
    return {config:cfg, reload, updateLocation, secret:extractionKey,
        dispose:()=>{statusRevision++;resetModels();fields.llmKey.value='';details.remove();}};
}
