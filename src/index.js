import { beginRawDebug, rawDebugError, rawHttpDebugError } from './raw-debug.js';
import { createDiagnosticJournal, useDiagnostics, diagnosticEvent, diagnosticError, traceDiagnostic, diagnosticArchive } from './diagnostics.js';
import { normalizedName, roleVoice, saveRoleVoice, exportProfileSettings, readProfileSettings, applyProfileSettings } from './profile-transfer.js';

const ID = 'aistudio-tts-base';
const defaults = {
    endpoint: 'http://127.0.0.1:7860/v1/audio/speech',
    model: '',
    voice: '',
    instructions: '',
    profiles: [],
};
let dispose;
let detachReady;

export function deviceProxyKeys(view) {
    let connection;
    function database() {
        if (!connection) {
            connection = new Promise((resolve,reject)=>{
                const request = view.indexedDB.open('aistudio-tts-device-credentials',1);
                request.onupgradeneeded = () => request.result.createObjectStore('endpoints');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            }).catch(error=>{connection=undefined;throw error;});
        }
        return connection;
    }
    async function access(mode,operation) {
        const db = await database();
        return new Promise((resolve,reject)=>{
            const tx = db.transaction('endpoints',mode);
            const request = operation(tx.objectStore('endpoints'));
            tx.oncomplete = () => resolve(request.result);
            tx.onabort = tx.onerror = () => reject(tx.error || new Error('设备密钥库不可用。'));
        });
    }
    return {
        async save(endpoint,secret) {
            const key = await view.crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
            const iv = view.crypto.getRandomValues(new Uint8Array(12));
            const algorithm = {name:'AES-GCM',iv,additionalData:new TextEncoder().encode(endpoint)};
            const ciphertext = await view.crypto.subtle.encrypt(algorithm,key,new TextEncoder().encode(secret));
            await access('readwrite',store=>store.put({key,iv,ciphertext},endpoint));
        },
        async read(endpoint) {
            const saved = await access('readonly',store=>store.get(endpoint));
            if (!saved) return '';
            const algorithm = {name:'AES-GCM',iv:saved.iv,additionalData:new TextEncoder().encode(endpoint)};
            return new TextDecoder().decode(await view.crypto.subtle.decrypt(algorithm,saved.key,saved.ciphertext));
        },
        async has(endpoint) {return (await access('readonly',store=>store.getKey(endpoint))) !== undefined;},
        remove(endpoint) {return access('readwrite',store=>store.delete(endpoint));}
    };
}

export function readSettings(context) {
    const settings = { ...defaults, ...context.extensionSettings[ID] };
    return { ...settings, profiles: settings.profiles.filter(p => !p.scope || p.scope === profileScope(context)) };
}

function profileScope(context) {
    return context.characters?.[context.characterId]?.avatar || context.name2 || 'current';
}

function writeSettings(context, update) {
    const saved = { ...defaults, ...context.extensionSettings[ID] };
    const next = { ...saved, ...update };
    if (update.profiles) {
        next.profiles = [...saved.profiles.filter(p => p.scope && p.scope !== profileScope(context)), ...update.profiles];
    }
    context.extensionSettings[ID] = next;
    context.saveSettingsDebounced();
}

// These identities belong to the plugin and are shared across character cards.
let builtInNarrator;
let builtInPeople={};
const voicePresets = [
    { id:'narrator', name:'旁白', tag:'', voice:'Charon', instructions:'用自然、沉稳的叙述口吻朗读，随句意停顿。' },
    { id:'male', name:'默认男声', tag:'UNKNOWN|男声', voice:'Puck', instructions:'用自然的男声说话，语速适中。' },
    { id:'female', name:'默认女声', tag:'UNKNOWN|女声', voice:'Kore', instructions:'用自然的女声说话，语速适中。' },
];

function voiceService(settings) {
    if(settings.ttsScheme==='fish')return JSON.stringify(['fish',settings.transport,settings.endpoint,settings.model]);
    if(settings.transport==='comfy')return JSON.stringify(['comfy',settings.endpoint,settings.model]);
    return JSON.stringify([settings.endpoint, settings.model]);
}

function canSendVoiceDescription(settings,engine) {
    return settings.transport==='speech' && engine!=='fish' && !isLocalVoxCPM(settings);
}

function voiceDescriptionEnabled(settings,service={}) {
    return service.sendVoiceDescription ?? !acceptsVoiceReference(settings,service);
}

function isLocalVoxCPM(settings) {
    if (settings.model?.toLowerCase() !== 'voxcpm2') return false;
    try { return ['localhost', '127.0.0.1'].includes(new URL(settings.endpoint).hostname); }
    catch { return false; }
}

function speakerPreset(name = '') {
    return voicePresets.find(preset => preset.tag === (name ?? '') || preset.name === name);
}

function resolveVoicePreset(settings, preset, config = settings.reader?.services?.[voiceService(settings)]) {
    const saved = settings.voicePresets?.[preset.id];
    const savedVoice = roleVoice(saved);
    const factory = preset.id === 'narrator' ? builtInNarrator : builtInPeople[preset.id];
    const configuredVoice = config?.[preset.id];
    const voiceGuide = saved?.voiceGuide ?? factory?.voiceGuide;
    // Older presets sometimes saved the default file or selector value when the
    // user edited another field. Let those defaults pick up the included clip.
    const oldDefault=(!savedVoice.voice || savedVoice.voice===builtInDefaultVoice ||
        ((settings.transport==='comfy' || isLocalVoxCPM(settings)) &&
            (['default',preset.id,preset.voice].includes(savedVoice.voice) || /^(?:tavern|sifang)-(?:male|female|narrator)\.wav$/u.test(savedVoice.voice))));
    const reference = !savedVoice.referenceAudio && oldDefault && !configuredVoice && factory?.reference && acceptsVoiceReference(settings, config || {})
        ? {...factory.reference, builtInReference:true}
        : undefined;
    let factoryVoice = settings.voice;
    const stockSpeech=Object.values(config?.speechWorkflow?.graph||{}).some(n=>n.class_type==='LoadAudio' && n.inputs?.audio==='tavern-narrator.wav');
    const roundNodes=Object.values(config?.roundWorkflow?.graph||{});
    const stockRound=(config?.forWholeRound || !config?.speechWorkflow) &&
        roundNodes.some(n=>n.class_type==='RunningHub_VoxCPM_LoadModel' && n.inputs?.model_name==='VoxCPM2') &&
        roundNodes.some(n=>n.class_type==='RunningHub_VoxCPM_MultiSpeaker_ListReference' && n.inputs?.script==='{{script}}' &&
            n.inputs?.speaker_controls==='{{speakers}}' && !Object.keys(n.inputs).some(k=>/^audio_\d+$/u.test(k)));
    if(settings.transport==='comfy' && (stockSpeech || stockRound))
        factoryVoice='tavern-'+preset.id+'.wav';
    else if (isLocalVoxCPM(settings)) factoryVoice = preset.id;
    else if (/^gemini-/i.test(settings.model)) factoryVoice = preset.voice;
    return {
        presetId: preset.id, name: preset.name, aliases: [],voiceTarget:saved?.voiceTarget ?? factory?.voiceTarget ?? '',
        instructions: saved?.instructions ?? factory?.instructions ?? preset.instructions,
        personalityOverride: saved?.personalityOverride || '',
        roleNotes: saved?.roleNotes || '',
        ...(voiceGuide && {voiceGuide}),
        language: saved?.language ?? factory?.language ?? '',
        ...savedVoice,
        voice: reference ? '' : savedVoice.voice || configuredVoice || factoryVoice,
        ...reference,
    };
}

