import { beginRawDebug, rawDebugError, rawHttpDebugError, rawDebugCache, readRawDebugEnabled } from './raw-debug.js';
// A workflow owns its node names. Only the chosen scalar input values change.
const workflowInputs = {
    text:['台词',['text','input','target_text','tts_text']],
    tone:['本句语气／设计描述',['control_instruction','instruct','instructions','style_prompt','voice_description']],
    language:['语言',['language','language_code','text_language']],
    voice:['音色名',['voice','voice_id','speaker_name']],
    reference:['参考音文件',['audio','reference_audio_file','ref_audio_path']],
    transcript:['参考音原文',['reference_audio_text','ref_text','prompt_text']],
    seed:['随机种子',['seed','noise_seed']],
    script:['整轮多人剧本（[spk1]台词）',['script']],
    speakers:['多人声线说明（每个角色一行）',['speaker_controls']],
    dialogue:['整轮发言 JSON（含每句语气、角色与参考音文件名）',['dialogue_json']],
};
const workflowToken = /\{\{(text|tone|language|voice|reference|transcript|seed|script|speakers|dialogue)\}\}/gu;

function comfyServer(value) {
    const url=new URL(checkedHttp(value));
    if(url.search || url.hash)throw new Error('ComfyUI 地址请填写服务根地址，可包含反向代理路径。');
    return url.href.replace(/\/+$/u,'');
}

function canvasPrompt(canvas) {
    const fail=()=>{throw new Error('这个画布含有无法从文件还原的节点或控件，请在 ComfyUI 选「导出（API）」后再导入。');};
    const links=new Map((canvas.links || []).map(link=>[link[0],link]));
    const nodes=new Map(canvas.nodes.map(node=>[String(node.id),node]));
    function source(id,slot,seen=new Set()) {
        const node=nodes.get(String(id));
        if(!node || seen.has(node))return fail();
        if(node.mode===2)return null;
        if(node.mode!==4 && node.type!=='Reroute')return [String(id),slot];
        seen.add(node);
        const inputs=(node.inputs||[]).filter(i=>i.link!=null && (node.type==='Reroute'||i.type===node.outputs?.[slot]?.type));
        if(!inputs.length)return null;
        const link=links.get(inputs[0].link);
        if(inputs.length!==1 || !link)return fail();
        return source(link[1],link[2],seen);
    }
    return Object.fromEntries(canvas.nodes.filter(n=>!n.mode && !['Note','MarkdownNote','Reroute'].includes(n.type)).map(node=>{
        if(!node.type || canvas.definitions?.subgraphs?.some(s=>s.id===node.type))return fail();
        const inputs={}, values=node.widgets_values || [];
        if(!Array.isArray(values))return fail();
        let at=0;
        for(const input of node.inputs || []){
            const key=input.name;
            if(['upload','audioui','preview'].includes(key.toLowerCase()))continue;
            let value;
            if(input.widget){value=values[at++];if(value===undefined)return fail();
                if(/seed$/iu.test(key) && ['fixed','randomize','increment','decrement'].includes(values[at])){
                    if(values[at]==='randomize')value='{{seed}}';
                    at++;
                }
            }
            if(input.link!=null){
                const link=links.get(input.link);if(!link)return fail();
                const ref=source(link[1],link[2]);if(ref)inputs[key]=ref;
            }else if(input.widget)inputs[key]=value;
        }
        if(values.slice(at).some(v=>v!==null && v!==''))return fail();
        return [String(node.id),{class_type:node.type,inputs,_meta:{title:node.title || node.type}}];
    }));
}

function importComfyWorkflow(raw,name) {
    const graph=Array.isArray(raw?.nodes)?canvasPrompt(raw):raw?.prompt ?? raw;
    const entries=Object.entries(graph || {});
    if(!entries.length || entries.some(([id,n])=>!/^[-\w.:]+$/u.test(id) || !n?.class_type || typeof n.inputs!=='object' || !n.inputs || Array.isArray(n.inputs)))
        throw new Error('请选择 ComfyUI 工作流 JSON 或 API 格式的工作流。');
    const fields=workflowFields(graph), bindings={};
    for(const [token,[,names]] of Object.entries(workflowInputs)){
        if(token==='seed' || fields.some(f=>String(f.value).includes('{{'+token+'}}')))continue;
        const matching=fields.filter(f=>names.includes(f.key.toLowerCase()));
        if(matching.length===1)bindings[token]=matching[0].path;
    }
    const outputs=entries.filter(([,n])=>/(?:save|preview).*audio|audio.*(?:save|preview)/iu.test(n.class_type));
    return {name,graph,bindings,output:outputs.length===1?outputs[0][0]:''};
}

