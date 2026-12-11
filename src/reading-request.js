import { beginRawDebug, rawDebugError, rawHttpDebugError } from './raw-debug.js';

const sampleSpeechTemplate = {
    method:'POST', encoding:'json',
    headers:{ Authorization:'Bearer {{secret.apiKey}}' },
    body:{ model:'{{config.model}}', input:'{{segment.text}}', voice:'{{voice.value}}',
        instructions:'{{segment.tone}}', response_format:'wav' },
    response:{ type:'audio' }, params:{speed:1}
};

function checkedHttp(address) {
    const url = new URL(address);
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) ||
        url.username || url.password) throw new Error('请使用 HTTPS 或本机 HTTP 服务地址。');
    return url.href;
}

function replaceTokens(value, variables) {
    if (Array.isArray(value)) return value.map(item => replaceTokens(item, variables));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,replaceTokens(v,variables)]));
    if (typeof value !== 'string') return value;
    const lookup = name => {
        if (!Object.hasOwn(variables,name)) throw new Error('未知占位符 '+name);
        return variables[name];
    };
    const exact = /^\{\{([\w.]+)\}\}$/u.exec(value);
    if (exact) return lookup(exact[1]);
    return value.replace(/\{\{([\w.]+)\}\}/gu,(_,name) => String(lookup(name)));
}

function templateRequest(config,settings,segment,profile,key,signal,preview=false) {
    const source=segment.debugSource;
    const op=preview?undefined:beginRawDebug('tts.template',source?.scope,source?.anchors,source);
    const request=()=>sendTemplateRequest(config,settings,segment,profile,key,signal,preview,op)
        .catch(error=>{rawDebugError(op,error);throw error;});
    return preview?request():traceDiagnostic('speech.template',request);
}
async function sendTemplateRequest(config, settings, segment, profile, key, signal, preview, op) {
    const t = JSON.parse(config);
    const vars = {
        'config.model':settings.model, 'segment.text':plainSpeechText(segment.text), 'segment.language':segment.language || profile?.language || '',
        'segment.tone':segment.tone ?? naturalSpeechDirection(profile,'',settings.instructions), 'voice.value':profile?.voice || settings.voice,
        'voice.referenceAudio':profile?.referenceAudio || '', 'voice.referenceText':profile?.referenceText || ''
    };
    for (const [k,v] of Object.entries(t.params || {})) vars['param.'+k] = v;
    const method = String(t.method || 'POST').toUpperCase();
    if (!['POST','PUT'].includes(method)) throw new Error('合成模板支持 POST 或 PUT。');
    const headers = replaceTokens(t.headers || {},{ ...vars, 'secret.apiKey':preview ? '••••' : key || '' });
    if (!key && !preview && headers.Authorization?.trim() === 'Bearer') delete headers.Authorization;
    const values = replaceTokens(t.body,vars);
    if (!values || typeof values !== 'object') throw new Error('模板缺少 body。');
    const base = checkedHttp(settings.endpoint);
    const endpoint = t.path ? checkedHttp(new URL(String(t.path).replaceAll('{{voice.value}}',encodeURIComponent(vars['voice.value'])),base).href) : base;
    if (new URL(endpoint).origin !== new URL(base).origin) throw new Error('模板请求路径必须属于已配置的服务。');
    if (preview) {
        const visible = Object.fromEntries(Object.entries(headers).map(([k,v])=>[k,/auth|key|token|secret/i.test(k)?'••••':v]));
        return JSON.stringify({ endpoint, method, headers:visible, body:values },null,2);
    }
    let body;
    if (t.encoding === 'form') {
        body = new FormData();
        for (const [k,v] of Object.entries(values)) {
            if (t.body[k] === '{{voice.referenceAudio}}' && v) {
                const bytes = Uint8Array.from(atob(v),c=>c.charCodeAt(0));
                body.append(k,new Blob([bytes],{type:profile?.referenceType || 'audio/wav'}),profile?.referenceName || 'reference.wav');
            } else body.append(k,typeof v === 'object' ? JSON.stringify(v) : String(v));
        }
    } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(values);
    }
    op?.add('request',{method,encoding:t.encoding||'json',body:values},false,[key],[profile?.referenceAudio]);
    if(op){
        const fields={};
        function collect(template,value){
            if(typeof template==='string'){
                for(const [token,label] of [['segment.text','ttsText'],['segment.tone','instructions'],['voice.value','voice'],['segment.language','language']]){
                    if(template.includes('{{'+token+'}}') && typeof value==='string')fields[label]=value;
                }
            }else if(template && typeof template==='object')for(const [k,v] of Object.entries(template))collect(v,value?.[k]);
        }
        collect(t.body,values);
        op.add('lines',[{...segment.debugSource,...fields}],false,[key],[profile?.referenceAudio]);
    }
    const response = await fetch(endpoint,{method,headers,body,signal,credentials:'omit',redirect:'error'});
    if(!response.ok)await rawHttpDebugError(op,response,[key]);
    if (!response.ok) throw new Error('语音服务 HTTP '+response.status);
    let audio;
    const type = t.response?.type || 'audio';
    if (type === 'audio') audio = await response.blob();
    else {
        const value = readPath(await response.json(), t.response.path || '');
        if (typeof value !== 'string' || !value) throw new Error('找不到模板指定的音频字段。');
        if (type === 'base64') {
            const bytes = Uint8Array.from(atob(value.replace(/^data:[^,]+,/u,'')),c=>c.charCodeAt(0));
            audio = new Blob([bytes],{type:t.response.mime || 'audio/wav'});
        } else if (type === 'url') {
            const result = await fetch(checkedHttp(new URL(value,endpoint).href),{signal,credentials:'omit',redirect:'error'});
            if (!result.ok) throw new Error('音频下载失败 HTTP '+result.status);
            audio = await result.blob();
        } else throw new Error('未知的音频响应类型。');
    }
    if (!audio.size || /json|text\/html/iu.test(audio.type)) throw new Error('服务未返回音频。');
    op?.add('response',{status:response.status,type:audio.type,size:audio.size});
    return audio;
}

