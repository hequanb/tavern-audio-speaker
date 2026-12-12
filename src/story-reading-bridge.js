const storyReadingEvent='aistudio-tts:story-reading:v1';

function nativeAnchorMap(rows,published,formats) {
    const compact=text=>text.normalize('NFKC').replace(/[\s*_\x60~]/gu,'');
    // The game renders list markers and quotation marks outside the visible text.
    // Only ignore a matching block prefix when aligning. Keep the published text for playback.
    function matches(piece,wanted,format){
        const {text,name}=piece;
        if(compact(text)===wanted)return true;
        if(name)return false;
        if(format==='ol')return compact(text.replace(/^\d{1,3}[.)]\s+/u,''))===wanted;
        if(format==='ul')return compact(text.replace(/^[-*+]\s+/u,''))===wanted;
        if(format==='quote')return compact(text.replace(/^>+\s*/u,''))===wanted;
        return false;
    }
    if(!Array.isArray(rows) || !rows.length || rows.some(text=>typeof text!=='string'))
        throw new Error('当前楼层还没有正文段落。');
    let cursor=0;
    return rows.map((text,index)=>{
        const wanted=compact(text);
        while(cursor<published.length && !matches(published[cursor],wanted,formats?.[index]))cursor++;
        if(!wanted || cursor===published.length)throw new Error('当前画面与酒馆正文尚未对齐，请在定稿后重试。');
        return cursor++;
    });
}

export function attachStoryReadingBridge({panel,eventSource,latestMessage,line,active,start,stop,playAnchor,audio}) {
    const doc=panel.ownerDocument,room=doc.defaultView;
    let session;
    function receive(data,reply){
        if(data?.type!==storyReadingEvent || typeof data.id!=='string' || !data.id || data.id.length>100)return;
        const status=fields=>reply({type:storyReadingEvent+':status',id:data.id,...fields});
        const notify=(message,anchor)=>status({message,anchor,line:line()});
        if(data.phase==='probe')return status({message:'ready',line:line(),startAtAnchor:true});
        if(data.phase==='open'){
            if(!Number.isSafeInteger(data.floor) || !['all','follow','stored'].includes(data.mode))return;
            const msg=latestMessage(data.floor);
            if(!msg?.mes || msg.is_user || msg.is_system)return notify('找不到当前存档的正文。');
            const published=publishedStory(msg.mes);
            let indices;
            try{indices=nativeAnchorMap(data.rows,published,data.formats);}catch(error){return notify(error.message);}
            if(!Number.isInteger(data.anchor) || indices[data.anchor]===undefined)return notify('找不到当前朗读段落。');
            // The host supplies the displayed boundaries. Synthesis still uses the
            // authoritative text from the current message, never the supplied copy.
            const snapshot=indices.map(index=>({...published[index],element:doc.createElement('span')}));
            const control={floor:data.floor,root:panel,external:true,raw:msg.mes,swipe:msg.swipe_id||0,
                snapshot,stop:{},resume:{},
                markParagraph(anchor,paragraphState){
                    if(data.paragraphMarks && snapshot[anchor])status({anchor,paragraphState});
                },
                status:{set textContent(message){
                    const reading=active();
                    notify(message,reading?.control===control?reading.currentAnchor ?? reading.target:-1);
                }}};
            session={id:data.id,control};
            return start(control,data.mode==='follow',data.mode==='stored'?0:data.anchor,false,data.mode==='stored');
        }
        if(session?.id!==data.id)return;
        const reading=active();
        if(data.phase==='close'){
            if(!reading || reading.control===session.control)stop('已停止。',data.switching===true);
            session=undefined;
            return;
        }
        if(reading?.control!==session.control)return;
        if(data.phase==='play')return audio.play().catch(error=>notify(error.message));
        if(data.phase==='read' && reading.follow && Number.isInteger(data.anchor) &&
            session.control.snapshot[data.anchor] && data.anchor!==reading.target && !reading.played.has(data.anchor))
            return playAnchor(reading,data.anchor).catch(error=>notify(error.message));
    }
    function fromWindow(event){
        if(event.source===room.parent && event.source!==room && event.origin===room.location.origin)
            return receive(event.data,data=>event.source.postMessage(data,event.origin));
    }
    const fromEvent=data=>receive(data,status=>eventSource.emit(status.type,status));
    room.addEventListener('message',fromWindow);
    eventSource.on(storyReadingEvent,fromEvent);
    return ()=>{
        session=undefined;
        room.removeEventListener('message',fromWindow);
        eventSource.removeListener(storyReadingEvent,fromEvent);
    };
}