function workflowFields(graph) {
    return Object.entries(graph).flatMap(([id,node])=>Object.entries(node.inputs)
        .filter(([,v])=>typeof v==='string' || typeof v==='number')
        .map(([key,value])=>({id,key,value,path:JSON.stringify([id,key]),label:'#'+id+' '+(node._meta?.title||node.class_type)+' · '+key})));
}

function reachableWorkflow(flow) {
    const result=Object.create(null), walking=new Set();
    function visit(id){
        if(walking.has(id))throw new Error('工作流存在循环连线。');
        if(Object.hasOwn(result,id))return;
        if(!Object.hasOwn(flow.graph,id))throw new Error('请选择有效的音频输出节点。');
        const n=flow.graph[id];walking.add(id);
        for(const v of Object.values(n.inputs))if(Array.isArray(v) && typeof v[0]==='string' && Number.isInteger(v[1]))visit(v[0]);
        walking.delete(id);result[id]={class_type:n.class_type,inputs:{...n.inputs}};
    }
    visit(flow.output);
    return result;
}

function workflowHas(flow,token) {
    if(!flow?.output)return false;
    return workflowFields(reachableWorkflow(flow)).some(f=>f.path===flow.bindings[token] || String(f.value).includes('{{'+token+'}}'));
}

function withVoxDefaultReference(flow) {
    if(!flow?.output || !/^VoxCPM2-朗读(?:-10步编译)?-API\.json$/u.test(flow.name) || workflowHas(flow,'reference'))return flow;
    const nodes=Object.values(reachableWorkflow(flow));
    const node=nodes.find(n=>n.class_type==='RunningHub_VoxCPM_Generate');
    const audioId=node?.inputs?.reference_audio?.[0];
    const audio=flow.graph[audioId];
    if(audio?.class_type!=='LoadAudio' || !/^(?:tavern|sifang)-narrator\.wav$/u.test(audio.inputs?.audio))return flow;
    return {...flow,bindings:{...flow.bindings,reference:JSON.stringify([audioId,'audio'])}};
}

function usesVoxCPM(settings,cfg) {
    if(cfg.engine==='fish')return false;
    const isVoxCPM2=name=>typeof name==='string' && /(?:^|[/\\])voxcpm2$/iu.test(name.trim());
    if(settings.transport!=='comfy')return isVoxCPM2(settings.model);
    const flow=cfg.forWholeRound ? cfg.roundWorkflow : cfg.speechWorkflow || cfg.roundWorkflow;
    if(!flow?.output)return false;
    const graph=reachableWorkflow(flow);
    return Object.values(graph).some(node=>{
        if(!/^RunningHub_VoxCPM_(?:Generate|MultiSpeaker(?:_ListReference)?)$/u.test(node.class_type))return false;
        const loader=graph[node.inputs.model?.[0]];
        return loader?.class_type==='RunningHub_VoxCPM_LoadModel' && isVoxCPM2(loader.inputs.model_name);
    });
}

function wholeWorkflowReferences(flow) {
    return Boolean(flow?.output && (workflowHas(flow,'dialogue') || Object.values(reachableWorkflow(flow))
        .some(n=>['RunningHub_VoxCPM_MultiSpeaker','RunningHub_VoxCPM_MultiSpeaker_ListReference','FishS2MultiSpeakerTTS'].includes(n.class_type))));
}

function fishWorkflows() {
    const inputs={model_path:'s2-pro-fp8',language:'zh',device:'cuda',precision:'bfloat16',attention:'sdpa',
        max_new_tokens:0,chunk_length:200,temperature:0.7,top_p:0.7,repetition_penalty:1.2,seed:'{{seed}}',
        keep_model_loaded:true,offload_to_cpu:false,compile_model:false};
    const output={class_type:'PreviewAudio',inputs:{audio:['2',0]}};
    return {
        speechWorkflow:{name:'Fish S2-Pro FP8 · 逐句朗读',graph:{
            1:{class_type:'LoadAudio',inputs:{audio:'{{reference}}'}},
            2:{class_type:'FishS2VoiceCloneTTS',inputs:{...inputs,text:'{{text}}',reference_audio:['1',0],reference_text:'{{transcript}}'}},
            3:output}},
        roundWorkflow:{name:'Fish S2-Pro FP8 · 整轮连播',graph:{
            2:{class_type:'FishS2MultiSpeakerTTS',inputs:{...inputs,text:'{{script}}',num_speakers:'2',pause_after_speaker:0.5}},
            3:output}}
    };
}

