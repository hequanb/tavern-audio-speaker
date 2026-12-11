// Detailed opt-in local journal. The diagnostic ZIP has a separate, metadata-only store.
let rawDebugLive;
const recordedDebugErrors=new WeakSet();
export function readRawDebugEnabled(){return Boolean(rawDebugLive?.enabled);}
export function rawDebugStoryScope(identity){return JSON.stringify(['story',identity]);}
export function rawDebugMeetingScope(archiveKey){return JSON.stringify(['meeting',archiveKey]);}

function debugClean(value, secrets=[], omitted=[]) {
    const scrub=s=>{
        for(const item of omitted)if(item && s.length>=item.length)s=s.replaceAll(item,'[audio omitted]');
        for(const token of secrets)if(token)s=s.replaceAll(token,'[redacted]');
        return s.replace(/(Bearer\s+)[\w.~+/=-]+/gi,'$1[redacted]')
            .replace(/("(?:api[-_]?key|authorization|password|secret|access_token)"\s*:\s*")[^"]*"/gi,'$1[redacted]"')
            .replace(/("(?:reference_?audio|audio|b64_json|base64)"\s*:\s*")[A-Za-z0-9+/=]{64,}"/gi,'$1[audio omitted]"')
            .replace(/(data:audio\/[^;,\s]+;base64,)[A-Za-z0-9+/=\s]+/gi,'[audio omitted]')
            .replace(/([?&](?:key|api_key|token|access_token|signature)=)[^&\s"']+/gi,'$1[redacted]');
    };
    const visit=v=>{
        if(typeof v==='string')return scrub(v);
        if(v instanceof Blob || v instanceof ArrayBuffer || ArrayBuffer.isView(v))return '[binary omitted]';
        if(Array.isArray(v))return v.map(visit);
        if(v && typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,
            /password|authorization|api[-_]?key|secret|access[-_]?token|cookie/i.test(k)?'[redacted]':
            /^(?:reference_?audio|audio|base64|b64_json)$/i.test(k) && typeof x==='string' &&
                (/^[A-Za-z0-9+/=]{64,}$/.test(x)||/^data:audio\//i.test(x))?'[audio omitted]':visit(x)]));
        return v;
    };
    return visit(value);
}

// Error details can echo submitted values under arbitrary service-specific fields.
// Keep the reference and token redactions for the entire request, including errors.
function rawRequestRedactor(){
    const secrets=new Set(), audio=new Set();
    const omitAudio=value=>{if(typeof value==='string' && value)audio.add(value);};
    function clean(value,keys=[],samples=[]){
        for(const key of keys)if(key)secrets.add(key);
        for(const sample of samples)omitAudio(sample);
        return debugClean(value,secrets,audio);
    }
    return {clean,omitAudio};
}

function rawDebugDb(view){
    return new Promise((resolve,reject)=>{
        const req=view.indexedDB.open('tavern-audio-speaker-raw-debug',1);
        req.onupgradeneeded=()=>{
            const db=req.result;
            const ops=db.createObjectStore('requests',{keyPath:'id',autoIncrement:true});
            ops.createIndex('error','error');
            ops.createIndex('anchors','anchors',{multiEntry:true});
            db.createObjectStore('events',{keyPath:'seq',autoIncrement:true}).createIndex('op','op');
        };
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
    });
}
export function createRawJournal(view,changed=()=>{}){
    let dbPromise,closed=false,epoch=0,captureCycle=0,enabled=false,error='';
    try{enabled=view.localStorage.getItem('tavern-audio-speaker.rawDebug')==='on';}catch{}
    function db(){return dbPromise??=rawDebugDb(view).catch(e=>{dbPromise=null;throw e;});}
    async function txn(stores,mode,apply){
        const handle=await db();
        if(closed)return;
        return new Promise((resolve,reject)=>{
            const tx=handle.transaction(stores,mode);
            let result;tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error||new Error('IDB transaction aborted'));
            apply(tx,v=>{result=v;});
        });
    }
    function fail(e){error=String(e?.message||e);changed();}
    function enable(on){if(enabled && !on)captureCycle++;enabled=Boolean(on);try{view.localStorage.setItem('tavern-audio-speaker.rawDebug',on?'on':'off');}catch{}changed();}
    function begin(stage,scope,anchors=[],meta){
        if(!enabled||closed)return;
        const frozen=epoch,cycle=captureCycle;
        const row={stage,time:Date.now(),error:0,anchors:[...new Set(anchors.filter(Number.isInteger))].map(i=>JSON.stringify([scope,i])),state:'start'};
        const id=txn(['requests'],'readwrite',(tx,out)=>{
            if(epoch!==frozen || closed)return;
            const req=tx.objectStore('requests').add(row);req.onsuccess=()=>out(req.result);
        }).catch(fail);
        const redactor=rawRequestRedactor();
        function add(type,value,isError=false,secrets=[],omit=[]){
            if(!enabled || epoch!==frozen || cycle!==captureCycle || closed)return;
            const event={type,time:Date.now(),data:redactor.clean(value,secrets,omit)};
            return id.then(op=>{
                if(!op || epoch!==frozen || closed)return;
                return txn(['requests','events'],'readwrite',tx=>{
                    if(epoch!==frozen || closed)return;
                    const ops=tx.objectStore('requests'),found=ops.get(op);
                    found.onsuccess=()=>{if(!found.result)return;
                        const meta=found.result;
                        if(type==='lines')meta.lines=event.data;
                        else {
                            tx.objectStore('events').add({...event,op});
                            if(isError)meta.error=1;
                            meta.state=type;
                        }
                        ops.put(meta);
                    };
                });
            }).then(changed).catch(fail);
        }
        if(meta!==undefined)add('source',meta);
        return {id,add,omitAudio:redactor.omitAudio};
    }
    function list(limit=20,errors=false,anchor,skip=0){
        return txn(['requests'],'readonly',(tx,out)=>{
            const rows=[],ops=tx.objectStore('requests');
            const cursor=anchor!==undefined?ops.index('anchors').openCursor(anchor,'prev'):
                errors?ops.index('error').openCursor(1,'prev'):ops.openCursor(null,'prev');
            let jumped=false;
            cursor.onsuccess=()=>{const c=cursor.result;
                if(c && skip>0 && !jumped){jumped=true;c.advance(skip);return;}
                if(!c || rows.length>=limit){out(rows);return;}
                const {anchors,lines,...summary}=c.value;rows.push(anchor===undefined?summary:{...summary,lines});c.continue();};
        });
    }
    function request(id){return txn(['requests'],'readonly',(tx,out)=>{
        const req=tx.objectStore('requests').get(id);req.onsuccess=()=>out(req.result);
    });}
    function events(id){return txn(['events'],'readonly',(tx,out)=>{
        const req=tx.objectStore('events').index('op').getAll(id);req.onsuccess=()=>out(req.result);
    });}
    async function clear(){epoch++;await txn(['events','requests'],'readwrite',tx=>{
        tx.objectStore('events').clear();tx.objectStore('requests').clear();
    });error='';changed();}
    return {begin,list,request,events,clear,enable,get enabled(){return enabled;},get error(){return error;},
        close(){closed=true;epoch++;dbPromise?.then(d=>d.close()).catch(()=>{});}};
}
export function beginRawDebug(stage,scope,anchors,meta){return rawDebugLive?.begin(stage,scope,anchors,meta);}
export function rawDebugError(op,e){
    if(!op)return;
    if(e && typeof e==='object')recordedDebugErrors.add(e);
    op.add('error',{name:e?.name,message:String(e?.message??e),stack:e?.stack},true);
}
export function rawDebugIncident(stage,e){
    if(!rawDebugLive?.enabled || (e && typeof e==='object' && recordedDebugErrors.has(e)))return;
    rawDebugError(beginRawDebug(stage),e);
}
export function debugAnchors(row){
    const [first,last]=row?.narrationSpan||[];
    if(Number.isSafeInteger(first) && first>=0 && Number.isSafeInteger(last) && last>=first)
        return Array.from({length:last-first+1},(_,i)=>first+i);
    return [row?.anchor].filter(Number.isInteger);
}
export function speechDebugSource(segment,profile,scope){
    if(!rawDebugLive?.enabled)return;
    return {scope,anchors:debugAnchors(segment),anchor:segment.anchor,speaker:segment.speaker??profile?.name,
        text:segment.text,sourceText:segment.sourceText??segment.text,
        ...(segment.narrationSources && {narrationSources:segment.narrationSources}),
        language:segment.language||profile?.language,tone:segment.tone,offset:segment.offset,
        voice:profile?.voice,reference:profile?.referenceName};
}
export async function rawHttpDebugError(op,response,secrets){
    if(!op)return;
    const type=response.headers.get('content-type')||'';
    if(!/^text\/|json/i.test(type)){op.add('HTTP '+response.status,{status:response.status},true);return;}
    try{op.add('HTTP '+response.status,await response.clone().text(),true,secrets);}catch{}
}
export function rawDebugCache(scope,rows){
    if(!rawDebugLive?.enabled)return;
    const op=beginRawDebug('cache.hit',scope,rows.flatMap(debugAnchors));
    const lines=rows.map(r=>speechDebugSource(r,null,scope));
    op?.add('cache.hit',lines);op?.add('lines',lines);
}
export async function queryRawDebug(scope,anchor,{detail=false,requestId}={}){
    const journal=rawDebugLive;
    const unavailable={enabled:false,lines:[],records:[],selectedRequestId:null};
    if(!journal?.enabled || typeof scope!=='string' || !Number.isSafeInteger(anchor) || anchor<0)return unavailable;
    const anchorKey=JSON.stringify([scope,anchor]);
    const list=await journal.list(50,false,anchorKey) || [];
    const wanted=requestId===undefined?list[0]?.id:requestId;
    let selected;
    if(detail && Number.isSafeInteger(wanted) && wanted>0){
        selected=list.find(r=>r.id===wanted);
        if(!selected && requestId!==undefined){
            const previous=await journal.request(wanted);
            if(previous?.anchors.includes(anchorKey)){
                const {anchors,...older}=previous;
                list.push(older);selected=older;
            }
        }
    }
    const lines=[],records=[];
    for(const {lines:projection,...row} of list){
        for(const {narrationSources,...line} of projection||[]){
            if(!line.anchors?.includes(anchor) && line.anchor!==anchor)continue;
            const paragraph=narrationSources?.[anchor-line.anchors?.[0]];
            lines.push({...line,sourceText:line.sourceText??line.text,...paragraph,requestId:row.id,state:row.state,stage:row.stage});
        }
        if(selected?.id===row.id)row.events=await journal.events(row.id);
        records.push(row);
    }
    return journal===rawDebugLive && journal.enabled?{enabled:true,lines,records,selectedRequestId:selected?.id??null}:unavailable;
}

export function mountRawDebug(panel){
    const doc=panel.ownerDocument, view=doc.defaultView;
    const box=doc.createElement('section');
    box.innerHTML='<label><input type="checkbox" data-on> 开启原始请求日志</label><p>开启后保存到此浏览器，含剧情和角色资料。关闭停止追加。清空会删除全部记录。</p>'+
        '<label>最近请求次数 <input type="number" data-limit min="1" max="200" value="20"></label> <button type="button" data-clear>清空全部日志</button> '+
        '<button type="button" data-older>查看更早记录</button> <button type="button" data-resume hidden>回到最新</button> <span data-page></span><p data-err role="status"></p>'+
        '<h4>错误日志</h4><div data-errors></div><h4>全部日志（含错误）</h4><div data-all></div>';
    panel.append(box);
    const get=k=>box.querySelector('[data-'+k+']'), err=get('err');
    const areas=[get('errors'),get('all')];
    for(const a of areas)a.style.cssText='max-height:22rem;overflow:auto;overscroll-behavior:contain';
    let timer,rev=0,skip=0,closed=false,visible=false,paused=false,pending=false;
    const viewLimit=()=>Math.max(1,Math.min(200,Math.floor(Number(get('limit').value)||20)));
    function update(){if(closed || !visible)return;if(paused||skip){pending=true;get('resume').hidden=false;return;}if(!timer)timer=view.setTimeout(()=>{timer=null;refresh().catch(e=>{err.textContent=String(e);});},100);}
    const journal=createRawJournal(view,update);rawDebugLive=journal;
    const toggle=get('on');toggle.checked=journal.enabled;
    function latest(){skip=0;paused=false;pending=false;get('resume').hidden=true;areas.forEach(a=>{a.scrollTop=0;});update();}
    get('resume').onclick=latest;
    get('older').onclick=()=>{skip+=viewLimit();paused=false;areas.forEach(a=>{a.scrollTop=0;});get('resume').hidden=false;refresh().catch(e=>{err.textContent=String(e);});};
    for(const a of areas)a.onscroll=()=>{
        paused=areas.some(e=>e.scrollTop>6);
        get('resume').hidden=!paused&&!skip;
        if(!paused && pending){pending=false;update();}
    };
    const notify=()=>doc.dispatchEvent(new view.Event('tas-raw-debug-change'));
    toggle.onchange=()=>{journal.enable(toggle.checked);notify();};
    get('limit').onchange=latest;
    get('clear').onclick=async()=>{try{await journal.clear();rev++;areas.forEach(a=>a.replaceChildren());latest();}catch(e){err.textContent=String(e);}};
    function show(row,item){
        const details=item || doc.createElement('details');
        if(!item){details.dataset.id=String(row.id);details.append(doc.createElement('summary'),doc.createElement('pre'));
            details.lastChild.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere';
            details.ontoggle=()=>{if(details.open)load();else details.lastChild.textContent='';};}
        details.firstChild.textContent='#'+row.id+' · '+new Date(row.time).toLocaleTimeString()+' · '+row.stage+' · '+row.state;
        async function load(){const marker=(details._version||0)+1;details._version=marker;
            try{const events=await journal.events(row.id);if(visible && details.isConnected && details.open && marker===details._version)details.lastChild.textContent=(events||[]).map(e=>e.type+'\n'+(typeof e.data==='string'?e.data:JSON.stringify(e.data,null,2))).join('\n\n');}
            catch(e){err.textContent=String(e);}}
        if(details.open && details.dataset.state!==row.state)load();
        details.dataset.state=row.state;return details;
    }
    async function refresh(){
        const current=++rev;
        const limit=viewLimit();get('limit').value=String(limit);
        const lists=await Promise.all([journal.list(limit+1,true,undefined,skip),journal.list(limit+1,false,undefined,skip)]);
        if(closed || current!==rev || paused)return;
        err.textContent=journal.error;
        get('older').disabled=lists.every(rows=>rows.length<=limit);
        get('page').textContent=skip?'第 '+(1+Math.floor(skip/limit))+' 页':'';
        lists.forEach((list,i)=>{const rows=list.slice(0,limit);const area=areas[i],existing=new Map([...area.querySelectorAll('details')].map(d=>[d.dataset.id,d]));
            const nodes=rows.map(r=>show(r,existing.get(String(r.id))));
            // Preserve open disclosures and selection as unrelated requests arrive.
            if(!nodes.length){area.textContent='暂无记录';return;}
            for(const child of [...area.childNodes])if(!nodes.includes(child))child.remove();
            nodes.forEach((node,j)=>{if(area.children[j]!==node)area.insertBefore(node,area.children[j]||null);});
        });
    }
    function setVisible(next){
        if(visible===next)return;
        visible=next;rev++;view.clearTimeout(timer);timer=null;
        if(visible){latest();return;}
        for(const area of areas)area.replaceChildren();
    }
    notify();
    return {setVisible,close(){setVisible(false);closed=true;journal.close();if(rawDebugLive===journal)rawDebugLive=undefined;box.remove();}};
}