function extractionEndpoints(address) {
    let chat;
    try { chat = new URL(checkedHttp(address)); }
    catch { throw new Error('请填写有效的 HTTPS 提取 API 地址，或本机 HTTP 地址。'); }
    chat.hash = '';
    const path = chat.pathname.replace(/\/+$/u,'');
    if (!path) chat.pathname = '/v1/chat/completions';
    else if (/\/(?:v\d+(?:beta\d*)?|openai)$/iu.test(path)) chat.pathname = path+'/chat/completions';
    const models = new URL(chat);
    const chatPath = chat.pathname.replace(/\/+$/u,'');
    models.pathname = /\/chat\/completions$/iu.test(chatPath)
        ? chatPath.replace(/\/chat\/completions$/iu,'/models')
        : chatPath.slice(0,chatPath.lastIndexOf('/')+1)+'models';
    return {chat:chat.href, models:models.href};
}

function extractionAuth(secret) {
    const token = String(secret || '').trim().replace(/^Bearer(?:\s+|$)/iu,'').trim();
    return token ? {Authorization:'Bearer '+token} : {};
}

function fetchExtractionModels(address,secret,signal,send=globalThis.fetch) {
    return traceDiagnostic('models',()=>requestExtractionModels(address,secret,signal,send));
}
async function requestExtractionModels(address,secret,signal,send) {
    const url = extractionEndpoints(address).models;
    let response;
    try {
        response = await send(url,{method:'GET',headers:{Accept:'application/json',...extractionAuth(secret)},
            credentials:'omit',redirect:'error',signal});
    } catch (error) {
        if(signal?.aborted)throw error;
        throw new Error('连不上模型列表。请检查 API 地址和服务是否允许浏览器访问，也可以手填模型名。');
    }
    if(!response.ok){
        const detail = {401:'请核对提取 API 密钥。',403:'请检查密钥的模型列表权限。',404:'此地址没有模型列表，可手填模型名。'};
        throw new Error('获取模型失败（HTTP '+response.status+'）。'+(detail[response.status] || '可重试或手填模型名。'));
    }
    const payload = await response.json().catch(()=>null);
    const list = Array.isArray(payload?.data) ? payload.data : payload?.models;
    if(!Array.isArray(list))throw new Error('服务返回的模型列表格式无法识别，可手填模型名。');
    const names = list.map(item=>typeof item==='string' ? item : item?.id)
        .filter(id=>typeof id==='string').map(id=>id.trim()).filter(Boolean);
    if(!names.length)throw new Error('服务没有返回可选模型，可手填模型名。');
    return [...new Set(names)];
}

function readingModel(cfg,secret,system,input,signal,op) {
    return traceDiagnostic('llm.http',()=>requestReadingModel(cfg,secret,system,input,signal,op));
}
async function requestReadingModel(cfg, secret, system, input, signal, op) {
    if (!cfg.llmUrl?.trim() || !cfg.llmModel?.trim()) {
        throw new Error('请在「文本模型与内置提取预设」填写插件的提取 API 地址和模型，再保存朗读设置。');
    }
    const chat=extractionEndpoints(cfg.llmUrl).chat;
    const auth=extractionAuth(typeof secret==='function' ? await secret(cfg.llmUrl) : secret);
    const payload={model:cfg.llmModel,stream:false,messages:[{role:'system',content:system},{role:'user',content:input}]};
    const secretValues=[auth.Authorization,auth.Authorization?.slice(7)];
    op?.add('request',payload,false,secretValues);
    const response = await fetch(chat,{
        method:'POST',credentials:'omit',redirect:'error',signal,
        headers:{'Content-Type':'application/json',...auth},
        body:JSON.stringify(payload)
    });
    if(!response.ok)await rawHttpDebugError(op,response,secretValues);
    if (response.status===401) throw new Error('提取模型 HTTP 401。'+(auth.Authorization
        ? '请求已带上提取密钥，但文本服务拒绝了它。请核对服务地址和该服务的密钥，修改后点「保存朗读设置」。'
        : '此次请求没有提取密钥。请在「文本模型与内置提取预设」填写提取 API 密钥后点「保存朗读设置」。'));
    if (!response.ok) throw new Error('提取模型 HTTP '+response.status);
    if(!op)return (await response.json()).choices?.[0]?.message?.content;
    const raw=await response.text();
    op.add('response',raw,false,secretValues);
    return JSON.parse(raw).choices?.[0]?.message?.content;
}