function withFishChineseDefault(flow,slot) {
    // Built-ins are saved per connection. Older copies also auto-bound language
    // to the text model's locale, which is not the Fish node's language menu.
    if(!flow)return flow;
    const stock=fishWorkflows()[slot];
    const node=flow.graph?.[2];
    if(!stock || flow.name!==stock.name || node?.class_type!==stock.graph[2].class_type ||
        !['auto','zh'].includes(node.inputs.language))return flow;
    const {language,...bindings}=flow.bindings || {};
    if(language && language!==JSON.stringify(['2','language']))return flow;
    if(node.inputs.language==='zh' && !language)return flow;
    return {...flow,bindings,graph:{...flow.graph,2:{...node,inputs:{...node.inputs,language:'zh'}}}};
}

function fishSampleWorkflow(settings,cfg) {
    if(ttsEngine(settings,cfg)!=='fish')return null;
    for(const flow of [cfg.speechWorkflow,cfg.roundWorkflow]){
        if(!flow?.output)continue;
        const candidates=Object.values(reachableWorkflow(flow)).filter(
            node=>['FishS2VoiceCloneTTS','FishS2MultiSpeakerTTS'].includes(node.class_type));
        if(candidates.length!==1)continue;
        const source=candidates[0].inputs;
        const {text,reference_audio,reference_text,...inputs}=fishWorkflows().speechWorkflow.graph[2].inputs;
        if(typeof source.model_path!=='string' || !source.model_path.trim() || source.model_path.includes('{{'))continue;
        const linked=Object.keys(inputs).some(name=>Array.isArray(source[name]));
        if(linked)continue;
        for(const name of Object.keys(inputs))if(Object.hasOwn(source,name))inputs[name]=source[name];
        return {name:'Fish · 无参考音试音',output:'2',bindings:{},fishSample:true,graph:{
            1:{class_type:'FishS2TTS',inputs:{...inputs,text:'{{text}}',seed:'{{seed}}'}},
            2:{class_type:'PreviewAudio',inputs:{audio:['1',0]}}
        }};
    }
    return null;
}

function fishTokenLimit(text) {
    // Leave room for slow acting and tokenizer differences between languages.
    return Math.min(4096,Math.max(256,Math.ceil((Array.from(text).length*14+128)/64)*64));
}

function workflowGraph(flow,values) {
    const graph=reachableWorkflow(flow), fields=workflowFields(graph);
    if(!(values.script?workflowHas(flow,'script')||workflowHas(flow,'dialogue'):workflowHas(flow,'text')))
        throw new Error('请将台词或整轮多人剧本绑定到连接了所选输出的节点输入。');
    for(const f of fields){
        const bound=Object.keys(workflowInputs).find(k=>flow.bindings[k]===f.path);
        const original=graph[f.id].inputs[f.key];
        if(bound && values[bound]!=='' && values[bound]!=null)graph[f.id].inputs[f.key]=values[bound];
        else if(typeof original==='string'){
            graph[f.id].inputs[f.key]=original==='{{seed}}'?values.seed:original.replace(workflowToken,(_,k)=>{
                if(k==='reference' && !values.reference)throw new Error('该工作流需要参考音，请给角色绑定录音，或填写 ComfyUI input 下的音频文件名。');
                return String(values[k]??'');
            });
        }
    }
    return graph;
}

function voxMeetingScriptLine(line){
    // A literal [spkN] inside a line would start another turn in the node.
    const text=line.text.replace(/\[(spk\d+)\]/giu,'［$1］').replace(/[\r\n]+/gu,' ');
    return '[spk'+line.slot+']'+text;
}