function saveVoicePreset(context, preset, profile,guideOnly=false) {
    const settings = readSettings(context);
    const saved = settings.voicePresets?.[preset.id];
    const updated={
        ...saved,
        instructions: profile.instructions, language: profile.language ?? saved?.language ?? '',voiceTarget:profile.voiceTarget ?? saved?.voiceTarget ?? '',
        personalityOverride: profile.personalityOverride ?? saved?.personalityOverride ?? '',
        roleNotes: profile.roleNotes ?? saved?.roleNotes ?? '',
        ...(profile.voiceGuide && {voiceGuide:profile.voiceGuide}),
    };
    writeSettings(context,{voicePresets:{...settings.voicePresets,
        [preset.id]:guideOnly?updated:saveRoleVoice(updated,roleVoice(profile))}});
}

export function findProfile(profiles, name) {
    const key = normalizedName(name);
    if (!key) return;
    return profiles.find(profile => normalizedName(profile.name) === key)
        ?? profiles.find(profile => profile.aliases.some(alias => normalizedName(alias) === key));
}

export function parseDialogue(content) {
    const lines = [];
    for (const row of content.split(/\r?\n/u)) {
        const match = /^\s*(?:[-*]\s+)?([^：:\n<>]{1,40})[：:][ \t]*(.+)$/u.exec(row);
        if (!match) continue;
        const [, name, words] = match;
        if (/^(以下是|下列是|话题|主题|商议内容|系统)/u.test(name.trim())) continue;
        lines.push({ name: name.trim(), text: words.trim() });
    }
    return lines;
}

export function speechEndpoint(value) {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
        throw new Error('使用 HTTPS 地址，或使用本机 HTTP 地址。');
    }
    if (url.username || url.password || url.search || url.hash) throw new Error('端点地址不能包含账号、密码、查询参数或片段。');
    if (url.pathname === '/') url.pathname = '/v1/audio/speech';
    else if (/\/v1\/?$/iu.test(url.pathname)) url.pathname = url.pathname.replace(/\/$/u,'') + '/audio/speech';
    return url.href;
}

function savedVoiceDescription(profile) {
    return String(profile?.voiceGuide?.description || profile?.designDescription || profile?.voiceTarget || '').trim();
}

export function naturalSpeechDirection(profile, tone, fallback, language='', includeDescription=true) {
    const guide=profile?.voiceGuide;
    const parts=[
        ['声音描述',includeDescription ? savedVoiceDescription(profile) : ''],
        ['日常语气',profile?.instructions || guide?.dailyTone],
        ['当句演绎',tone],
        ['朗读语言',language],
    ];
    const seen=new Set();
    const lines=[];
    for(const [label,input] of parts){
        const value=String(input || '').trim();
        if(!value || seen.has(value))continue;
        lines.push(label+'：'+value);
        seen.add(value);
    }
    if(!lines.length && fallback?.trim())return fallback.trim();
    if(fallback?.trim() && !parts.slice(0,3).some(([,v])=>v?.trim()))lines.unshift(fallback.trim());
    return Array.from(lines.join('\n')).slice(0,1450).join('');
}

function plainSpeechText(text) {
    // Only fold styled Latin letters. Other characters stay as written.
    return text?.replace(/[ℂℊℋℌℍℎℐℑℒℓℕℙℚℛℜℝℤℨℬℭℯℰℱℳℴ\u{1D400}-\u{1D6A5}]/gu,letter=>letter.normalize('NFKC'));
}

