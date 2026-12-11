import { rawDebugIncident } from './raw-debug.js';
import { createStoredZip } from './stored-zip.js';

// Only fixed labels and numeric counters cross the diagnostic boundary.
const diagnosticLimit = 300;
const diagnosticStages = new Set(('plugin preset models llm.host llm.http speech.api speech.template voice.design '+
    'comfy.speech comfy.batch comfy.round comfy.design comfy.upload comfy.submit comfy.history comfy.output '+
    'story meeting meeting.probe meeting.prepare meeting.play play storage cache').split(' '));
const diagnosticStates = new Set(['start','ok','error','cancel','fallback','hit','unavailable','partial']);
const diagnosticReasons = new Set(['auth','forbidden','not-found','throttled','server','http','timeout','abort',
    'permission','quota','network','format','workflow','audio','configuration','unknown']);
const diagnosticCauses=new Set(['missing-node','invalid-reference','invalid-input','out-of-memory','node-execution']);
const diagnosticModes=new Set(['all','follow','stored','provided','extract','whole']);

function safeDiagnostic(row) {
    if (!row || !diagnosticStages.has(row.stage) || !diagnosticStates.has(row.state) ||
        !Number.isSafeInteger(row.time) || !Number.isSafeInteger(row.seq) ||
        typeof row.run !== 'string' || !/^[a-f0-9-]{36}$/i.test(row.run)) return null;
    const result = {time:row.time, run:row.run, seq:row.seq, stage:row.stage, state:row.state};
    for (const key of ['op','ms','items','status']) {
        if (Number.isSafeInteger(row[key]) && row[key]>=0) result[key]=row[key];
    }
    if (diagnosticReasons.has(row.reason)) result.reason=row.reason;
    if (diagnosticCauses.has(row.cause)) result.cause=row.cause;
    if (diagnosticModes.has(row.mode)) result.mode=row.mode;
    return result;
}

function diagnosticFailure(error) {
    const message=String(error?.message || '');
    const status=Number(/\bHTTP\s+(\d{3})\b/i.exec(message)?.[1]);
    const cause=diagnosticCauses.has(error?.diagnosticCause)?{cause:error.diagnosticCause}:{};
    if (status>=100 && status<=599) return {status,...cause,reason:({401:'auth',403:'forbidden',404:'not-found',429:'throttled'})[status] || (status>=500?'server':'http')};
    if (cause.cause) return {reason:'workflow',...cause};
    const named={AbortError:'abort',TimeoutError:'timeout',NotAllowedError:'permission',SecurityError:'permission',
        QuotaExceededError:'quota',SyntaxError:'format',NetworkError:'network',NotSupportedError:'audio'};
    const reason=Object.hasOwn(named,error?.name) && named[error.name];
    if (reason) return {reason};
    if (error==='timeout' || /超时/i.test(message)) return {reason:'timeout'};
    if (/连不上|failed to fetch|networkerror|load failed/i.test(message)) return {reason:'network'};
    if (/工作流|节点/.test(message)) return {reason:'workflow'};
    if (/音频|WAV|解码/.test(message)) return {reason:'audio'};
    if (/JSON|格式|解析/.test(message)) return {reason:'format'};
    if (/配置|请先|设定|绑定/.test(message)) return {reason:'configuration'};
    return {reason:'unknown'};
}