// An opaque mixed track has no speaker timestamps. Keep the boundaries in the
// VoxCPM graph and join contiguous turns with silence before its output node.
function spaceVoxMeetingTurns(graph,id,lines){
    const runs=[];
    for(const line of lines){
        const previous=runs.at(-1);
        if(!previous || line.pauseBeforeMs || (previous.controls.has(line.slot) && previous.controls.get(line.slot)!==line.control))
            runs.push({controls:new Map(),text:[],pause:line.pauseBeforeMs});
        const run=runs.at(-1);
        run.controls.set(line.slot,line.control);
        run.text.push(voxMeetingScriptLine(line));
    }
    if(!runs.length || (runs.length===1 && [...runs[0].controls.values()].every(control=>control===undefined)))return;
    const original=graph[id];
    let serial=0;
    function add(node){
        let key;
        do{key='tts_turn_'+id+'_'+(++serial);}while(Object.hasOwn(graph,key));
        graph[key]=node;
        return [key,0];
    }
    const silence=new Map(),parts=[];
    for(const run of runs){
        if(parts.length && run.pause){
            if(!silence.has(run.pause))silence.set(run.pause,add({class_type:'EmptyAudio',inputs:{
                duration:run.pause/1000,sample_rate:8000,channels:1}}));
            parts.push(silence.get(run.pause));
        }
        const inputs={...original.inputs,script:run.text.join('\n')};
        if([...run.controls.values()].some(control=>control!==undefined)){
            if(Object.hasOwn(inputs,'speaker_controls'))inputs.speaker_controls=[...run.controls]
                .filter(([,control])=>control).map(([slot,control])=>'[spk'+slot+']'+control).join('\n');
            else for(const [slot,control] of run.controls)inputs['control_'+slot]=control || '';
        }
        if(runs.length===1){graph[id]={...original,inputs};return;}
        for(const key of Object.keys(inputs))if(/^audio_\d+$/u.test(key) && !run.controls.has(Number(key.slice(6))))delete inputs[key];
        parts.push(add({...original,inputs}));
    }
    function join(start,end){
        if(end-start===1)return parts[start];
        const mid=Math.floor((start+end)/2);
        const node={class_type:'AudioConcat',inputs:{audio1:join(start,mid),audio2:join(mid,end),direction:'after'}};
        if(start===0 && end===parts.length){graph[id]=node;return [id,0];}
        return add(node);
    }
    join(0,parts.length);
}

// Give each clip its own selected output. Only identical model loaders and
// audio files are shared; custom processing nodes keep their independent state.
function combineSpeechGraphs(graphs,output) {
    if(graphs.length===1)return {graph:graphs[0],outputs:[output]};
    const graph=Object.create(null),shared=new Map();
    const outputs=graphs.map((part,index)=>{
        const ids=new Map();
        function copy(id){
            if(ids.has(id))return ids.get(id);
            const node=part[id],inputs={};
            for(const [name,v] of Object.entries(node.inputs))
                inputs[name]=Array.isArray(v) && typeof v[0]==='string' && Object.hasOwn(part,v[0]) && Number.isInteger(v[1]) ? [copy(v[0]),v[1]] : v;
            const reusable=['RunningHub_VoxCPM_LoadModel','LoadAudio'].includes(node.class_type);
            const signature=reusable && JSON.stringify([node.class_type,inputs]);
            const key=(reusable && shared.get(signature)) || 'tts'+index+'_'+id;
            graph[key]={class_type:node.class_type,inputs};ids.set(id,key);
            if(reusable)shared.set(signature,key);
            return key;
        }
        return copy(output);
    });
    return {graph,outputs};
}

function comfyReferencePath(voice) {
    return /\.(wav|flac|mp3|ogg|m4a|aac|webm)$/iu.test(voice || '') ? voice : '';
}

const voiceAudioTypes={wav:'audio/wav',flac:'audio/flac',mp3:'audio/mpeg',ogg:'audio/ogg',m4a:'audio/mp4',
    aac:'audio/aac',webm:'audio/webm',opus:'audio/opus',aiff:'audio/aiff'};

