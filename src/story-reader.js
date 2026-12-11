import { beginRawDebug, rawDebugError } from './raw-debug.js';
// The rendered paragraphs supply geometry. Match them against the public message
// so a stale floor after a swipe cannot send the previous version to the model.
function mountStory({panel, settings, getContext, key, stopPreview, refreshProfiles, saveEditedProfile, say}, meetingRule, workflows, licenseComment) {
    const page=panel.ownerDocument,view=page.defaultView;
    const audio=page.createElement('audio');
    const library=openReadingLibrary(view,()=>{diagnosticEvent('storage','fallback',{reason:'permission'});configPanel.updateLocation();},
        error=>diagnosticError('storage',error));
    const controls=new Map(), subscriptions=[];
    let active=null, ahead=null, live=null, readerPopup=null, frame=0, audioUrl='', scrollTimer, gestureUntil=0;
    let generationTimer;
    let generation=null, pendingStory=null, autoBar=null;
    const configPanel=readerPanel(panel,getContext,library,stop,say,meetingRule,openReader,()=>refreshProfiles(true),licenseComment);
    const profileFields=attachVoiceFields(panel,settings,configPanel.config,async(name,speakerId)=>{
        const ctx=getContext(),floor=(ctx.chat||[]).findLastIndex(m=>m && !m.is_user && !m.is_system);
        const runtime={cfg:configPanel.config(),settings:settings(),signal:new AbortController().signal};
        const people=await meetingActors([{name,speakerId}],runtime,ctx,floor);
        return people[0]?.archive;
    },()=>design.refreshDirection(),{key,stopAudio(){stop();stopPreview();}});
    const workflowEditor=attachWorkflowEditor(panel,getContext,()=>{stop();stopPreview();refreshProfiles(true);},workflows);
    const design=attachVoiceDesign(panel,{settings,config:configPanel.config,getContext,key,saveEditedProfile,draftGuide,workflows,
        character:profileFields,
        stopAudio(){stop();stopPreview();}});
    const style=page.createElement('style');
    style.textContent='.aistudio-story-tts{display:flex;gap:.5em;align-items:center;flex-wrap:wrap;margin:.5em 0;font-size:.86em}.aistudio-current{outline:1px dashed currentColor;outline-offset:3px}';
    page.head.append(style);
    style.textContent+='[data-aistudio-voice]::after{content:attr(data-aistudio-voice);font-size:.7em;opacity:.7;margin-inline-start:.5em}';
    function chatId(){
        const c=getContext();
        return c.getCurrentChatId?.() || c.chatId || c.characters?.[c.characterId]?.chat || '';
    }
    function cleanAudio(){
        audio.onended=null;audio.onerror=null;audio.pause();audio.removeAttribute('src');audio.load();
        if(audioUrl)view.URL.revokeObjectURL(audioUrl);
        audioUrl='';
    }
    function stop(message='',keepAhead=false){
        if(!keepAhead){dropAhead();pendingStory=null;}
        design.pause();
        profileFields.stopReference();
        live?.close();
        clearTimeout(scrollTimer);
        if(!active)return;
        const s=active;
        s.reader?.observe((i,state)=>{
            if(state!=='合成中')return;
            if(s.control.markParagraph)s.control.markParagraph(i,'已提取');
            else s.source.pieces[i].element.dataset.aistudioVoice='已提取';
        });
        active=null;
        s.playback?.abort();
        s.controller.abort();
        s.mark?.classList.remove('aistudio-current');
        s.control.status.textContent=message;s.control.stop.hidden=true;s.control.resume.hidden=true;
        if(s.control.automatic)s.control.bar.hidden=keepAhead || !message;
        cleanAudio();
    }
    function latestMessage(floor){return getContext().chat?.[floor];}
    function makeSource(chat,msg,floor,pieces){
        const legacyIdentity=storyLegacyIdentity(chat,msg,floor);
        const {stamp,ready}=captureStoryStamp(getContext(),msg);
        const source={floor,raw:msg.mes,swipe:msg.swipe_id||0,pieces,identity:storyMessageIdentity(chat,msg,floor)};
        if(!stamp)return source;
        source.legacyIdentity=legacyIdentity;
        function containsReply(message){
            const count=message?.swipes?.length || 1;
            if(!message)return false;
            for(let i=0;i<count;i++){
                const current=storyStamp(message,i);
                if(current?.replyId!==stamp.replyId || current.floorId!==stamp.floorId)continue;
                const text=i===(message.swipe_id||0) ? message.mes : message.swipes[i];
                if(text===source.raw)return true;
            }
            return false;
        }
        function valid(){
            if(chatId()!==chat)return false;
            const messages=getContext().chat;
            return containsReply(messages?.[source.floor]) || Boolean(messages?.some(containsReply));
        }
        source.archive={key:storyReplyKey(chat,stamp.replyId),valid};
        source.persist=Promise.resolve(ready).catch(error=>{
            diagnosticError('storage',error);
            source.identity=legacyIdentity;
            source.archive=null;
            delete source.legacyIdentity;
        });
        return source;
    }
    function sourceOf(c){
        const msg=latestMessage(c.floor), chat=chatId();
        if(!chat || !msg?.mes || msg.is_system) throw new Error('等待酒馆同步本楼和存档编号。');
        if(msg.is_user || c.floor===generation?.floor || (c.floor===getContext().chat.length-1 && getContext().streamingProcessor?.isFinished===false)) throw new Error('请等本楼正文写完。');
        let pieces;
        if(c.snapshot){
            if(c.raw!==msg.mes || c.swipe!==(msg.swipe_id||0)) throw new Error('本楼内容已更新，请重新打开剧情朗读。');
            pieces=c.snapshot;
        }else{
            pieces=storyPieces(c.root,msg.mes);
        }
        if(!pieces.length)throw new Error('本楼尚无可朗读正文。');
        return makeSource(chat,msg,c.floor,pieces);
    }
    function current(s){
        const {source}=s,chat=chatId();
        if(active!==s || s.controller.signal.aborted || chat!==source.identity[0] || !s.control.root.isConnected)return false;
        const identity=JSON.stringify(source.identity);
        const same=(message,floor)=>message?.mes===source.raw && JSON.stringify(storyMessageIdentity(chat,message,floor))===identity;
        if(same(latestMessage(source.floor),source.floor))return true;
        if(typeof source.identity[1]==='number')return false;
        const floor=getContext().chat.findIndex(same);
        if(floor<0)return false;
        source.floor=floor;
        return true;
    }
    function rememberPeople(rows){
        const list=[...settings().profiles];
        const added=[];
        const suggestions=[];
        let updated=false;
        for(const {name,speaker,speakerId,alias,aliasFor,aliasSpeakerId,voiceGuide,dossier} of rows){
            if(speakerPreset(speaker))continue;
            const label=alias || name || speaker;
            const target=aliasFor && findProfile(list,aliasFor);
            if(target && (!aliasSpeakerId || !target.actorId || aliasSpeakerId===target.actorId) &&
                !findProfile([...list,...added],label)){
                suggestions.push({name:label,for:target.name});
                if(label===speaker)continue;
            }
            const gender=dossier?.gender;
            const existing=(speakerId && [...list,...added].find(p=>p.actorId===speakerId)) || findProfile([...list,...added],speaker);
            if(existing){
                if(aliasFor || (speakerId && existing.actorId && speakerId!==existing.actorId))continue;
                const changes={};
                if(dossier && Object.entries(dossier).some(([k,v])=>existing.dossier?.[k]!==v))
                    changes.dossier={...existing.dossier,...dossier};
                if(gender && gender!==existing.gender && (!existing.gender || existing.genderSource==='archive')){
                    changes.gender=gender;changes.genderSource='archive';
                }
                if(voiceGuide &&
                    (!existing.instructions || existing.voiceGuide?.origin==='auto') && existing.voiceGuide?.origin!=='manual'){
                    if(existing.instructions!==voiceGuide.dailyTone || existing.voiceGuide?.basis!==voiceGuide.basis ||
                        existing.voiceGuide?.description!==voiceGuide.description || existing.voiceGuide?.dailyTone!==voiceGuide.dailyTone ||
                        (voiceGuide.fishTags && JSON.stringify(existing.voiceGuide?.fishTags)!==JSON.stringify(voiceGuide.fishTags)))
                        Object.assign(changes,{voiceGuide:{...existing.voiceGuide,...voiceGuide},instructions:voiceGuide.dailyTone});
                }
                if(Object.keys(changes).length){
                    const peers=list.includes(existing)?list:added;
                    peers[peers.indexOf(existing)]={...existing,...changes};updated=true;
                }
                continue;
            }
            if(speaker && !speaker.startsWith('UNKNOWN') && !findProfile([...list,...added],speaker))
                added.push({name:speaker,...(speakerId && {actorId:speakerId}),...(dossier && {dossier}),...(gender && {gender,genderSource:'archive'}),scope:profileScope(getContext()),aliases:[],voice:'',bindings:{},instructions:voiceGuide?.dailyTone||'',...(voiceGuide && {voiceGuide})});
        }
        if(added.length || suggestions.length || updated){
            const ctx=getContext(), all={...settings().aliasSuggestions}, scope=profileScope(ctx);
            const pending=new Map((all[scope] || []).map(p=>[p.name,p]));
            suggestions.forEach(p=>pending.set(p.name,p));
            all[scope]=[...pending.values()];
            writeSettings(ctx,{profiles:[...list,...added],aliasSuggestions:all});refreshProfiles();
            return settings().profiles;
        }
    }
    async function draftGuide({name,speakerId,character,targetVoice,basis,description,dailyTone,fishTags,sampleText,signal,previewOnly,onInputs,designConfig}){
        const cfg=designConfig || configPanel.config(), ctx=getContext();
        if(!previewOnly && cfg.extractor==='off')throw new Error('请在「人物与语气提取」启用并配置插件的文本模型。');
        const rows=[{name,...(speakerId && {speakerId})}];
        const floor=(ctx.chat||[]).findLastIndex(m=>m && !m.is_user && !m.is_system);
        const {candidates,books}=await meetingPeopleContext(rows,{cfg,settings:settings(),signal},ctx,floor);
        signal.throwIfAborted();
        const profile={...candidates[0]?.archive,...character.dossier,...(character.gender && {gender:character.gender}),
            ...(character.personalityOverride && {personality:character.personalityOverride})};
        const inputs={targetVoice:targetVoice || '未指定',name,...(speakerId && {speakerId}),profile,roleNotes:character.roleNotes,basis,
            description,dailyTone,...(cfg.engine==='fish' && {fishTags,sampleText}),language:character.language,books:books.map(({name,text})=>({name,text}))};
        onInputs(inputs);
        if(previewOnly)return;
        const op=beginRawDebug('llm.design',null,[],{speaker:name});
        let g;
        try{
            const raw=await readingModel(cfg,configPanel.secret,voiceDraftSystem(cfg),JSON.stringify(inputs),signal,op);
            op?.add('content',raw);
            signal.throwIfAborted();
            g=parseVoiceDraft(raw,inputs,cfg.engine);op?.add('parsed',g);
        }catch(error){rawDebugError(op,error);throw error;}
        const source=basis || [character.roleNotes,profile.speechStyle,profile.personality,profile.background || profile.identity,books[0]?.text].filter(Boolean).join('；').slice(0,800);
        return {...g,basis:source};
    }
    function linePosition(c){
        const container=c.root.closest('#chat,.aistudio-reader-scroll');
        const box=container?.getBoundingClientRect();
        const top=Math.max(0,box?.top||0), bottom=Math.min(view.innerHeight,box?.bottom??view.innerHeight);
        return top+(bottom-top)*configPanel.config().line/100;
    }
    function atLine(c,pieces,nearest=false){
        const y=linePosition(c);
        let selected=0, distance=Infinity;
        for(const [i,p] of pieces.entries()){
            const r=p.element.getBoundingClientRect();
            if(r.height && r.top<=y && r.bottom>=y)return i;
            const delta=Math.min(Math.abs(r.top-y),Math.abs(r.bottom-y));
            if(r.height && delta<distance){selected=i;distance=delta;}
        }
        return nearest?selected:-1;
    }
    function dropAhead(){
        ahead?.controller.abort();ahead=null;
    }
    function prepareNext(s){
        if(!s.textDone || s.archived || s.cfg.nextFloor!=='on' || !current(s) || ahead)return;
        const ctx=getContext(),chat=ctx.chat;
        const floor=chat.findIndex((m,i)=>i>s.source.floor && m && !m.is_user && !m.is_system && m.mes?.trim());
        if(floor<0 || (floor===chat.length-1 && ctx.streamingProcessor?.isFinished===false))return;
        const msg=chat[floor];
        const pieces=publishedStory(msg.mes);
        if(!pieces.length)return;
        const source=makeSource(chatId(),msg,floor,pieces);
        const controller=new AbortController(),selected=settings();
        const job={source,controller,runAudio:s.rt.runAudio,options:JSON.stringify([s.cfg,selected])};
        ahead=job;
        job.reader=Promise.resolve(source.persist).then(()=>openStoryPipeline(source,{...s.rt,settings:selected,key:key(selected),signal:controller.signal}));
        job.reader.catch(()=>{}); // An optional next floor cannot interrupt this one.
    }
    async function start(c,follow,anchor,restore=false,archived=false){
        let source;
        try {source=sourceOf(c);} catch(e){diagnosticError('story',e);stop();c.status.textContent=e.message;return;}
        diagnosticEvent('story','start',{items:source.pieces.length,mode:archived?'stored':follow?'follow':'all'});
        const cfg=configPanel.config(),selected=settings();
        if(follow || anchor>0)cfg.continuousNarration='off';
        const match=!archived && ahead && ahead.source.floor===source.floor && ahead.source.raw===source.raw &&
            JSON.stringify(ahead.source.identity)===JSON.stringify(source.identity) && ahead.options===JSON.stringify([cfg,selected]) &&
            ahead.source.pieces.length===source.pieces.length && ahead.source.pieces.every((p,i)=>p.text===source.pieces[i].text && p.name===source.pieces[i].name);
        const prepared=match ? ahead : null;
        if(prepared)ahead=null;
        if(!archived && !selected.model){c.status.textContent='请先在插件设置保存 TTS 连接。';return;}
        stop();stopPreview();
        const controller=prepared?.controller || new AbortController();
        const rt={library,settings:selected,cfg,key:key(selected),getContext,secret:configPanel.secret,rememberPeople,signal:controller.signal,
            runAudio:prepared?.runAudio || readingRequestQueue(cfg.concurrency)};
        const s={source,control:c,controller,cfg,rt,archived,follow,mark:null,target:anchor,played:new Set(),previousSpeech:{}};
        active=s;c.stop.hidden=false;c.status.textContent='正在核对正文段落…';
        function mark(i,state){
            if(!current(s))return;
            if(c.markParagraph)c.markParagraph(i,state);
            else source.pieces[i].element.dataset.aistudioVoice=state;
        }
        try{
            await source.persist;
            if(!current(s))return;
            s.progressKey='progress-'+await readingHash(source.identity);
            s.sourceHash=await readingHash(source.raw);
            const saved=restore && (await library.record(s.progressKey) || (await legacyStoryProgress(source,library))?.progress);
            if(!current(s))return;
            const a=saved && saved.source===s.sourceHash ? saved.anchor : s.target ?? (follow?atLine(c,source.pieces,true):0);
            if(restore && saved)source.pieces[a]?.element.scrollIntoView({block:'center'});
            s.reader=await (prepared?.reader || openStoryPipeline(source,rt,{startAnchor:a,archived,
                legacyRecording:async()=>library.record('recording-'+await readingHash([source.identity,s.sourceHash,cfg.mode]))}));
            if(!current(s))return;
            s.reader.observe(mark);
            s.reader.complete.then(()=>{s.textDone=true;prepareNext(s);}).catch(()=>{});
            await playAnchor(s,s.target ?? a);
        }catch(e){if(active===s){diagnosticError('story',e);stop(e.message);}}
    }
    async function playAnchor(s,anchor){
        if(!current(s))return;
        s.target=anchor;
        if(!s.reader)return;
        s.playback?.abort();
        const playback=new AbortController();
        s.playback=playback;
        const valid=()=>current(s) && !playback.signal.aborted;
        cleanAudio();
        let position=anchor,i=0,group;
        async function next(){
            if(!valid())return;
            if(!group){
                s.currentAnchor=position;
                s.mark?.classList.remove('aistudio-current');
                s.mark=s.source.pieces[position].element;s.mark?.classList.add('aistudio-current');
                s.control.status.textContent='准备第 '+(position+1)+' 段…';
                await library.saveRecord(s.progressKey,{anchor:position,source:s.sourceHash});
                if(!valid())return;
                group=await s.reader.group(position);
                if(!valid())return;
            }
            const row=group.chunks[i],clip=await group.get(i);
            if(!valid())return;
            const turn=JSON.stringify([position,readingSpeakerKey(row,s.source.pieces[position],s.rt.settings.profiles)]);
            await waitForSpeechTurn(s.previousSpeech,turn,playback.signal,s.cfg.storyPauseMs);
            if(!valid())return;
            cleanAudio();audioUrl=view.URL.createObjectURL(clip);audio.src=audioUrl;
            audio.onerror=()=>{if(valid()){diagnosticEvent('play','error',{reason:'audio'});fail(new Error('本段音频无法解码，请检查服务的输出格式。'));}};
            audio.onended=()=>{
                if(!valid())return;
                s.previousSpeech={speaker:turn,endedAt:performance.now()};
                group.release(i++);
                if(i===group.chunks.length){
                    s.played.add(position);
                    if(s.follow){s.control.status.textContent='等下一段到达阅读线。';return;}
                    position=(row.narrationSpan?.[1] ?? position)+1;
                    if(position===s.source.pieces.length){
                        void s.reader.archiveResult.then(result=>{
                            if(!valid())return;
                            const status={
                                oversize:'本楼朗读完毕。录音超过容量上限，本次未归档。',
                                busy:'本楼朗读完毕。录音等待归档。',
                                missing:'本楼朗读完毕。有录音片段失效，本次未归档。',
                                failed:'本楼朗读完毕。录音归档失败。'
                            };
                            stop(status[result] || '本楼朗读完毕。',true);startPendingStory();
                        });
                        return;
                    }
                    group=null;i=0;
                }
                next().catch(fail);
            };
            s.control.status.textContent=row.narrationSpan ? '正在连读第 '+(row.narrationSpan[0]+1)+'–'+(row.narrationSpan[1]+1)+' 段 · 旁白' : '正在读第 '+(position+1)+' 段 · '+(row.speaker||'旁白');
            try{await traceDiagnostic('play',()=>audio.play());}catch(e){if(!valid())return;if(e.name!=='NotAllowedError')throw e;s.control.resume.hidden=false;s.control.status.textContent='音频已准备好，点「播放」继续。';}
        }
        function fail(e){
            if(!valid())return;
            diagnosticError('story',e);
            playback.abort();cleanAudio();
            s.control.resume.hidden=true;s.control.status.textContent=e.message;
        }
        await next().catch(fail);
    }
    function makeButton(parent,label,fn){
        const b=page.createElement('button');b.type='button';b.className='menu_button';b.textContent=label;
        b.onclick=event=>{event.stopPropagation();fn();};parent.append(b);return b;
    }
    function addControl(root,floor,extra={}){
        const bar=page.createElement('div');bar.className='aistudio-story-tts';
        const c={root,floor,bar,...extra};
        makeButton(bar,'朗读本楼',()=>start(c,false,0));
        makeButton(bar,'从这里跟读',()=>start(c,true,null));
        makeButton(bar,'继续跟读',()=>start(c,true,null,true));
        makeButton(bar,'播放已存录音',()=>start(c,false,0,false,true));
        c.stop=makeButton(bar,'停止',()=>stop('已停止。'));c.stop.hidden=true;
        c.resume=makeButton(bar,'播放',()=>{audio.play().then(()=>{c.resume.hidden=true;}).catch(e=>{c.status.textContent=e.message;});});c.resume.hidden=true;
        c.status=page.createElement('span');c.status.setAttribute('role','status');bar.append(c.status);
        const body=root.querySelector('.mes_text');
        if(body)body.before(bar);else root.prepend(bar);
        controls.set(root,c);return c;
    }
    function openReader(){
        if(readerPopup) return;
        const ctx=getContext(), doc=panel.ownerDocument, items=[];
        for(const [floor,msg] of (ctx.chat||[]).entries()){
            if(!msg?.mes || msg.is_system)continue;
            if(!msg.is_user){
                items.push({floor,label:'第 '+floor+' 楼 · 正文',msg});
            }
        }
        if(!items.length){say('当前存档尚无已完成的正文。');return;}
        if(!ctx.Popup){say('当前宿主没有提供酒馆弹窗。');return;}
        stop();
        const wrap=doc.createElement('section'), label=doc.createElement('label'), select=doc.createElement('select');
        label.textContent='朗读楼层 ';label.append(select);wrap.append(label);
        const scroll=doc.createElement('div');scroll.className='aistudio-reader-scroll';
        scroll.style.cssText='overflow:auto;max-height:62vh;text-align:left;line-height:1.7;padding:0 .6em';
        wrap.append(scroll);
        items.reverse().forEach((item,i)=>select.add(new Option(item.label,String(i))));
        let control;
        function detach(switching=false){
            if(!control)return;
            if(active?.control===control)stop('',switching);
            clearBadges(control);controls.delete(control.root);control=null;
        }
        function display(){
            detach(true);scroll.replaceChildren();scroll.scrollTop=0;
            const item=items[Number(select.value)], root=doc.createElement('div');
            const raw=item.msg.mes, rows=publishedStory(raw);
            const snapshot=rows.map(row=>{
                const element=doc.createElement('p');
                element.textContent=(row.name?row.name+'：':'')+row.text;
                root.append(element);return {...row,element};
            });
            scroll.append(root);
            control=addControl(root,item.floor,{snapshot,raw,swipe:item.msg.swipe_id||0});
            control.bar.style.cssText='position:sticky;top:0;background:Canvas;color:CanvasText;padding:.35em';
        }
        select.onchange=display;display();
        const popup=new ctx.Popup(wrap,ctx.POPUP_TYPE?.DISPLAY||4,'',{wide:true,leftAlign:true});
        readerPopup=popup;
        void popup.show().finally(()=>{detach();if(readerPopup===popup)readerPopup=null;});
    }
    function autoStoryControl(floor,msg,pieces){
        const doc=page;
        autoBar?.remove();
        const bar=doc.createElement('div'), status=doc.createElement('span');
        autoBar=bar;
        bar.className='aistudio-story-tts';
        bar.style.cssText='position:fixed;inset-inline-end:1rem;bottom:1rem;z-index:10000;max-width:calc(100% - 2rem)';
        status.setAttribute('role','status');
        const resume=makeButton(bar,'播放',()=>{void traceDiagnostic('play',()=>audio.play()).then(()=>{resume.hidden=true;},e=>{status.textContent=e.message;});});
        const stopButton=makeButton(bar,'停止',()=>stop());
        const dismiss=makeButton(bar,'关闭提示',()=>{bar.hidden=true;});
        resume.hidden=true;
        bar.prepend(status);doc.body.append(bar);
        const notice={set textContent(message){
            status.textContent=message?'第 '+floor+' 楼 · '+message:'';
            dismiss.hidden=active?.control?.bar===bar;
        }};
        const visible=doc.querySelector('#chat .mes[mesid="'+floor+'"]');
        const snapshot=visible?storyPieces(visible,msg.mes):pieces.map(p=>({...p,element:bar}));
        return {automatic:true,bar,root:bar,floor,raw:msg.mes,swipe:msg.swipe_id||0,snapshot,status:notice,stop:stopButton,resume};
    }
    function startPendingStory(){
        if(!pendingStory || active || live?.isOpen() || readerPopup)return;
        const job=pendingStory;pendingStory=null;
        const msg=latestMessage(job.floor);
        if(chatId()!==job.chat || msg?.mes!==job.raw || (msg?.swipe_id||0)!==job.swipe || configPanel.config().autoStory!=='on')return;
        void start(autoStoryControl(job.floor,msg,job.pieces),false,0);
    }
    function clearGeneration(){
        clearTimeout(generationTimer);
        generationTimer=undefined;
        generation=null;
    }
    function queueFinishedStory(){
        const turn=generation;
        if(!turn?.ended || turn.floor===undefined)return;
        if(chatId()!==turn.chat || configPanel.config().autoStory!=='on'){clearGeneration();return;}
        const streaming=getContext().streamingProcessor?.isFinished===false;
        const waitingForRender=events.CHARACTER_MESSAGE_RENDERED && turn.rendered!==turn.floor;
        if(streaming || waitingForRender){
            // Give the host time to finish its postprocessing when rendering is delayed or omitted.
            const elapsed=Date.now()-(turn.waitStarted ??= Date.now());
            const remaining=(streaming?5000:350)-elapsed;
            if(remaining>0){
                generationTimer??=setTimeout(()=>{
                    generationTimer=undefined;
                    queueFinishedStory();
                },Math.min(remaining,250));
                return;
            }
            if(streaming)return;
        }
        clearGeneration();
        if(!settings().model || live?.isOpen() || readerPopup || (active && !active.control.automatic))return;
        const msg=latestMessage(turn.floor);
        if(!msg || msg.is_user || msg.is_system || !msg.mes?.trim())return;
        const pieces=publishedStory(msg.mes);
        if(!pieces.length)return;
        diagnosticEvent('story.auto','accepted',{mode:turn.rendered===turn.floor?'rendered':'received',items:pieces.length});
        pendingStory={chat:turn.chat,floor:turn.floor,raw:msg.mes,swipe:msg.swipe_id||0,pieces};
        startPendingStory();
    }
    function clearBadges(c){
        for(const badge of c.debugBadges||[])badge.remove();
        delete c.debugBadges;delete c.debugRaw;
    }
    function syncBadges(c,msg){
        if(!readRawDebugEnabled()||!msg?.mes){if(c.debugBadges)clearBadges(c);return;}
        if(c.debugRaw===msg.mes&&c.debugSwipe===msg.swipe_id&&c.debugBody===c.root.querySelector('.mes_text')&&
            c.debugBadges?.length && c.debugBadges.every(el=>el.isConnected))return;
        clearBadges(c);
        if(c.snapshot&&(c.raw!==msg.mes||c.swipe!==(msg.swipe_id||0)))return;
        const pieces=c.snapshot||storyPieces(c.root,msg.mes);
        const rows=pieces.map(p=>p.text);
        c.debugRaw=msg.mes;c.debugSwipe=msg.swipe_id;c.debugBody=c.root.querySelector('.mes_text');c.debugBadges=[];
        pieces.forEach((p,anchor)=>{
            if(!p.element?.isConnected)return;
            const badge=page.createElement('details'),summary=page.createElement('summary'),body=page.createElement('div');
            badge.className='tas-sentence-debug';summary.textContent='配音详情';badge.append(summary,body);
            badge.ontoggle=()=>{if(!badge.open){body.replaceChildren();return;}
                mountSentenceInspection(body,(detail,requestId)=>lookupDebug({type:storyReadingEvent,phase:'debug',floor:c.floor,anchor,rows,detail,requestId}));};
            p.element.after(badge);c.debugBadges.push(badge);
        });
    }
    function sync(){
        frame=0;
        if(active && (!current(active) || active.control.root.querySelector('.edit_textarea')))stop('楼层发生变化，已停止。');
        if(ahead && (chatId()!==ahead.source.identity[0] || latestMessage(ahead.source.floor)?.mes!==ahead.source.raw ||
            (latestMessage(ahead.source.floor)?.swipe_id||0)!==ahead.source.swipe))dropAhead();
        if(active)prepareNext(active);
        for(const [root,c] of controls)if(!root.isConnected || !c.bar.isConnected){controls.delete(root);clearBadges(c);c.bar.remove();}
        for(const node of page.querySelectorAll(replySelector)){
            const floor=Number(node.getAttribute('mesid'));
            const control=controls.get(node);
            if(control && control.floor!==floor){
                if(active?.control===control)stop();
                clearBadges(control);control.bar.remove();controls.delete(node);
            }
            if(!controls.has(node) && latestMessage(floor)?.is_user===false && node.querySelector('.mes_text'))addControl(node,floor);
        }
        for(const c of controls.values())syncBadges(c,latestMessage(c.floor));
        queueFinishedStory();
    }
    function schedule(){if(!frame)frame=view.requestAnimationFrame(sync);}
    const observer=new view.MutationObserver(changes=>{
        let changed=false;
        for(const mutation of changes){
            const target=mutation.target;
            if(panel.contains(target) || target.closest?.('.aistudio-story-tts,.tas-sentence-debug'))continue;
            const nodes=[...mutation.addedNodes,...mutation.removedNodes];
            if(nodes.length && nodes.every(n=>n.matches?.('.tas-sentence-debug')))continue;
            if(target.closest?.('.mes_text')){
                const control=controls.get(target.closest(replySelector));
                if(control)delete control.debugRaw;
            }
            changed=true;
        }
        if(changed)schedule();
    });
    observer.observe(page.body,{childList:true,subtree:true,attributes:true,attributeFilter:['mesid']});
    function gesture(e){
        if(!e.isTrusted || (e.type==='keydown' && !['ArrowDown','ArrowUp','PageDown','PageUp',' ','End','Home'].includes(e.key)))return;
        gestureUntil=Date.now()+1100;
    }
    function onScroll(e){
        if(!active?.follow || Date.now()>gestureUntil)return;
        const scrollRoot=e.target;
        clearTimeout(scrollTimer);
        scrollTimer=setTimeout(()=>{
            const s=active;if(!s?.follow)return;
            for(const c of controls.values()){
                if(scrollRoot!==page && !scrollRoot.contains?.(c.root) && scrollRoot!==c.root)continue;
                const rect=c.root.getBoundingClientRect(), y=linePosition(c);
                if(rect.top>y || rect.bottom<y)continue;
                const pieces=c===s.control?s.source.pieces:storyPieces(c.root,latestMessage(c.floor)?.mes || '');
                const a=atLine(c,pieces);
                if(a<0)return;
                if(c!==s.control){void start(c,true,a);return;}
                if(s.target!==a && !s.played.has(a))playAnchor(s,a).catch(err=>{if(active===s)stop(err.message);});
                return;
            }
        },150);
    }
    const gestures=['wheel','touchmove','pointerdown','keydown'];
    for(const type of gestures)page.addEventListener(type,gesture,{capture:true,passive:true});
    page.addEventListener('scroll',onScroll,true);
    const ctx=getContext();
    function listen(type,fn){if(type){ctx.eventSource.on(type,fn);subscriptions.push([type,fn]);}}
    const events=ctx.eventTypes || ctx.event_types || {};
    const meetingAudio=panel.ownerDocument.createElement('audio');
    const room=panel.ownerDocument.defaultView;
    const lookupDebug=makeReadingDebugLookup({chatId,latestMessage,meetingProgressKey});
    let debugPopup;
    const detachDebug=attachReadingDebugBridge(room,ctx.eventSource,lookupDebug,data=>{
        if(!ctx.Popup)return;
        debugPopup?.complete(null);
        const host=page.createElement('section'), popup=new ctx.Popup(host,ctx.POPUP_TYPE?.DISPLAY||4,'',{wide:true,leftAlign:true});
        debugPopup=popup;
        void popup.show().finally(()=>{if(debugPopup===popup)debugPopup=undefined;});
        mountSentenceInspection(host,(detail,requestId)=>lookupDebug({...data,detail,requestId}));
    });
    function debugChanged(){if(!readRawDebugEnabled())debugPopup?.complete(null);schedule();}
    page.addEventListener('tas-raw-debug-change',debugChanged);
    const disposeStoryReading=attachStoryReadingBridge({panel,eventSource:ctx.eventSource,latestMessage,
        line:()=>configPanel.config().line,active:()=>active,start,stop,playAnchor,audio});
    const liveModes=()=>configPanel.config().extractor==='off' ? ['provided'] : ['provided','extract'];
    const liveStatus=(sessionId,state,details={})=>{
        const status={type:liveMeetingEvent+':status',sessionId,state,line:configPanel.config().line,...details};
        if(room!==room.parent) room.parent.postMessage(status,room.location.origin);
        void ctx.eventSource.emit(status.type,status);
    };
    async function meetingProgressKey(rows,archiveId) {
        return 'meeting-'+await readingHash([chatId(),archiveId,rows.map(r=>[r.speakerId||r.name,r.text])]);
    }
    let runMeetingAudio;
    live=liveMeetingPlayer({
        currentChat:chatId, onOpen(){stop();stopPreview();runMeetingAudio=readingRequestQueue(configPanel.config().concurrency);},modes:liveModes,onStatus:liveStatus,
        onError(error,id,roundId){
            diagnosticError('meeting',error);
            // Custom provider errors can include response text. Only send a
            // fixed local status to the host; details stay in the plugin panel.
            say('商议朗读：'+error.message);
            liveStatus(id,'round-error',{roundId,message:'请在语音插件设置中查看原因。'});
        },
        async restore(rows,processing,archiveId,whole){
            const record=await library.record((whole?'whole-':'')+await meetingProgressKey(rows,archiveId));
            return record?.nextAnchor;
        },
        async prepare(rows,signal,processing,roundId,sessionId,archiveId,profiles,whole){
            const cfg=configPanel.config(), selected=settings();
            if(whole && (selected.transport!=='comfy' || !cfg.roundWorkflow))throw new Error('请先启用 ComfyUI 工作流并导入整轮多人工作流。');
            if(whole)cfg.voxPerformance=usesVoxCPM(selected,{...cfg,forWholeRound:true});
            const planKey=await meetingProgressKey(rows,archiveId),archiveKey=(whole?'whole-':'')+planKey;
            const runtime={library,settings:selected,cfg,key:key(selected),signal,getContext,secret:configPanel.secret,archiveKey:planKey,profiles,runAudio:runMeetingAudio,
                onExtract:(matched,total)=>liveStatus(sessionId,'extracting',{roundId,message:'正在分析本轮发言，已匹配档案 '+matched+' / '+total+'。'})};
            const plan=await traceDiagnostic('meeting.prepare',()=>prepareMeetingRound(rows,runtime,rememberPeople,processing),{items:rows.length,mode:processing});
            if(whole)return {groups:plan.groups,wholeClip:()=>runtime.runAudio(()=>wholeMeetingClip(plan,runtime),signal),archiveKey};
            return {...plan,archiveKey};
        },
        prefetch:prefetchMeetingAudio,
        async speak({queue,groups,archiveKey,wholeClip},anchor,signal,onPlaying,previousSpeech,preparedClip){
            const group=groups[anchor];
            await library.saveRecord(archiveKey,{nextAnchor:anchor});
            signal.throwIfAborted();
            async function play(clip,firstSpeaker,lastSpeaker,notify){
                await waitForSpeechTurn(previousSpeech,firstSpeaker,signal,configPanel.config().speakerPauseMs);
                await traceDiagnostic('meeting.play',()=>playMeetingClip(meetingAudio,clip,signal,notify));
                previousSpeech.speaker=lastSpeaker;
                previousSpeech.endedAt=performance.now();
            }
            if(wholeClip){
                const spoken=groups.filter(g=>g.length);
                await play(preparedClip,spoken[0][0].row.turnSpeaker,spoken.at(-1).at(-1).row.turnSpeaker,onPlaying);
                signal.throwIfAborted();await library.saveRecord(archiveKey,{nextAnchor:groups.length});return;
            }
            for(const [i,chunk] of group.entries()){
                const clip=i===0?preparedClip:await queue.get(chunk.index,chunk.row);
                signal.throwIfAborted();
                say('商议朗读 · '+chunk.row.speaker);
                await play(clip,chunk.row.turnSpeaker,chunk.row.turnSpeaker,i===0?onPlaying:undefined);
                queue.release(chunk.index);
            }
            signal.throwIfAborted();
            await library.saveRecord(archiveKey,{nextAnchor:anchor+1});
        }
    });
    function receiveLive(data){
        if(data?.phase==='probe' && typeof data.sessionId==='string' && data.sessionId.length<=200){
            const cfg=configPanel.config();
            const ready=cfg.liveMeeting==='on' && chatId();
            diagnosticEvent('meeting.probe',ready?'ok':'unavailable');
            liveStatus(data.sessionId,ready?'ready':'unavailable',{processingModes:liveModes(),resume:true,actorPath:cfg.actorPath,wholeRound:settings().transport==='comfy' && !!cfg.roundWorkflow});
            return;
        }
        if(configPanel.config().liveMeeting!=='on'){live?.close();return;}
        return live.receive(data);
    }
    function hostMeeting(e){
        if(e.source!==room.parent || e.source===room || e.origin!==room.location.origin || e.data?.type!==liveMeetingEvent)return;
        void receiveLive(e.data);
    }
    room.addEventListener('message',hostMeeting);
    listen(liveMeetingEvent,data=>{void receiveLive(data);});
    listen(events.MESSAGE_SENT,()=>live.close());
    // Final chat events below are exported by SillyTavern.
    listen(events.GENERATION_STARTED,(type,_params,dryRun)=>{
        clearGeneration();
        generation=!dryRun && type!=='impersonate' && configPanel.config().autoStory==='on' && chatId()
            ? {chat:chatId(),ended:false} : null;
    });
    listen(events.GENERATION_STOPPED,clearGeneration);
    listen(events.GENERATION_ENDED,()=>{if(generation)generation.ended=true;schedule();});
    listen(events.MESSAGE_RECEIVED,floor=>{
        if(generation && Number.isSafeInteger(floor) && floor>=0)generation.floor=floor;
        schedule();
    });
    listen(events.CHARACTER_MESSAGE_RENDERED,floor=>{
        if(generation && Number.isSafeInteger(floor) && floor>=0)generation.rendered=floor;
        schedule();
    });
    listen(events.CHAT_CHANGED,()=>{clearGeneration();stop();autoBar?.remove();autoBar=null;stopPreview();readerPopup?.complete(null);configPanel.reload();refreshProfiles(true);schedule();});
    for(const ev of ['MESSAGE_SENT','MESSAGE_UPDATED','MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_SWIPE_DELETED'])
        listen(events[ev],schedule);
    sync();
    return {stop,...profileFields,guide:design.guide,editProfile(p){profileFields.editProfile(p);design.editProfile(p);},
        builtinWorkflowSettings:connection=>builtinWorkflowSettings(settings(),connection,workflows),
        diagnosticSettings:()=>({config:configPanel.config(),audioStorage:library.storageKind()}),
        previewText:raw=>publishedStory(raw).map(p=>p.text).join('\n'),binding:bindVoice,connectionChanged:()=>{configPanel.reload();workflowEditor.reload();},
        voiceBindingStatus:profile=>roleVoiceStatus(profile,settings(),configPanel.config()),
        preview:args=>{
            const cfg=configPanel.config();
            const profile=dedicatedVoice(args.profile,args.settings,cfg) || defaultReadingVoice(args.settings,cfg);
            return renderSpeech({text:args.text,tone:args.instructions},profile,args.settings,cfg,args.key,args.signal);
        },
        dispose(){clearGeneration();stop();design.dispose();readerPopup?.complete(null);observer.disconnect();view.cancelAnimationFrame(frame);
            autoBar?.remove();
            room.removeEventListener('message',hostMeeting);
            detachDebug();debugPopup?.complete(null);page.removeEventListener('tas-raw-debug-change',debugChanged);
            disposeStoryReading();
            subscriptions.forEach(([type,fn])=>ctx.eventSource.removeListener(type,fn));
            for(const type of gestures)page.removeEventListener(type,gesture,true);
            page.removeEventListener('scroll',onScroll,true);
            for(const c of controls.values()){clearBadges(c);c.bar.remove();}controls.clear();configPanel.dispose();style.remove();}
    };
}