export function createDiagnosticJournal(view) {
    const bytes=globalThis.crypto.getRandomValues(new Uint8Array(16));
    const hex=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    const run=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    let seq=0, db, closed=false;
    const memory=[];
    function write(row) {
        if (!db) return;
        try {
            const tx=db.transaction('events','readwrite'), store=tx.objectStore('events'), add=store.add(row);
            add.onsuccess=()=>{if (add.result>diagnosticLimit) store.delete(add.result-diagnosticLimit);};
            tx.onabort=()=>{db?.close();db=null;};
        } catch { db?.close();db=null; }
    }
    const ready=new Promise(resolve=>{
        try {
            const request=view.indexedDB.open('tavern-tts-diagnostics-v1',1);
            request.onupgradeneeded=()=>request.result.createObjectStore('events',{autoIncrement:true});
            request.onsuccess=()=>{
                if (closed) request.result.close();
                else { db=request.result;db.onversionchange=()=>{db?.close();db=null;};memory.forEach(write); }
                resolve();
            };
            request.onblocked=request.onerror=()=>resolve();
        } catch { resolve(); }
    });
    function log(stage,state,details={}) {
        const row=safeDiagnostic({...details,stage,state,time:Date.now(),run,seq:++seq});
        if (!row || closed) return;
        memory.push(row);
        if (memory.length>diagnosticLimit) memory.shift();
        write(row);
        return row.seq;
    }
    async function snapshot() {
        const read=ready.then(()=>new Promise(resolve=>{
            if (!db) return resolve(null);
            const req=db.transaction('events').objectStore('events').getAll();
            req.onsuccess=()=>resolve(req.result);
            req.onerror=()=>resolve(null);
        })).catch(()=>null);
        let timer;
        const saved=await Promise.race([read,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1000);})]);
        clearTimeout(timer);
        const rows=new Map();
        for (const entry of [...(saved || []),...memory]) {
            const safe=safeDiagnostic(entry);
            if (safe) rows.set(safe.run+'/'+safe.seq,safe);
        }
        const events=[...rows.values()].sort((a,b)=>a.time-b.time || (a.run===b.run?a.seq-b.seq:0)).slice(-diagnosticLimit);
        return {storage:saved?'browser':'session-memory',events};
    }
    return {log,snapshot,close(){closed=true;db?.close();db=null;}};
}

let activeDiagnostics;
export function useDiagnostics(journal) {activeDiagnostics=journal;}
export function diagnosticEvent(stage,state,details) {return activeDiagnostics?.log(stage,state,details);}
export function diagnosticError(stage,error) {
    rawDebugIncident(stage,error);
    const fields=diagnosticFailure(error);
    diagnosticEvent(stage,fields.reason==='abort'?'cancel':'error',fields);
}
export async function traceDiagnostic(stage,action,details) {
    const journal=activeDiagnostics;
    if (!journal) return action();
    const op=journal.log(stage,'start',details), start=performance.now();
    try {
        const result=await action();
        const failed=stage==='comfy.batch' && Array.isArray(result)?result.filter(row=>row.status==='rejected').length:0;
        journal.log(stage,failed?'partial':'ok',{op,ms:Math.round(performance.now()-start),...(failed && {items:failed})});
        return result;
    } catch (error) {
        if(['play','meeting.play','meeting.prepare','models'].includes(stage))rawDebugIncident(stage,error);
        const fields=diagnosticFailure(error);
        journal.log(stage,fields.reason==='abort'?'cancel':'error',{op,ms:Math.round(performance.now()-start),...fields});
        throw error;
    }
}

export async function diagnosticArchive(journal,version,settings,cfg={},audioStorage) {
    const {events,storage}=await journal.snapshot();
    const report={schema:1,pluginVersion:typeof version==='string' && /^\d+\.\d+\.\d+$/.test(version)?version:null,exportedAt:new Date().toISOString(),storage,
        transport:settings.transport==='comfy'?'comfy':'speech',
        extractor:['http','off'].includes(cfg.extractor)?cfg.extractor:null,
        liveMeeting:cfg.liveMeeting==='on',audioStorage:['directory','site','site-fallback'].includes(audioStorage)?audioStorage:null,
        workflows:Object.fromEntries(['speechWorkflow','designWorkflow','roundWorkflow'].map(k=>[k,Boolean(cfg[k]?.graph && cfg[k]?.output)])),
        customSpeechTemplate:Boolean(cfg.template),events:events.length,errors:events.filter(e=>e.state==='error').length};
    for (const k of ['concurrency','maxChars','storyTextChars','storyPauseMs','speakerPauseMs']) {
        if (Number.isSafeInteger(cfg[k]) && cfg[k]>=0) report[k]=cfg[k];
    }
    const guide='Tavern-Audio-Speaker诊断包\nreport.json 是导出时的配置摘要。events.jsonl 每行一条事件，time 是 Unix 毫秒时间。\n'+
        '按 run 与 seq 阅读同一次打开的记录，完成或失败事件的 op 指向对应的开始事件。ms 是耗时，status 是 HTTP 状态码。\n'+
        'llm 表示文本提取，comfy.submit 表示提交工作流，comfy.history 表示查询任务，comfy.output 表示读取音频。\n'+
        '保留最近 300 条。反馈时可另附出现问题的时间、点击的按钮和预期结果。\n';
    return createStoredZip([['README.txt',guide],['report.json',JSON.stringify(report,null,2)],['events.jsonl',events.map(e=>JSON.stringify(e)+'\n').join('')]]);
}