async function readComfyReference(settings,path,key,signal) {
    const parts=path.replaceAll('\\','/').split('/');
    if(parts.some(part=>!part || part==='.' || part==='..') || /^[a-z]:/iu.test(parts[0]))
        throw new Error('请填写 ComfyUI input 目录下的相对文件路径。');
    const filename=parts.pop();
    const query=new URLSearchParams({filename,type:'input',subfolder:parts.join('/')});
    const response=await fetch(comfyServer(settings.endpoint)+'/view?'+query,{
        credentials:'omit',redirect:'error',headers:extractionAuth(key),
        signal:AbortSignal.any([signal,AbortSignal.timeout(30000)]),
    });
    if(!response.ok)throw new Error('读取 ComfyUI 参考录音失败（HTTP '+response.status+'）。');
    const blob=await response.blob();
    if(!blob.size)throw new Error('ComfyUI 返回了空的参考录音。');
    return blob.slice(0,blob.size,voiceAudioTypes[filename.split('.').pop().toLowerCase()]);
}

function callComfyWorkflow(flow,args) {
    const stage=args.design?'comfy.design':args.round?'comfy.round':args.batch?'comfy.batch':'comfy.speech';
    return traceDiagnostic(stage,()=>runComfyWorkflow(flow,args),{items:args.batch?.length || args.round?.lines?.length || 1});
}
async function runComfyWorkflow(flow,args){
    const sources=args.batch?.map(i=>i.debugSource).filter(Boolean) || (args.debugSource?[args.debugSource]:[]);
    const op=beginRawDebug(args.design?'tts.comfy.design':args.round?'tts.comfy.round':args.batch?'tts.comfy.batch':'tts.comfy',
        args.debugScope||sources[0]?.scope,args.round?.lines.map(l=>l.anchor)||sources.flatMap(s=>s.anchors),
        args.round?.lines || sources);
    try{return await submitReadingWorkflow(flow,args,op);}catch(error){rawDebugError(op,error);throw error;}
}
async function submitReadingWorkflow(flow,{settings,profile={},text,tone,language,fishScript,key,signal,round,batch,design=false,debugSource},op) {
    if(!flow)throw new Error('请在「ComfyUI 工作流」中导入并保存对应的工作流。');
    const base=comfyServer(settings.endpoint), headers=extractionAuth(key);
    const timeout=AbortSignal.timeout(Math.min(2147483647,(round && ttsEngine(settings,{roundWorkflow:flow})==='fish'?600000:180000)*(batch?.length||1)));
    const stop=signal?AbortSignal.any([signal,timeout]):timeout;
    async function call(path,options={}){
        const r=await fetch(base+path,{...options,credentials:'omit',redirect:'error',signal:stop,headers:{...headers,...options.headers}});
        if(!r.ok){await rawHttpDebugError(op,r,[key]);const error=await r.json().catch(()=>null) || {};
            const nodes=Object.entries(error.node_errors || {});
            const detail=nodes.map(([id,n])=>'#'+id+' '+(n.errors?.[0]?.message || n.class_type)).join('，');
            const failure=new Error('ComfyUI HTTP '+r.status+' '+(detail||error.error?.message||'请检查地址、所需节点和模型。'));
            if(error.error?.type==='missing_node_type' || (error.error?.type==='invalid_prompt' && /does not exist|missing the class_type|unknown node/i.test(error.error?.message || '')))failure.diagnosticCause='missing-node';
            else if(nodes.some(([,n])=>n.class_type==='LoadAudio'))failure.diagnosticCause='invalid-reference';
            else if(nodes.length)failure.diagnosticCause='invalid-input';
            throw failure;}
        return r;
    }
    const uploaded=new Map();
    async function referenceFile(profile){
        const voice=profile.voice || settings.voice || '';
        if(!profile.referenceAudio)return comfyReferencePath(voice);
        op?.omitAudio?.(profile.referenceAudio);
        if(uploaded.has(profile.referenceAudio))return uploaded.get(profile.referenceAudio);
        const raw=Uint8Array.from(atob(profile.referenceAudio),c=>c.charCodeAt(0));
        const head=String.fromCharCode(...raw.subarray(0,4));
        const ext=({'RIFF':'wav','fLaC':'flac','OggS':'ogg'})[head] ||
            ({'audio/mpeg':'mp3','audio/mp4':'m4a','audio/webm':'webm','audio/aac':'aac'})[profile.referenceType?.split(';')[0]];
        if(!ext)throw new Error('请上传 WAV、FLAC 或其他可识别格式的参考音。');
        const hash=await readingHash(profile.referenceAudio);
        const form=new FormData();
        form.append('image',new Blob([raw],{type:profile.referenceType||'audio/'+ext}),'ref-'+hash+'.'+ext);
        form.append('subfolder','tavern-audio-speaker');form.append('type','input');
        const file=await traceDiagnostic('comfy.upload',async()=>(await call('/upload/image',{method:'POST',body:form})).json());
        if(!file.name)throw new Error('ComfyUI 没有返回上传的音频文件名。');
        const path=[file.subfolder,file.name].filter(Boolean).join('/');
        uploaded.set(profile.referenceAudio,path);return path;
    }
    const debugLines=[];
    async function makeGraph({profile,text,tone,language,fishScript,debugSource},round){
        const nodes=Object.values(reachableWorkflow(flow));
        const fishSpeech=nodes.some(n=>['FishS2TTS','FishS2VoiceCloneTTS'].includes(n.class_type));
        const fishRound=round && nodes.some(n=>n.class_type==='FishS2MultiSpeakerTTS');
        const voice=profile.voice||settings.voice||'';
        const tags=fishSpeech?roleFishTags(profile):[];
        let reference=workflowHas(flow,'reference')?await referenceFile(profile):'';
        if(fishSpeech && !reference && workflowHas(flow,'reference')){
            const fallback=defaultReadingVoice(settings,{speechWorkflow:flow});
            reference=await referenceFile(fallback);
            if(reference)profile=fallback;
        }
        if(fishSpeech && !design)text=fishScript || fishText(text,tags.length?tags:roleFishTags(profile),tone);
        const seed=crypto.getRandomValues(new Uint32Array(1))[0];
        const values={text:plainSpeechText(text),tone,language,voice,reference,transcript:profile.referenceText || '',seed:fishSpeech||fishRound?seed%2147483648:seed};
        const cast=[];
        if(round){
            const acceptsRefs=wholeWorkflowReferences(flow);
            for(const role of round.cast)cast.push({...role,file:acceptsRefs?await referenceFile(role.profile):''});
            values.script=round.lines.map(l=>{
                if(!fishRound)return voxMeetingScriptLine(l);
                const text=l.fishScript || fishText(l.text,cast[l.slot-1].tags,l.tone);
                return '[speaker_'+l.slot+']: '+text.replace(/[\r\n]+/gu,' ');
            }).join('\n');
            values.speakers=cast.map((r,i)=>'[spk'+(i+1)+']'+r.control).join('\n');
            values.dialogue=JSON.stringify(round.lines.map(l=>({...l,voice:cast[l.slot-1].profile.voice||'',reference:cast[l.slot-1].file})));
        }
        const graph=workflowGraph(flow,values);
        for(const node of Object.values(graph)){
            if(node.class_type==='RunningHub_VoxCPM_Generate' && node.inputs.ultimate_clone!==true &&
                typeof node.inputs.reference_audio_text==='string')node.inputs.reference_audio_text='';
        }
        if(fishSpeech)for(const node of Object.values(graph)){
            if(!['FishS2TTS','FishS2VoiceCloneTTS'].includes(node.class_type))continue;
            if(node.inputs.max_new_tokens===0)node.inputs.max_new_tokens=fishTokenLimit(text);
        }
        if(round)for(const [id,node] of Object.entries(graph)){
            if(node.class_type==='FishS2MultiSpeakerTTS'){
                if(cast.length>10)throw new Error('这套 Fish 整轮工作流最多支持十种声音。请改用按发言顺序朗读。');
                const fallback=defaultReadingVoice(settings,{forWholeRound:true,roundWorkflow:flow});
                for(const role of cast){
                    if(role.file)continue;
                    role.file=await referenceFile(fallback);
                    if(role.file)role.profile=fallback;
                }
                if(cast.some(role=>!role.file))throw new Error('Fish 整轮配音需要每个角色有参考音频。请绑定角色参考音或配置默认参考音。');
                if(node.inputs.max_new_tokens===0)node.inputs.max_new_tokens=Math.max(...round.lines.map(l=>fishTokenLimit(l.text)));
                // DynamicCombo requires at least two references, even if the script uses one.
                const slots=cast.length===1?[cast[0],cast[0]]:cast;
                node.inputs.num_speakers=String(slots.length);
                node.inputs.pause_after_speaker=Math.min(2,(round.lines.find(l=>l.pauseBeforeMs)?.pauseBeforeMs || 0)/1000);
                slots.forEach((role,i)=>{
                    let key='tts_ref_'+id+'_'+i;
                    while(Object.hasOwn(graph,key))key+='_';
                    graph[key]={class_type:'LoadAudio',inputs:{audio:role.file}};
                    node.inputs['num_speakers.speaker_'+(i+1)+'_audio']=[key,0];
                    node.inputs['num_speakers.speaker_'+(i+1)+'_ref_text']=role.profile.referenceText||'';
                });
                continue;
            }
            const fixed=node.class_type==='RunningHub_VoxCPM_MultiSpeaker';
            if(!fixed && node.class_type!=='RunningHub_VoxCPM_MultiSpeaker_ListReference')continue;
            if(fixed && cast.length>5)throw new Error('这个多人节点最多支持五种声音，请换动态多人节点或按发言顺序朗读。');
            cast.forEach((r,i)=>{
                if(fixed && r.control)node.inputs['control_'+(i+1)]=r.control;
                if(r.file){let key='tts_ref_'+id+'_'+i;while(Object.hasOwn(graph,key))key+='_';
                    graph[key]={class_type:'LoadAudio',inputs:{audio:r.file}};node.inputs['audio_'+(i+1)]=[key,0];}
            });
            if(node.inputs.script===values.script)spaceVoxMeetingTurns(graph,id,round.lines);
        }
        if(op){
            if(round){
                const wireLines=Object.values(graph).flatMap(node=>{
                    const input=node.inputs;
                    const script=input.script || (node.class_type==='FishS2MultiSpeakerTTS' && input.text);
                    return typeof script==='string'?script.split('\n').map(line=>({line,input})):[];});
                const known=wireLines.length===round.lines.length;
                round.lines.forEach((line,i)=>debugLines.push({anchor:line.anchor,speaker:line.speaker,tone:line.tone,language:line.language,
                    sourceText:round.originalTexts?.[i],ttsText:known?wireLines[i].line:undefined,
                    instructions:known && !fishRound ? wireLines[i].input['control_'+line.slot] ?? wireLines[i].input.speaker_controls?.split('\n').find(s=>s.startsWith('[spk'+line.slot+']'))?.replace(/^\[spk\d+\]/,'') : undefined,
                    voice:cast[line.slot-1]?.profile.voice,reference:cast[line.slot-1]?.file}));
            }else{
                const fields={};
                for(const field of workflowFields(reachableWorkflow(flow))){
                    for(const [token,label] of [['text','ttsText'],['tone','instructions'],['voice','voice'],['reference','reference'],['language','language']])
                        if(field.path===flow.bindings[token] || String(field.value).includes('{{'+token+'}}'))fields[label]=graph[field.id]?.inputs[field.key];
                }
                debugLines.push({...debugSource,...fields});
            }
        }
        return graph;
    }
    let graph,outputs;
    if(batch){
        const graphs=[];
        for(const item of batch)graphs.push(await makeGraph(item));
        ({graph,outputs}=combineSpeechGraphs(graphs,flow.output));
    }else{
        graph=await makeGraph({profile,text,tone,language,fishScript,debugSource},round);
        outputs=[flow.output];
    }
    let job,done=false;
    try{
        const payload={prompt:graph,client_id:crypto.randomUUID()};
        op?.add('request',payload,false,[key]);
        op?.add('lines',debugLines,false,[key]);
        const accepted=await traceDiagnostic('comfy.submit',async()=>(await call('/prompt',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify(payload)})).json());
        op?.add('accepted',accepted,false,[key]);
        job=accepted.prompt_id;
        if(typeof job!=='string'||!job)throw new Error('ComfyUI 没有返回任务编号。');
        const item=await traceDiagnostic('comfy.history',async()=>{
            for(;;){
                const history=await (await call('/history/'+encodeURIComponent(job))).json();
                if(history[job])return history[job];
                await new Promise(resolve=>setTimeout(resolve,400));
            }
        });
        done=true;
        op?.add('history',{status:item.status,outputs:item.outputs},item.status?.status_str==='error',[key]);
        async function audioFile(id){
            if(item.status?.status_str==='error' && (!batch || !item.outputs?.[id])){
                const failure=new Error('ComfyUI 合成失败，请检查任务 '+job+' 的节点错误。');
                const fault=item.status.messages?.find?.(m=>m?.[0]==='execution_error')?.[1];
                failure.diagnosticCause=/OutOfMemoryError$/.test(fault?.exception_type)?'out-of-memory':'node-execution';
                throw failure;
            }
            const output=item.outputs?.[id];
            const file=Object.values(output||{}).flatMap(v=>Array.isArray(v)?v:[]).find(x=>typeof x?.filename==='string' && /\.(wav|flac|mp3|ogg|m4a|aac|webm)$/iu.test(x.filename));
            if(!file)throw new Error('所选输出节点没有返回音频文件。请选择 SaveAudio、PreviewAudio 或等效节点。');
            const query=new URLSearchParams({filename:file.filename,type:file.type||'output',subfolder:file.subfolder||''});
            const blob=await (await call('/view?'+query)).blob();
            if(!blob.size)throw new Error('ComfyUI 返回了空音频。');
            return blob.slice(0,blob.size,voiceAudioTypes[file.filename.split('.').pop().toLowerCase()]);
        }
        const readOutput=id=>traceDiagnostic('comfy.output',()=>audioFile(id));
        if(!batch)return await readOutput(outputs[0]);
        const results=await Promise.allSettled(outputs.map(readOutput));
        for(const result of results)if(result.status==='rejected')rawDebugError(op,result.reason);
        return results;
    }finally{
        if(job && !done && stop.aborted)void fetch(base+'/queue',{method:'POST',credentials:'omit',redirect:'error',
            headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({delete:[job]}),signal:AbortSignal.timeout(4000)}).catch(()=>{});
    }
}