export function synthesize(request, send = globalThis.fetch) {
    const source=request.debugSource;
    const op=beginRawDebug('tts.api',source?.scope,source?.anchors,source);
    return traceDiagnostic('speech.api',()=>requestSpeech(request,send,op)).catch(error=>{rawDebugError(op,error);throw error;});
}
async function requestSpeech({settings,profile,text,instructions,key,signal,tagEngine=false,debugSource},send,op) {
    if (!text.trim()) throw new Error('请先输入台词。');
    const endpoint = speechEndpoint(settings.endpoint);
    const headers = { 'Content-Type': 'application/json' };
    const token = (key ?? '').trim().replace(/^Bearer(?:\s+|$)/iu, '').trim();
    if (token) headers.Authorization = 'Bearer ' + token;
    const payload = {
        model: settings.model,
        input: plainSpeechText(text.trim()),
        voice: profile?.voice || settings.voice,
        response_format: 'wav',
    };
    const tone = tagEngine ? '' : instructions?.trim() || profile?.instructions || settings.instructions;
    if (tone) payload.instructions = tone;
    const comfy = isLocalVoxCPM(settings);
    if (comfy && profile?.referenceAudio) payload.reference_audio = profile.referenceAudio;
    let response;
    try {
        op?.add('request',payload,false,[token],[profile?.referenceAudio]);
        op?.add('lines',[{...debugSource,ttsText:payload.input,instructions:payload.instructions,voice:payload.voice}]);
        response = await send(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            credentials: 'omit',
            redirect: 'error',
            signal,
        });
    } catch (error) {
        if (signal?.aborted) throw error;
        if (comfy) throw new Error('连不上本机 VoxCPM2。请打开已安装配音节点的 ComfyUI，并允许网页连接本机服务。');
        throw new Error('连不上语音服务。请检查服务是否运行，以及浏览器是否允许连接该地址。');
    }
    if (!response.ok) {
        await rawHttpDebugError(op,response,[token]);
        if (comfy) {
            const detail = await response.json().catch(() => null);
            const message = typeof detail?.error === 'string' ? detail.error.slice(0, 300) :
                (response.status === 429 ? '正在处理其他台词，请稍后再试。' : '请检查 ComfyUI 的运行日志。');
            throw new Error('本机配音失败（HTTP ' + response.status + '）。' + message);
        }
        const reasons = {
            401: token ? '这个服务拒绝了填写的密钥。请核对该服务的 API 密钥。' : '当前页面没有填写代理密钥。请在「连接与默认声音」填写该服务的 API 密钥。',
            403: '请检查密钥是否有合成权限。',
            404: '请检查语音端点和模型。',
            429: '请求达到上游频率或额度限制。',
        };
        throw new Error('语音合成失败（HTTP ' + response.status + '）。' + (reasons[response.status] ?? '可查看语音服务的详细日志。'));
    }
    const audio = await response.blob();
    const bytes = new Uint8Array(await audio.slice(0, 12).arrayBuffer());
    const header = String.fromCharCode(...bytes);
    if (!header.startsWith('RIFF') || header.slice(8) !== 'WAVE' || audio.size <= 12) {
        throw new Error('服务没有返回 WAV 音频。请核对语音端点和输出格式。');
    }
    op?.add('response',{status:response.status,type:audio.type,size:audio.size});
    return new Blob([audio], { type: 'audio/wav' });
}

const markup = '<summary>Tavern Audio Speaker</summary>'
    + '<div class="aistudio-tts-body">'
    + '<div data-field="presets" class="aistudio-preset-list"><b>内置音色预设</b>'
    + '<p>点一个声音可查看、试听或修改。旁白用于叙述，默认男声、女声用于标记了声线的路人。修改后各角色卡共用。</p>'
    + '<div class="aistudio-tts-actions">'+voicePresets.map(p=>'<button type="button" class="menu_button" data-preset="'+p.id+'">'+p.name+'</button>').join('')+'</div></div>'
    + '<details data-manager-view="preview" open><summary>试听台词</summary>'
    + '<div class="aistudio-tts-actions">'
    + '<button type="button" class="menu_button" data-field="latest">取最新回复</button>'
    + '<button type="button" class="menu_button" data-field="parse">拆分框内台词</button></div>'
    + '<label data-field="lineRow" hidden>拆分后的台词<select class="text_pole" data-field="line"></select></label>'
    + '<label>朗读文本<textarea class="text_pole" data-field="text" rows="4"></textarea></label>'
    + '<label>说话角色<select class="text_pole" data-field="speaker"></select></label>'
    + '<label>本句语气（可选）<input class="text_pole" data-field="tone" placeholder="例如：放轻声音，语速稍慢"></label>'
    + '<div class="aistudio-tts-actions">'
    + '<button type="button" class="menu_button" data-field="play">合成并试听</button></div>'
    + '<div data-field="linePlayback"><div data-field="playback"><div class="aistudio-tts-actions">'
    + '<button type="button" class="menu_button" data-field="stop" disabled>停止</button>'
    + '<a data-field="download" download="aistudio-tts.wav" hidden>下载 WAV</a></div>'
    + '<audio controls data-field="audio" hidden></audio></div></div></details>'
    + '<details data-manager-view="actor"><summary>角色音色</summary>'
    + '<p class="aistudio-reading-hint">角色档案可以先保存，专属音色稍后再设。选中角色，填音色或选参考录音，再点「保存角色音色」。</p>'
    + '<label>编辑角色<select class="text_pole" data-field="edit"></select></label>'
    + '<button type="button" class="menu_button" data-field="deleteProfile" disabled>删除所选角色设定</button>'
    + '<div data-field="deleteProfilePrompt" hidden><p data-field="deleteProfileQuestion"></p>'
    + '<button type="button" class="menu_button" data-field="confirmDeleteProfile">确认删除</button> '
    + '<button type="button" class="menu_button" data-field="cancelDeleteProfile">取消</button></div>'
    + '<p role="status" data-field="deleteProfileStatus"></p>'
    + '<details data-manager-view="transfer"><summary>导入与导出人物设定</summary>'
    + '<p>请保留完整 ZIP 备份。打开可查看人物设定 JSON，并在 audio 文件夹试听已保存的参考录音。人物设定和参考录音随角色保存。</p>'
    + '<div class="aistudio-tts-actions"><button type="button" class="menu_button" data-field="exportProfile">导出选中人物</button>'
    + '<button type="button" class="menu_button" data-field="exportProfiles">导出当前卡全部人物</button></div>'
    + '<label>选择人物备份 ZIP<input class="text_pole" type="file" accept=".zip,application/zip" data-field="profileFile"></label>'
    + '<label><input type="checkbox" data-field="overwriteProfiles"> 用文件里的设定替换同名人物和同一内置音色</label>'
    + '<p>默认跳过同名人物。换了服务地址或模型名时，可以勾选补绑定，之后用「试听当前音色」验证。</p>'
    + '<button type="button" class="menu_button" data-field="importProfiles">导入人物设定</button>'
    + '<p role="status" data-field="profileTransferStatus"></p><a data-field="profileDownload" hidden>保存人物设定文件</a></details>'
    + '<label>角色名<input class="text_pole" data-field="name"></label>'
    + '<label>别名（可填多个）<input class="text_pole" data-field="aliases" aria-describedby="aistudio-tts-alias-help" placeholder="小舟、林舟姑娘"></label>'
    + '<div id="aistudio-tts-alias-help"><b>角色音色触发规则</b>'
    + '<p>多个别名用顿号（、）、中文逗号（，）或英文逗号（,）分隔。每个别名只绑定一个角色。填好后点「保存角色音色」。</p>'
    + '<p>插件用整条发言的署名匹配角色名或任一别名，忽略首尾空格和英文字母大小写。比如角色叫「林舟」，别名填「小舟、林舟姑娘」，这三个署名都用她的声音。老周说「我去找林舟」时，仍由老周朗读。</p></div>'
    + '<label>音色<input class="text_pole" data-field="voice" placeholder="Zephyr 或 voice_…"></label>'
    + '<p class="aistudio-reading-hint" data-field="voiceBindingStatus" hidden></p>'
    + '<label>日常语气<input class="text_pole" data-field="instructions" placeholder="例如：语速偏慢，句尾轻收"><small>记录角色平时的语速、停顿和收尾习惯，用于生成样音和日常演绎。朗读时优先符合当句情境。</small></label>'
    + '<button type="button" class="menu_button" data-field="saveProfile">保存角色音色</button>'
    + '<label>音色试听台词<input class="text_pole" data-field="sampleText" value="雨停了。我们走吧，看看前面有什么。"></label>'
    + '<button type="button" class="menu_button" data-field="samplePlay">试听当前音色</button>'
    + '<div data-field="samplePlayback"></div></details>'
    + '<details data-manager-view="speech"><summary>连接与默认声音</summary>'
    + '<p>这里连接实际生成声音的 TTS 服务。默认音色用于未知声线，或你允许回退的角色。</p>'
    + '<button type="button" class="menu_button" data-field="useComfy">使用本机 ComfyUI · VoxCPM2（三套内置工作流）</button>'
    + '<p data-field="comfyHelp">一次配置朗读、声音设计和整轮多人。默认连接本机 8188。请先启动带兼容 VoxCPM2 节点与模型的 ComfyUI，然后选旁白试听。路人预设可另外绑定参考音。</p>'
    + '<button type="button" class="menu_button" data-field="useFish">使用本机 Fish S2-Pro FP8 · 8189</button>'
    + '<details><summary>高级 · 提示词引擎</summary><label>引擎类型<select class="text_pole" data-field="ttsScheme"><option value="auto">自动识别</option><option value="vox">自然语言（VoxCPM2 / Gemini / 通用）</option><option value="fish">Fish S2-Pro（标签）</option></select></label><p data-field="engineInfo" role="status"></p></details>'
    + '<p>方案决定使用哪套文本 LLM 提示词。可在「朗读设置 → 文本 LLM 提示词预设」查看或编辑。</p>'
    + '<label data-field="transportRow">接入方式<select class="text_pole" data-field="transport"><option value="speech">OpenAI 兼容语音 API</option><option value="comfy">ComfyUI 工作流</option></select></label>'
    + '<label>服务地址<input class="text_pole" data-field="endpoint" spellcheck="false"></label>'
    + '<p data-field="endpointHelp"></p>'
    + '<label>模型<input class="text_pole" data-field="model"></label>'
    + '<label>默认音色<input class="text_pole" data-field="defaultVoice"></label>'
    + '<label>默认语气<input class="text_pole" data-field="defaultTone"></label>'
    + '<div data-field="voiceDescriptionRow" hidden>'
    + '<label><input type="checkbox" data-field="sendVoiceDescription">无专属音色时，发送角色声音描述</label>'
    + '<p class="aistudio-reading-hint">只对这条语音连接生效。用通用音色朗读时，角色描述作为演绎指令发送。改完点「保存连接和默认声音」。</p></div>'
    + '<label>代理密钥<input class="text_pole" type="password" data-field="key" autocomplete="off"></label>'
    + '<button type="button" class="menu_button" data-field="saveConnection">保存连接和默认声音</button></details>'
    + '<details data-manager-view="diagnostics"><summary>问题反馈与诊断</summary><p>遇到问题后，点一下导出最近 300 条插件事件。包内有请求阶段、耗时、错误类别和配置摘要。密钥、服务地址、正文、人物资料和录音均排除在外。下载后可自行查看、分享。</p>'
    + '<button type="button" class="menu_button" data-field="dump">导出诊断 ZIP</button> <a data-field="dumpLink" hidden>保存诊断包</a><p role="status" data-field="dumpStatus"></p></details>'
    + '<p role="status" data-field="status"></p></div>';

