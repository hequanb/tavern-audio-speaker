function readerGroup(parent, title, open=false, managerView) {
    const box=parent.ownerDocument.createElement('details');
    const summary=parent.ownerDocument.createElement('summary');
    summary.textContent=title;
    if(managerView)box.dataset.managerView=managerView;
    box.append(summary);box.open=open;parent.append(box);
    return box;
}

function readerNote(parent, text) {
    const note=parent.ownerDocument.createElement('p');
    note.className='aistudio-reading-hint';note.textContent=text;parent.append(note);
    return note;
}

function copyableReadingText(parent,label,text,action,success) {
    const doc=parent.ownerDocument;
    const row=doc.createElement('label');
    row.textContent=label;
    const area=doc.createElement('textarea');
    area.className='text_pole';area.rows=6;area.readOnly=true;area.value=text;
    row.append(area);
    const status=doc.createElement('p');status.setAttribute('role','status');
    const button=doc.createElement('button');
    button.type='button';button.className='menu_button';button.textContent=action;
    button.onclick=async()=>{
        try{
            await doc.defaultView.navigator.clipboard.writeText(area.value);
            status.textContent=success;
        }catch{
            area.focus();area.select();status.textContent='已选中文字，请使用系统复制。';
        }
    };
    parent.append(row,button,status);
}

function meetingGuides(parent,rule,licenseComment='') {
    const guide=readerGroup(parent,'多角色台词格式（可选）');
    readerNote(guide,'这段规则供生成商议的模型使用。调用方已经有自己的文本模型时，可把规则加在对应场景的提示词中。');
    copyableReadingText(guide,'可复制的规则',rule,'复制商议配音规则','已复制商议配音规则。');

    const host=readerGroup(parent,'游戏或脚本如何主动调用');
    readerNote(host,'窗口打开时连接插件。等一轮回答全部生成后，按界面顺序一次提交整轮，每个发言气泡占一项。同一个人说两次就传两项。关闭、切档或重说时关闭旧会话。');
    readerNote(host,'商议模型只返回原话时，推荐 extract。每项传 text 和已知署名 speaker，能区分同名人物时加 speakerId。将实际开口者的档案随本轮 profiles 一起提交，按 speakerId 或唯一署名对应。同一人物只需一份。');
    readerNote(host,"例如 speech.submitRound('第六轮', [{speaker:'林舟', text:'我没事。'}], {processing:'extract', profiles:[{speaker:'林舟', companion:true, personality:'细心', currentThought:'担心门外有人'}]})。currentThought 可填已有的本轮心声，只帮助判断语气。有其他档案时还可填 identity、background、relationship、speechStyle、gender、language。");
    readerNote(host,'若原模型已经给了本句语言、语气和路人分类，可选 provided 直接配音。过路人可用 UNKNOWN|男声、UNKNOWN|女声，性别不明用 UNKNOWN。');
    readerNote(host,"想用多人 TTS 一次读完整轮，先在插件导入整轮工作流，再调用 speech.submitRound(roundId, rows, {processing:'extract', wholeRound:true, autoplay:true})。有逐句信息的宿主也可以用 provided。多人音轨从轮首开始，听完才算读完。跟随滚动时用 autoplay:false，保留每句锚点。");
    const client=parent.ownerDocument.createElement('a');
    client.textContent='下载调用文件 meeting-client.js';
    client.download='meeting-client.js';
    const moduleSource=licenseComment+'\nconst dossierLabels='+JSON.stringify(dossierLabels)+';\n'+
        speakerDossier.toString()+'\n'+meetingProfiles.toString()+'\n'+speechTts.toString()+'\n'+sameOriginTavernEvents.toString()+'\nexport '+openMeetingTTS.toString()+'\nexport const meetingSystemPrompt = ('+
        createMeetingSystemPrompt.toString()+')('+JSON.stringify(rule)+');\n';
    client.href='data:text/javascript;charset=utf-8,'+encodeURIComponent(moduleSource);
    host.append(client);
    readerNote(host,'生成前接一次：把调用文件放在游戏代码旁边，在小队商议自己的请求组装函数里调用 meetingSystemPrompt(原商议提示词, 处理方式)，用其返回值作为本次系统提示词。provided 追加配音格式，extract 和 off 保留原提示词。只传本次请求的文本，主线继续使用原预设。');
    readerNote(host,'把示例的开窗、生成前、定稿、关窗四个函数接到商议的对应步骤。speakerId 只传能与角色档案对应的稳定 ID，没有就省略。');
    copyableReadingText(host,'按署名直接配音的接入示例',[
        "import { openMeetingTTS, meetingSystemPrompt } from './meeting-client.js';",
        "let speech;",
        "export function onMeetingOpen(frame) {",
        "  speech?.close();",
        "  speech = openMeetingTTS(frame);",
        "}",
        "export function onMeetingBeforeGenerate(originalSystem, processing = 'provided') {",
        "  return meetingSystemPrompt(originalSystem, processing);",
        "}",
        "export function onRoundReady(roundId, rows, processing = 'provided') {",
        "  speech.submitRound(roundId, rows, { processing });",
        "}",
        "export function onMeetingClose() { speech?.close(); speech = null; }",
        "",
        "// 开窗：onMeetingOpen(document.querySelector('iframe[title=\"酒馆插件\"]'));",
        "// 每次商议发起 LLM 请求前：将 onMeetingBeforeGenerate(原商议系统提示词, 本轮处理方式) 的返回值放入本次 system 消息。",
        "// 本轮定稿后的调用示例：",
        "// onRoundReady('round-6-v1', [",
        "//   { speaker: '林舟', speakerId: 'ally-7', text: '门外有人。', language: 'zh-CN', tone: '压低声音' },",
        "//   { speaker: 'UNKNOWN|男声', text: '我是来送信的。' }",
        "// ]);",
        "// 关窗或切档：onMeetingClose();"
    ].join('\n'),'复制接入示例','已复制示例。');
    readerNote(host,"改用模型提取时，可调用 onRoundReady('round-7-v1', [{ text: '门外的男人说：「我是来送信的。」' }], 'extract')。每个新轮或重说版本用新编号。");
    readerNote(host,"需要滚动才读时，提交时加 autoplay: false，越线时调用 speech.readAnchor(roundId, index)，第一句是 0。要重开后续读，提交时带固定的 archiveId 和 resume: true。");
}

const speechTemplateVariables=[
    ['segment.text','本段台词','已按单次字符上限切好的原文，如「别点灯。」。放到服务的文本字段。'],
    ['segment.language','朗读语言','使用本句语言，其次用角色默认语言，如 zh-CN。两处都没有时为空。'],
    ['segment.tone','本句语气','优先用本句语气，如「低声提醒」，其次用角色语气、连接默认语气。'],
    ['voice.value','服务音色名','当前角色绑定的音色，如 Kore。用在服务的 voice 或声音 ID 字段。'],
    ['voice.referenceAudio','角色参考录音','角色为当前服务选的录音。JSON 中提供 Base64，在表单字段单独使用该变量时上传文件。'],
    ['voice.referenceText','参考录音原文','参考录音中实际说的话。需要参考文本的服务可将它与录音一起发送。'],
    ['config.model','语音模型名','来自「连接与默认声音」里的模型，填入合成服务的 model 字段。'],
    ['secret.apiKey','语音代理密钥','仅在 headers 中使用，例如 Bearer {{secret.apiKey}}。预览隐藏密钥。'],
    ['param.speed','自定义语速','先在模板 params 内定义 "speed": 1，再在服务的语速字段引用。其他自定义参数也可用 param.参数名。']
];