async function wholeMeetingClip(plan,runtime){
    const {cfg,settings,library,signal}=runtime;
    const roundConfig={...cfg,forWholeRound:true};
    roundConfig.voxPerformance=usesVoxCPM(settings,roundConfig);
    const cast=[],lines=[],roles=new Map(),speakers=[],originalTexts=[];
    for(const row of plan.segments.flatMap(speechSynthesisRows)){
        const preset=speakerPreset(row.speaker);
        let id;
        if(preset)id='preset:'+preset.id;
        else if(row.speaker.startsWith('UNKNOWN'))id='anonymous';
        else if(row.speakerId)id='id:'+row.speakerId;
        else id='name:'+normalizedName(findProfile(settings.profiles,row.speaker)?.name||row.speaker);
        if(!roles.has(id)){
            const profile=voiceFor(row,settings,roundConfig);
            const control=speechDirection({},profile,settings,roundConfig,profile.language);
            roles.set(id,cast.length+1);cast.push({profile,control,tags:roleFishTags(profile)});
        }
        speakers.push(row.turnSpeaker ?? id);
        const slot=roles.get(id),profile=cast[slot-1].profile;
        const marked=plainSpeechText(row.tts?.text);
        originalTexts.push(row.sourceText??row.text);
        lines.push({slot,speaker:row.speaker,language:row.language,tone:row.tone,text:marked || plainSpeechText(row.text),anchor:row.anchor,
            fishScript:marked,
            control:speechDirection(row,profile,settings,roundConfig,row.language || profile.language)});
    }
    if(!lines.length)throw new Error('这一轮没有可合成的发言。');
    const originalHash=await readingHash(['whole-meeting',voiceService(settings),cfg.roundWorkflow,lines,cast.map(r=>[r.control,r.tags,r.profile.voice,r.profile.referenceText,r.profile.referenceAudio])]);
    const pauseMs=cfg.speakerPauseMs ?? readerDefaults.speakerPauseMs;
    const paced=lines.map((line,i)=>({...line,pauseBeforeMs:i>0 && speakers[i]!==speakers[i-1]?pauseMs:0}));
    const hash=paced.some(l=>l.pauseBeforeMs)?await readingHash([originalHash,paced.map(l=>l.pauseBeforeMs)]):originalHash;
    const cached=await library.clip(hash);
    signal.throwIfAborted();if(cached){diagnosticEvent('cache','hit',{mode:'whole'});if(readRawDebugEnabled())rawDebugCache(runtime.debugScope,lines.map((l,i)=>({...l,sourceText:originalTexts[i]})));return cached;}
    const clip=await callComfyWorkflow(cfg.roundWorkflow,{settings,key:await runtime.key,signal,debugScope:runtime.debugScope,round:{lines:paced,cast,originalTexts}});
    signal.throwIfAborted();await library.saveClip(hash,clip,cfg);return clip;
}
