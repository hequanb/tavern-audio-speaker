import { rawDebugStoryScope, rawDebugMeetingScope, queryRawDebug, readRawDebugEnabled } from './raw-debug.js';

export async function storyLayoutDebugScope(source){
    // The bridge may display a subset of the host paragraphs. Its ordinal anchors
    // only apply to that exact revision and layout.
    const layout=await readingHash([source.raw,source.pieces.map(p=>[p.name||'',p.text])]);
    return rawDebugStoryScope([source.identity,layout]);
}

function makeReadingDebugLookup({chatId,latestMessage,meetingProgressKey}){
    const empty=()=>({enabled:readRawDebugEnabled(),lines:[],records:[],selectedRequestId:null});
    return async data=>{
        if(data.phase==='debug-enabled'||!readRawDebugEnabled())return empty();
        if(!Number.isSafeInteger(data.anchor)||data.anchor<0)return empty();
        const chat=chatId();
        if(!chat)return empty();
        const options={detail:data.detail===true,requestId:data.requestId};
        let scope;
        if(data.type===storyReadingEvent){
            if(!Number.isSafeInteger(data.floor)||data.floor<0)return empty();
            const msg=latestMessage(data.floor);
            if(!msg?.mes||msg.is_user||msg.is_system)return empty();
            const body=publishedStory(msg.mes);
            const indices=nativeAnchorMap(data.rows,body,data.formats);
            if(data.anchor>=indices.length)return empty();
            const source={raw:msg.mes,identity:storyMessageIdentity(chat,msg,data.floor),pieces:indices.map(i=>body[i])};
            scope=await storyLayoutDebugScope(source);
            let answer=await queryRawDebug(scope,data.anchor,options);
            if(!answer.records.length && indices.length<body.length){
                scope=await storyLayoutDebugScope({...source,pieces:body});
                answer=await queryRawDebug(scope,indices[data.anchor],options);
            }
            const current=latestMessage(data.floor);
            return chat===chatId() && current?.mes===source.raw &&
                JSON.stringify(storyMessageIdentity(chat,current,data.floor))===JSON.stringify(source.identity)?answer:empty();
        }
        if(data.type!==liveMeetingEvent || !Array.isArray(data.rows)||data.anchor>=data.rows.length)return empty();
        const id=data.archiveId||data.roundId;
        if(typeof id!=='string'||!id||id.length>200)return empty();
        const rows=data.rows.map(row=>meetingSpeechRow(row,'extract'));
        if(rows.some(r=>!r))return empty();
        scope=rawDebugMeetingScope(await meetingProgressKey(rows,id));
        const answer=await queryRawDebug(scope,data.anchor,options);
        return chat===chatId()?answer:empty();
    };
}

// Reply on the caller's one-use port; raw batch data never enters the general
// status bus. On bus-only hosts the plugin opens the local detail view itself.
function attachReadingDebugBridge(room,bus,lookup,showLocal){
    let closed=false;
    const types=[storyReadingEvent,liveMeetingEvent];
    const isDebug=d=>types.includes(d?.type)&&['debug','debug-enabled'].includes(d.phase);
    function fromWindow(e){
        if(e.source!==room.parent||e.source===room||e.origin!==room.location.origin)return;
        if(!isDebug(e.data)||!e.ports?.[0])return;
        const port=e.ports[0];
        Promise.resolve().then(()=>lookup(e.data)).then(answer=>{
            if(!closed)port.postMessage(answer);
        },error=>{if(!closed)port.postMessage({enabled:readRawDebugEnabled(),lines:[],records:[],error:String(error.message)});}).finally(()=>port.close());
    }
    function fromBus(d){
        if(!isDebug(d))return;
        const status={type:d.type+':status',state:'debug',message:'debug',id:d.id,sessionId:d.sessionId,
            roundId:d.roundId,anchor:d.anchor,debug:{enabled:readRawDebugEnabled()}};
        if(d.phase==='debug'&&status.debug.enabled)showLocal(d);
        void bus.emit(status.type,status);
    }
    room.addEventListener('message',fromWindow);
    for(const t of types)bus.on(t,fromBus);
    return ()=>{closed=true;room.removeEventListener('message',fromWindow);for(const t of types)bus.removeListener(t,fromBus);};
}

function mountSentenceInspection(host,read){
    const doc=host.ownerDocument;
    const note=doc.createElement('p');note.setAttribute('role','status');note.textContent='读取本句记录…';
    host.replaceChildren(note);
    const current=()=>note.parentElement===host && host.isConnected;
    async function show(){
        const r=await read(false);if(!current())return;
        note.textContent=r.error || (!r.enabled?'调试已关闭。':r.records.length?'':'本句没有可用的调试记录。');
        for(const item of r.lines||[]){
            const dl=doc.createElement('dl');dl.className='tas-debug-values';
            for(const [label,value] of [['说话人',item.speaker===''?'旁白':item.speaker],['语言',item.language],['原文',item.sourceText],['TTS 台词',item.ttsText],['当句语气',item.tone],['实际演绎指令',item.instructions],['音色',item.voice],['参考音',item.reference],['状态',item.state]]){
                const dt=doc.createElement('dt'),dd=doc.createElement('dd');dt.textContent=label;
                dd.textContent=value===undefined||value===null||value===''?'未记录':typeof value==='string'?value:JSON.stringify(value);
                dl.append(dt,dd);
            }
            host.append(dl);
        }
        if(!r.records.length)return;
        const details=doc.createElement('details'),summary=doc.createElement('summary'),pre=doc.createElement('pre');
        summary.textContent='查看原始请求与回复';
        const choose=doc.createElement('label'),picker=doc.createElement('select');
        choose.textContent='选择请求 ';choose.append(picker);
        for(const record of r.records){
            const item=doc.createElement('option');item.value=String(record.id);
            item.textContent='#'+record.id+' · '+record.stage+' · '+record.state;picker.append(item);
        }
        const older=doc.createElement('input');older.type='number';older.min='1';older.step='1';older.hidden=true;
        older.setAttribute('aria-label','更早的本句请求编号');older.placeholder='输入请求编号';
        if(r.records.length>=50){
            const item=doc.createElement('option');item.value='';item.textContent='按编号查更早的请求';picker.append(item);
        }
        details.append(summary,choose,older,pre);host.append(details);
        let rev=0;
        async function load(){
            const n=++rev;
            if(!details.open){pre.textContent='';return;}
            older.hidden=picker.value!=='';
            const id=picker.value?Number(picker.value):older.valueAsNumber;
            if(!Number.isSafeInteger(id)||id<1){pre.textContent='请填入日志中的请求编号。';return;}
            pre.textContent='读取中…';
            try{
                const full=await read(true,id);
                if(!current()||n!==rev||!details.open)return;
                const record=full.records.find(item=>item.id===full.selectedRequestId);
                pre.textContent=record?JSON.stringify(record,null,2):'本句没有该编号的记录，或日志已清空。';
            }catch(e){if(current()&&n===rev)pre.textContent=String(e.message);}
        }
        details.ontoggle=load;picker.onchange=load;older.onchange=load;
    }
    show().catch(e=>{if(current())note.textContent=String(e.message);});
}
