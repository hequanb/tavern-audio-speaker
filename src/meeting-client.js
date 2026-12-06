import { meetingProfiles } from './meeting-profiles.js';
export function sameOriginTavernEvents(target,origin){
    try{
        if(target?.location.origin!==origin)return null;
        const events=target.SillyTavern?.getContext()?.eventSource;
        if(events?.on && events.removeListener && events.emit)return events;
    }catch{ /* The public event source may be unavailable while the frame loads. */ }
    return null;
}
// Call with the SillyTavern window or a same-origin frame that hosts it.
export function openMeetingTTS(host, {onStatus=()=>{},readProfiles}={}) {
    const page=host?.ownerDocument?.defaultView || host;
    const target=host?.ownerDocument ? host.contentWindow : page;
    if(!target?.postMessage || !page?.location)throw new Error('酒馆插件页面尚未就绪。');
    const origin=page.location.origin;
    const type='aistudio-tts:live-meeting:v1', sessionId=page.crypto.randomUUID();
    const pending=[];
    let ready=false,closed=false;
    let supported=[];
    let canResume=false;
    let canMix=false;
    let profilePath=null;
    const resumes=new Map();
    const failed=new Set();
    let bus=null, transport='';
    const fromBus=data=>queueMicrotask(()=>status(data,'tavern'));
    function discoverBus(){
        const events=sameOriginTavernEvents(target,origin);
        if(events===bus)return;
        bus?.removeListener(type+':status',fromBus);
        bus=events;
        bus?.on(type+':status',fromBus);
    }
    function emitOnBus(data){
        Promise.resolve(bus.emit(type,data)).catch(()=>{
            if(!closed && transport==='tavern'){
                close();onStatus('error','酒馆事件连接已断开，请重新点「朗读本轮」。');
            }
        });
    }
    function send(phase,fields={}){
        const data={type,sessionId,phase,...fields};
        if(transport==='tavern')emitOnBus(data);
        else target.postMessage(data,origin);
    }
    function deliver(phase,fields){
        if(phase==='round' && fields.wholeRound && !canMix){
            failed.add(fields.roundId);onStatus('round-error','请在新版插件选择 ComfyUI 工作流并导入「整轮多人」工作流，或选择逐句朗读。',{roundId:fields.roundId});return;
        }
        if(phase==='round' && ((fields.processing && !supported.includes(fields.processing)) || (fields.resume && !canResume))){
            failed.add(fields.roundId);
            onStatus('round-error',fields.processing==='extract' && !supported.includes('extract')
                ? '请在语音插件开启「人物与语气提取」，并配置插件的文本模型。' : '接收端未声明支持所选处理方式或续读。',{roundId:fields.roundId});
            return;
        }
        if(failed.has(fields.roundId))return;
        if(phase==='round' && fields.processing==='extract' && (readProfiles || fields.profiles?.length)){
            if(profilePath===null){
                failed.add(fields.roundId);
                onStatus('round-error','请更新语音插件以接收发言者档案。',{roundId:fields.roundId});return;
            }
            let profiles=fields.profiles;
            if(!profiles?.length && readProfiles){
                try{profiles=readProfiles(fields.rows,profilePath);}catch{profiles=[];}
            }
            fields={...fields,profiles:meetingProfiles(fields.rows,profiles)};
        }
        send(phase,fields);
    }
    function publish(phase,fields){
        if(closed)return;
        if(ready)deliver(phase,fields);
        else pending.push({phase,fields});
    }
    function fromWindow(e){
        if(e.source===target && e.origin===origin)status(e.data,'window');
    }
    function status(data,channel){
        if(closed || data?.type!==type+':status' || data.sessionId!==sessionId || (transport && channel!==transport))return;
        const state=data.state;
        const line=Number(data.line);
        const message=data.message || (state==='unavailable'?'请打开一个聊天并开启「外部多角色对话」。':'');
        const report=()=>onStatus(state,message,{line:Number.isFinite(line)&&line>0&&line<100?line:50,
            processingModes:[...supported],wholeRound:canMix,roundId:data.roundId,anchor:data.anchor});
        if(state==='ready' && !ready){
            transport=channel;
            supported=Array.isArray(data.processingModes) ? data.processingModes.filter(m=>['provided','extract'].includes(m)) : [];
            canResume=data.resume===true;
            canMix=data.wholeRound===true;
            profilePath=typeof data.actorPath==='string'?data.actorPath:null;
            page.clearInterval(probe);
            report();
            if(closed)return;
            ready=true;
            send('open');
            for(const item of pending)deliver(item.phase,item.fields);
            pending.length=0;
            return;
        }
        if(state==='position' && resumes.has(data.roundId)){
            const {length,autoplay,wholeRound}=resumes.get(data.roundId);
            resumes.delete(data.roundId);
            const start=data.anchor;
            if(!Number.isSafeInteger(start)||start<0||start>length)return;
            report();
            if(autoplay && wholeRound && start<length)publish('read',{roundId:data.roundId,anchor:0});
            else if(autoplay && !wholeRound)for(let i=start;i<length;i++)publish('read',{roundId:data.roundId,anchor:i});
            return;
        }
        if(state==='error' || state==='unavailable')close();
        report();
    }
    function close(){
        if(closed)return;
        closed=true;
        if(ready)send('close');
        pending.length=0;
        page.clearInterval(probe);
        bus?.removeListener(type+':status',fromBus);
        page.removeEventListener('message',fromWindow);
        page.removeEventListener('pagehide',close);
    }
    page.addEventListener('message',fromWindow);
    page.addEventListener('pagehide',close);
    let attempts=0;
    function probeReceiver(){
        discoverBus();
        const probeData={type,sessionId,phase:'probe'};
        if(bus)emitOnBus(probeData);
        if(target!==page && (!bus || attempts>0))target.postMessage(probeData,origin);
    }
    const probe=page.setInterval(()=>{
        if(++attempts>=12){
            close();onStatus('unavailable','酒馆语音插件没有回应。请在「扩展与插件」确认它显示运行中，再点「朗读本轮」。');return;
        }
        probeReceiver();
    },800);
    probeReceiver();
    return {
        submitRound(roundId,rows,{autoplay=true,processing='extract',archiveId,resume=false,profiles,wholeRound=false}={}){
            if(!['provided','extract'].includes(processing))throw new TypeError('不支持的商议处理方式。');
            if(typeof roundId!=='string' || !roundId || roundId.length>200 || !Array.isArray(rows) || !rows.length ||
                rows.some(r=>typeof r?.text!=='string' || !r.text.trim() || (processing!=='extract' && (typeof r.speaker!=='string'||!r.speaker.trim())))){
                throw new TypeError('需要有效的轮次编号和非空发言，直接配音还需提供署名。');
            }
            const speech=rows.map(({speaker,speakerId,text,language,tone,tts})=>({
                speaker,text,
                ...(typeof speakerId==='string' && {speakerId}),
                ...(typeof language==='string' && {language}),
                ...(typeof tone==='string' && {tone}),
                ...(tts && {tts:{...(typeof tts.text==='string' && {text:tts.text.slice(0,text.length+1300)}),
                    ...(typeof tts.instructions==='string' && {instructions:tts.instructions.slice(0,1000)})}})
            }));
            if(archiveId!==undefined && (typeof archiveId!=='string' || !archiveId || archiveId.length>200))throw new TypeError('存档轮次编号无效。');
            if(resume)resumes.set(roundId,{length:speech.length,autoplay,wholeRound});
            publish('round',{roundId,rows:speech,processing,...(wholeRound && {wholeRound:true}),...(archiveId && {archiveId}),...(resume && {resume:true}),
                ...(processing==='extract' && profiles && {profiles:meetingProfiles(speech,profiles)})});
            if(autoplay && !resume){if(wholeRound)publish('read',{roundId,anchor:0});else speech.forEach((_,anchor)=>publish('read',{roundId,anchor}));}
        },
        readAnchor(roundId,anchor){publish('read',{roundId,anchor});},
        close
    };
}