function mount(container, getContext, startStory, version) {
    const panel = document.createElement('details');
    panel.dataset.extensionId = ID;
    panel.innerHTML = markup;
    container.append(panel);
    const ui = Object.fromEntries([...panel.querySelectorAll('[data-field]')].map(element => [element.dataset.field, element]));
    const settings = () => readSettings(getContext());
    const say = value => { ui.status.textContent = value; };
    const journal=createDiagnosticJournal(panel.ownerDocument.defaultView);
    useDiagnostics(journal);
    let story, dumpUrl, profileDownloadUrl;
    ui.dump.onclick=async()=>{
        ui.dump.disabled=true;
        try {
            const report=story?.diagnosticSettings?.() || {};
            const blob=await diagnosticArchive(journal,version,settings(),report.config,report.audioStorage);
            if(!panel.isConnected)return;
            if(dumpUrl)URL.revokeObjectURL(dumpUrl);
            dumpUrl=URL.createObjectURL(blob);
            ui.dumpLink.href=dumpUrl;
            ui.dumpLink.download='Tavern-Audio-Speaker-诊断-'+new Date().toISOString().replace(/[:.]/g,'-')+'.zip';
            ui.dumpLink.hidden=false;ui.dumpLink.click();
            ui.dumpStatus.textContent='诊断包已生成。如果下载没有开始，可点「保存诊断包」。';
        } catch(error) {ui.dumpStatus.textContent='生成诊断包失败，请重试。';diagnosticError('plugin',error);}
        finally {ui.dump.disabled=false;}
    };
    const value = field => ui[field].value.trim();
    let request;
    let audioUrl;
    let lines = [];
    let keyEndpoint = settings().endpoint;
    const vault = deviceProxyKeys(panel.ownerDocument.defaultView);
    const connectionPanel=ui.key.closest('details');
    const makeKeyButton=label=>{
        const button=panel.ownerDocument.createElement('button');
        button.type='button';button.className='menu_button';button.textContent=label;
        connectionPanel.append(button);return button;
    };
    const rememberKey=makeKeyButton('在此设备记住代理密钥'), forgetKey=makeKeyButton('忘记此地址的代理密钥');
    async function connectionKey(selected) {
        if(selected.endpoint===keyEndpoint){
            const manual=value('key');
            if(manual)return manual;
        }
        return vault.read(selected.endpoint).catch(()=>'');
    }
    async function changeStoredKey(remember) {
        const endpoint=keyEndpoint;
        if(endpoint!==settings().endpoint || ui.endpoint.value.trim()!==endpoint)return say('请先保存连接地址。');
        const manual=value('key');
        if(remember && !manual)return say('请先填写希望记住的代理密钥。');
        rememberKey.disabled=forgetKey.disabled=true;
        try{
            if(remember)await vault.save(endpoint,manual);
            else await vault.remove(endpoint);
            if(keyEndpoint!==endpoint || !panel.isConnected)return;
            if(ui.key.value.trim()===manual)ui.key.value='';
            say(remember?'已在此设备记住当前语音地址的密钥。':'已忘记此地址的代理密钥。');
        }catch{say('无法更新此设备的密钥库。');}
        finally{rememberKey.disabled=forgetKey.disabled=false;}
    }
    rememberKey.onclick=()=>changeStoredKey(true);
    forgetKey.onclick=()=>changeStoredKey(false);
    try {story = startStory?.({
        panel, say, refreshProfiles,
        saveEditedProfile,
        settings,
        getContext,
        key: connectionKey,
        stopPreview,
    });diagnosticEvent('plugin','ok');}
    catch(error){diagnosticError('plugin',error);say('剧情朗读启动失败，可展开「问题反馈与诊断」导出记录。');}

    function choices(select, first, items) {
        const selected = select.value;
        select.replaceChildren(new Option(first, ''), ...items.map(([label, id]) => new Option(label, id)));
        if ([...select.options].some(option => option.value === selected)) select.value = selected;
    }

    function refreshProfiles(reloadEditor=false) {
        const previous = ui.edit.value;
        const list = [
            ...voicePresets.map(p => [p.name + '（内置）', 'preset:' + p.id]),
            ...settings().profiles.map(p => [p.name, 'actor:' + p.name]),
        ];
        choices(ui.speaker, '默认声音', list);
        choices(ui.edit, '新增角色', list);
        if (reloadEditor || previous !== ui.edit.value) ui.edit.onchange?.();
    }

    const initial = settings();
    const manager=mountSettingsNavigation(panel,ui,initial);
    ui.transportRow.hidden=!story;
    ui.useComfy.hidden=ui.comfyHelp.hidden=!story;
    ui.useFish.hidden=!story;
    ui.transport.value=initial.transport||'speech';
    ui.ttsScheme.value=initial.engineMode || 'auto';
    function showTransport(){
        ui.endpointHelp.textContent=ui.transport.value==='comfy'?'填写 ComfyUI 根地址，例如 http://127.0.0.1:8188。模型栏是这套配置的名字。保存后可在下方查看或更换工作流。':'语音 API 可以填写基础地址 /v1 或完整语音端点。';
    }
    ui.transport.onchange=()=>{
        if(ui.transport.value==='comfy'){ui.endpoint.value='http://127.0.0.1:8188';ui.model.value='工作流';ui.defaultVoice.value='default';}
        else {const s=settings().transport==='comfy'?defaults:settings();ui.endpoint.value=s.endpoint;ui.model.value=s.model;ui.defaultVoice.value=s.voice;}
        showTransport();showEngine();
    };
    showTransport();
    ui.endpoint.value = initial.endpoint;
    ui.model.value = initial.model;
    function draftEngine(connection,previous=settings()) {
        const same=connection.endpoint===previous.endpoint && connection.model===previous.model && connection.transport===previous.transport;
        const service=previous.reader?.services?.[voiceService(same?previous:{...connection,ttsScheme:ttsEngine(connection)})];
        return ttsEngine(connection,service);
    }
    let descriptionConnection;
    function showEngine(){
        const current=settings();
        let endpoint;
        try{endpoint=ui.transport.value==='comfy'?comfyServer(ui.endpoint.value.trim()):speechEndpoint(ui.endpoint.value.trim());}
        catch{endpoint=ui.endpoint.value.trim();}
        const connection={endpoint,model:ui.model.value.trim(),transport:ui.transport.value,engineMode:ui.ttsScheme.value};
        const engine=draftEngine(connection,current);
        const id=voiceService({...connection,ttsScheme:engine});
        ui.voiceDescriptionRow.hidden=!story || !canSendVoiceDescription(connection,engine);
        if(id!==descriptionConnection){
            ui.sendVoiceDescription.checked=voiceDescriptionEnabled(connection,current.reader?.services?.[id]);
            descriptionConnection=id;
        }
        ui.engineInfo.textContent=(ui.ttsScheme.value==='auto'?'识别结果：':'已选择：')+(engine==='fish'?'Fish S2-Pro · 方括号标签':'自然语言');
    }
    for(const field of [ui.model,ui.endpoint,ui.ttsScheme])field.addEventListener('input',showEngine);
    showEngine();
    ui.defaultVoice.value = initial.voice;
    ui.defaultTone.value = initial.instructions;
    refreshProfiles();

    function selectedPreset(option) {
        return voicePresets.find(p => 'preset:' + p.id === option);
    }

    function selectedProfile(current, option) {
        const preset = selectedPreset(option);
        return preset ? resolveVoicePreset(current, preset) : current.profiles.find(p => 'actor:' + p.name === option);
    }

    function speakerOption(name) {
        const preset = speakerPreset(name);
        if (preset) return 'preset:' + preset.id;
        const profile = findProfile(settings().profiles, name);
        return profile ? 'actor:' + profile.name : '';
    }

    let pendingDeletion;
    function closeDeletePrompt() {
        pendingDeletion = undefined;
        ui.deleteProfilePrompt.hidden = true;
    }

    ui.edit.onchange = () => {
        closeDeletePrompt();
        ui.deleteProfileStatus.textContent = '';
        if (ui.playback.parentElement === ui.samplePlayback) {
            stopPreview();
            clearAudio();
            ui.stop.disabled = true;
        }
        const selected = selectedProfile(settings(), ui.edit.value);
        ui.deleteProfile.disabled = !ui.edit.value.startsWith('actor:') || !selected || Boolean(selected.presetId);
        ui.name.disabled = ui.aliases.disabled = Boolean(selected?.presetId);
        ui.name.value = selected?.name ?? '';
        ui.aliases.value = selected?.aliases?.join('、') ?? '';
        ui.voice.value = story?.binding ? (story.binding(selected)?.voice ?? '') : selected?.voice ?? '';
        const voiceStatus=!selected?.presetId && story?.voiceBindingStatus?.(selected);
        ui.voiceBindingStatus.hidden=!voiceStatus;
        ui.voiceBindingStatus.textContent=voiceStatus || '';
        ui.instructions.value = selected?.instructions ?? '';
        story?.editProfile?.(selected);
    };
    for(const shortcut of ui.presets.querySelectorAll('[data-preset]')){
        shortcut.onclick=()=>{
            const option='preset:'+shortcut.dataset.preset;
            manager.editActor();
            if(ui.edit.value!==option){ui.edit.value=option;ui.edit.onchange();}
            ui.edit.focus();
        };
    }

    async function saveEditedProfile(designed) {
        const option = ui.edit.value;
        const preset = selectedPreset(option);
        const current = settings();
        const previous = selectedProfile(current, option);
        const name = value('name');
        const voice = designed?.binding ? '' : designed?.guideOnly ? previous?.voice||'' : value('voice');
        if (!name || (!voice && !story)) return say('请填写角色名和音色。');
        const aliases = value('aliases').split(/[、,，]/u).map(alias => alias.trim()).filter(Boolean);
        const peers = current.profiles.filter(profile => profile.name !== previous?.name);
        if (!preset && [name, ...aliases].some(word => findProfile(peers, word))) return say('这个角色名或别名已绑定到另一个音色。');
        const scope = profileScope(getContext());
        let profile = { ...previous, name, aliases, voice, instructions: value('instructions') };
        const guide=story?.guide?.();
        if(guide && (guide.basis || guide.description || guide.fishTags?.length || guide.designInstructions || profile.instructions || previous?.voiceGuide)){
            const changed=guide.basis!==previous?.voiceGuide?.basis || guide.description!==previous?.voiceGuide?.description || profile.instructions!==previous?.instructions ||
                guide.designInstructions!==previous?.voiceGuide?.designInstructions ||
                JSON.stringify(guide.fishTags)!==JSON.stringify(previous?.voiceGuide?.fishTags);
            profile.voiceGuide={...guide,dailyTone:profile.instructions,origin:changed || designed?.guideOnly?'manual':previous?.voiceGuide?.origin||'manual'};
        }
        try { if (story?.saveProfile) profile = await story.saveProfile(profile, previous, designed); }
        catch (err) { return say(err.message); }
        if (scope !== profileScope(getContext())) return say('当前角色卡已切换，请重新选择角色。');
        if (option !== ui.edit.value) return say('当前选择已切换，请重新保存。');
        if (designed?.isCurrent && !designed.isCurrent()) return say('声音设计或角色已变化，请重新试听后保存。');
        if (preset) {
            saveVoicePreset(getContext(), preset, profile,designed?.guideOnly);
            ui.speaker.value = option;
            ui.edit.onchange();
            say('已保存内置设定「' + preset.name + '」，所有角色卡都会使用。');
            return true;
        }
        if (story && !previous) profile.scope = scope;
        const currentPeers = settings().profiles.filter(p => p.name !== previous?.name && p.name !== profile.name);
        writeSettings(getContext(), { profiles: [...currentPeers, profile] });
        refreshProfiles();
        ui.edit.value = ui.speaker.value = 'actor:' + name;
        ui.edit.onchange();
        say('已保存「' + name + '」的角色设定。');
        return true;
    }
    ui.saveProfile.onclick = () => saveEditedProfile();
    ui.deleteProfile.onclick = () => {
        const option = ui.edit.value;
        if (!option.startsWith('actor:')) return;
        const context = getContext();
        const profile = selectedProfile(readSettings(context), option);
        if (!profile || profile.presetId) return;
        pendingDeletion = {profile, scope: profileScope(context)};
        ui.deleteProfileStatus.textContent = '';
        ui.deleteProfileQuestion.textContent = '删除「' + profile.name + '」在插件里的角色设定和参考录音？';
        ui.deleteProfilePrompt.hidden = false;
    };
    ui.cancelDeleteProfile.onclick = closeDeletePrompt;
    ui.confirmDeleteProfile.onclick = () => {
        if (!pendingDeletion) return;
        const {profile, scope} = pendingDeletion;
        closeDeletePrompt();
        const context = getContext();
        const current = readSettings(context);
        if (scope !== profileScope(context) || !current.profiles.includes(profile)) {
            ui.deleteProfileStatus.textContent = '角色设定已变化，请重新选择。';
            return;
        }
        story?.stop();
        stopPreview();
        writeSettings(context, {profiles: current.profiles.filter(p => p !== profile)});
        refreshProfiles(true);
        ui.edit.focus();
        ui.deleteProfileStatus.textContent = '已删除「' + profile.name + '」的插件角色设定。';
    };

    function downloadProfiles(all) {
        const current=settings(), preset=selectedPreset(ui.edit.value), selected=selectedProfile(current,ui.edit.value);
        const savedPresets=current.voicePresets || {};
        const profiles=all?current.profiles:selected && !preset?[selected]:[];
        const presets=all?savedPresets:preset && Object.hasOwn(savedPresets,preset.id)?{[preset.id]:savedPresets[preset.id]}:{};
        const status=ui.profileTransferStatus;
        if(!profiles.length && !Object.keys(presets).length){
            status.textContent='没有可导出的已保存设定。请先选中并保存人物或内置音色。';
            return;
        }
        try{
            const blob=exportProfileSettings(profiles,presets);
            if(profileDownloadUrl)URL.revokeObjectURL(profileDownloadUrl);
            profileDownloadUrl=URL.createObjectURL(blob);
            const name=all?'全部人物':selected.name.replace(/[\\/:*?"<>|\u0000-\u001F]/gu,'_').slice(0,60);
            ui.profileDownload.href=profileDownloadUrl;
            ui.profileDownload.download='Tavern-Audio-Speaker-'+name+'-设定.zip';
            ui.profileDownload.hidden=false;
            ui.profileDownload.click();
            status.textContent='人物设定已生成。浏览器未自动下载时，可点下方保存链接。';
        }catch(error){status.textContent=error.message;}
    }
    ui.exportProfile.onclick=()=>downloadProfiles(false);
    ui.exportProfiles.onclick=()=>downloadProfiles(true);
    ui.importProfiles.onclick=async()=>{
        const file=ui.profileFile.files?.[0], status=ui.profileTransferStatus;
        if(!file){status.textContent='请先选择人物备份 ZIP。';return;}
        const scope=profileScope(getContext());
        const overwrite=ui.overwriteProfiles.checked;
        ui.importProfiles.disabled=ui.profileFile.disabled=true;
        try{
            const payload=await readProfileSettings(file);
            if(!panel.isConnected)return;
            const context=getContext(), current=readSettings(context);
            if(scope!==profileScope(context))
                throw new Error('导入期间切换了角色卡。请在目标角色卡重试。');
            const result=applyProfileSettings(payload,current,{scope,overwrite});
            if(result.imported.length || result.presetCount || result.restoredReferences){
                story?.stop();
                stopPreview();
                writeSettings(context,{profiles:result.profiles,voicePresets:result.voicePresets});
                refreshProfiles(true);
                if(result.imported.length===1){
                    ui.edit.value='actor:'+result.imported[0];
                    ui.edit.onchange();
                }
            }
            status.textContent='已导入 '+result.imported.length+' 位人物、'+result.presetCount+' 套内置设定。'+
                (result.skipped?' 跳过 '+result.skipped+' 项同名或别名／人物标识冲突的设定。':'')+
                (result.restoredReferences?' 已补回 '+result.restoredReferences+' 段角色参考录音。':'');
        }catch(error){status.textContent=error.message;}
        finally{ui.importProfiles.disabled=ui.profileFile.disabled=false;}
    };

    function saveConnection(withWorkflows=false) {
        try {
            const transport=story && ui.transport.value==='comfy'?'comfy':'speech';
            const endpoint = transport==='comfy'?comfyServer(value('endpoint')):speechEndpoint(value('endpoint'));
            const model = value('model');
            const voice = value('defaultVoice');
            if (!model || !voice) return say('请填写模型和默认音色。');
            story?.stop();
            if (endpoint !== keyEndpoint) {
                ui.key.value = '';
                keyEndpoint = endpoint;
                say('连接已保存。地址已更改，如需认证，请为新地址填写密钥。');
            } else {
                say('已保存语音连接和默认声音。');
            }
            ui.endpoint.value = endpoint;
            const previous=settings();
            const current={transport,endpoint,model,voice,instructions:value('defaultTone'),engineMode:ui.ttsScheme.value || 'auto'};
            const scheme=draftEngine(current,previous);
            const {transport:previousTransport,endpoint:previousEndpoint,model:previousModel,voice:previousVoice,instructions:previousTone}=previous;
            const ttsConnections={...previous.ttsConnections,[ttsScheme(previous.ttsScheme)]:{
                transport:previousTransport,endpoint:previousEndpoint,model:previousModel,voice:previousVoice,instructions:previousTone,engineMode:previous.engineMode},[scheme]:current};
            const update={...current,ttsScheme:scheme,ttsConnections};
            if(voiceService(previous)!==voiceService(update) && previous.endpoint===endpoint && previous.model===model && previous.transport===transport){
                const reader=previous.reader, service=reader?.services?.[voiceService(previous)];
                if(service && !reader.services[voiceService(update)])update.reader={...reader,services:{...reader.services,[voiceService(update)]:service}};
            }
            if(story && canSendVoiceDescription(update,scheme)){
                const reader=update.reader || previous.reader || {};
                const id=voiceService(update),service=reader.services?.[id] || {};
                const enabled=descriptionConnection===id ? ui.sendVoiceDescription.checked : voiceDescriptionEnabled(update,service);
                update.reader={...reader,services:{...reader.services,[id]:{...service,sendVoiceDescription:enabled}}};
            }
            if(withWorkflows) Object.assign(update,story.builtinWorkflowSettings(update));
            writeSettings(getContext(), update);
            story?.connectionChanged?.();
            showEngine();
            ui.edit.onchange();
            return true;
        } catch (error) {
            if(withWorkflows)diagnosticError('preset',error);
            say(error instanceof TypeError ? '请输入有效的语音端点地址。' : error.message);
        }
    }
    ui.saveConnection.onclick=()=>saveConnection();

    ui.useComfy.onclick = () => {
        const selected=settings();
        const saved=selected.ttsScheme==='fish' && selected.ttsConnections?.vox;
        const current=saved ? {...selected,...saved,ttsScheme:'vox'} : selected;
        const service=current.reader?.services?.[voiceService(current)] || {};
        const hasVoxFlow=['speechWorkflow','designWorkflow','roundWorkflow'].some(slot=>
            Object.values(service[slot]?.graph || {}).some(node=>node.inputs?.model_name==='VoxCPM2'));
        const reuse=current.ttsScheme!=='fish' && current.transport==='comfy' && (isLocalVoxCPM(current) ||
            (hasVoxFlow && ['127.0.0.1','localhost','[::1]'].includes(new URL(current.endpoint).hostname)));
        ui.ttsScheme.value='auto';ui.transport.value='comfy';showTransport();
        ui.endpoint.value=reuse?current.endpoint:'http://127.0.0.1:8188';
        ui.model.value=reuse?current.model:'VoxCPM2';
        ui.defaultVoice.value=reuse?current.voice:builtInDefaultVoice;
        ui.defaultTone.value=reuse?(current.instructions||''):'';
        if(saveConnection(true)){
            diagnosticEvent('preset','ok');
            say('已配置本机 ComfyUI。朗读、声音设计和整轮多人工作流都已就绪，已有自定义工作流优先。');
        }
    };
    ui.useFish.onclick=()=>{
        const current=settings();
        const saved=current.ttsConnections?.fish;
        const previous=(current.ttsScheme==='fish'?current:saved);
        const reuse=previous?.transport==='comfy' && previous.endpoint==='http://127.0.0.1:8189';
        ui.ttsScheme.value='auto';ui.transport.value='comfy';showTransport();
        ui.endpoint.value='http://127.0.0.1:8189';
        ui.model.value=reuse?previous.model:'Fish S2-Pro FP8';
        ui.defaultVoice.value=reuse?previous.voice:builtInDefaultVoice;
        ui.defaultTone.value=reuse?(previous.instructions||''):'';
        if(saveConnection(true))say('已选 Fish S2-Pro FP8。请启动本机 Fish 服务；角色音色使用参考录音。');
    };
    function chooseLine() {
        const line = lines[Number(ui.line.value)];
        if (!line || ui.line.value === '') return;
        ui.text.value = line.text;
        ui.speaker.value = speakerOption(line.name);
        ui.tone.value = '';
    }

    function showLines(found) {
        if (!found.length) return say('没找到「角色名：台词」格式的内容。');
        lines = found;
        choices(ui.line, '选择一句', lines.map(({ name, text }, index) => [name + ' · ' + text.slice(0, 42), String(index)]));
        ui.lineRow.hidden = false;
        ui.line.value = '0';
        chooseLine();
        say('找到 ' + lines.length + ' 句，选择一句后即可试听。');
    }

    ui.line.onchange = chooseLine;
    ui.parse.onclick = () => showLines(parseDialogue(value('text')));
    ui.latest.onclick = () => {
        const message = (getContext().chat ?? []).findLast(item => !item.is_user && !item.is_system && item.mes?.trim());
        if (!message) return say('当前聊天还没有可用的角色回复。');
        ui.lineRow.hidden = true;
        ui.text.value = story?.previewText ? story.previewText(message.mes) : message.mes;
        ui.speaker.value = speakerOption(message.name);
        ui.tone.value = '';
        say('已载入回复。可以先编辑要朗读的文本。');
    };

    function clearAudio() {
        ui.audio.pause();
        ui.audio.removeAttribute('src');
        ui.audio.load();
        ui.audio.hidden = true;
        ui.download.hidden = true;
        ui.download.removeAttribute('href');
        if (audioUrl) URL.revokeObjectURL(audioUrl);
        audioUrl = undefined;
    }

    function stopPreview() {
        if (request) say('已停止试听。');
        request?.abort();
        request = undefined;
        ui.audio.pause();
        ui.play.disabled = ui.samplePlay.disabled = false;
        ui.stop.disabled = !audioUrl;
    }

    async function playPreview(fromEditor) {
        if (request) return;
        const text = value(fromEditor ? 'sampleText' : 'text');
        if (!text) return say(fromEditor ? '请填写音色试听台词。' : '请先输入台词。');
        const output = fromEditor ? ui.samplePlayback : ui.linePlayback;
        if (ui.playback.parentElement !== output) {
            clearAudio();
            output.append(ui.playback);
        }
        story?.stop();
        const active = new AbortController();
        const timeout = setTimeout(() => active.abort('timeout'), 180000);
        request = active;
        ui.play.disabled = ui.samplePlay.disabled = true;
        ui.stop.disabled = false;
        ui.audio.pause();
        say(fromEditor ? '正在试听当前音色…' : '正在合成语音…');
        const selected = settings();
        try {
            let profile = selectedProfile(selected, fromEditor ? ui.edit.value : ui.speaker.value);
            const instructions = fromEditor ? value('instructions') : value('tone');
            if (fromEditor) {
                const draft = {voice:value('voice'), instructions};
                if (!draft.voice && !story?.previewProfile) throw new Error('请先填写要试听的音色。');
                profile = story?.previewProfile ? await story.previewProfile(draft, profile, selected) : draft;
            }
            active.signal.throwIfAborted();
            const key = await connectionKey(selected);
            active.signal.throwIfAborted();
            const audio = await (story?.preview || synthesize)({
                settings: selected,
                profile, text, instructions, key,
                signal: active.signal,
            });
            active.signal.throwIfAborted();
            if (!panel.isConnected) return;
            clearAudio();
            audioUrl = URL.createObjectURL(audio);
            ui.audio.src = audioUrl;
            ui.audio.hidden = false;
            ui.download.href = audioUrl;
            const ext = {'audio/mpeg':'mp3','audio/ogg':'ogg','audio/mp4':'m4a','audio/webm':'webm','audio/flac':'flac','audio/wav':'wav'}[audio.type.split(';')[0]] || 'audio';
            ui.download.download = 'aistudio-tts.' + ext;
            ui.download.textContent = '下载音频';
            ui.download.hidden = false;
            say('已生成语音。');
            const playingUrl = audioUrl;
            ui.audio.play().catch(() => {
                if (!active.signal.aborted && panel.isConnected && !request && audioUrl === playingUrl) say('已生成语音，点击播放器开始播放。');
            });
        } catch (error) {
            if (request === active) say(active.signal.reason === 'timeout' ? '合成超时，可以重试。' : error.message);
        } finally {
            clearTimeout(timeout);
            if (request === active) {
                request = undefined;
                ui.play.disabled = ui.samplePlay.disabled = false;
                ui.stop.disabled = !audioUrl;
            }
        }
    }
    ui.play.onclick = () => playPreview(false);
    ui.samplePlay.onclick = () => playPreview(true);
    ui.stop.onclick = () => {
        stopPreview();
        say('已停止试听。');
    };

    return () => {
        if(dumpUrl)URL.revokeObjectURL(dumpUrl);
        if(profileDownloadUrl)URL.revokeObjectURL(profileDownloadUrl);
        manager.close();
        useDiagnostics(undefined);journal.close();
        story?.dispose();
        stopPreview();
        clearAudio();
        ui.key.value = '';
        panel.remove();
    };
}

function activatePlugin(startStory,version) {
    if (dispose || detachReady) return;
    const getContext = () => globalThis.SillyTavern.getContext();
    const attach = () => {
        detachReady?.();
        detachReady = undefined;
        if (dispose) return;
        const container = document.getElementById('extensions_settings2');
        if (container) dispose = mount(container, getContext, typeof startStory === 'function' ? startStory : undefined,version);
    };
    attach();
    if (!dispose) {
        const { eventSource, eventTypes, event_types } = getContext();
        const events=eventTypes || event_types;
        detachReady = () => eventSource.removeListener(events.APP_INITIALIZED, attach);
        eventSource.on(events.APP_INITIALIZED, attach);
    }
}

export function onDeactivate() {
    detachReady?.();
    detachReady = undefined;
    dispose?.();
    dispose = undefined;
}
