import { meetingProfiles } from './meeting-profiles.js';
// A host may deliver the same event using SillyTavern's public eventSource or
// postMessage to its own tavern frame. Neither path uses the main chat.
const liveMeetingEvent = 'aistudio-tts:live-meeting:v1';

// The native council keeps each utterance in a single text field. Hosts
// with structured output may pass language and tone separately instead.
export function meetingSpeechRow(row, processing = 'provided') {
    const name = typeof row?.speaker === 'string' ? row.speaker.trim() : '';
    if ((!name && processing !== 'extract') || typeof row?.text !== 'string' || !row.text.trim()) return null;
    const tag = /^\s*〔配音\|([A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*)\|([^|〔〕\r\n]{1,100})(?:\|(路人男声|路人女声|路人))?〕[ \t]*/u.exec(row.text);
    const text = tag ? row.text.slice(tag[0].length) : row.text;
    if (!text.trim()) return null;
    const field = (value, fallback, limit) =>
        ((typeof value === 'string' && value.trim()) || fallback || '').trim().slice(0, limit);
    const transientSpeaker = {'路人男声':'UNKNOWN|男声','路人女声':'UNKNOWN|女声','路人':'UNKNOWN'}[tag?.[3]];
    return {name, text,...(transientSpeaker && {transientSpeaker}),
        ...(typeof row.speakerId==='string' && row.speakerId.trim() && {speakerId:row.speakerId.trim().slice(0,128)}),
        language:field(row.language, tag?.[1], 32), tone:field(row.tone, tag?.[2], 100),
        ...(row.tts && {tts:{...(typeof row.tts.text==='string' && {text:row.tts.text.slice(0,text.length+1300)}),
            ...(typeof row.tts.instructions==='string' && {instructions:row.tts.instructions.slice(0,1000)})}})};
}

export function liveMeetingPlayer({currentChat, prepare, prefetch, speak, restore, onOpen, onError, onStatus, modes = () => ['provided','extract']}) {
    let session;
    const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 200;
    function close() {
        const previous = session;
        session = undefined;
        if (previous) {
            previous.controller.abort();
            for(const round of previous.rounds.values())round.controller.abort();
            onStatus?.(previous.id,'closed');
        }
    }
    function isCurrent(s) {
        return session === s && !s.controller.signal.aborted && s.chat === currentChat();
    }
    function prepareAudio(s,job) {
        if(job.audio)return job.audio;
        s.warming++;
        job.audio=job.round.plan.then(plan=>{
            job.round.controller.signal.throwIfAborted();
            if(isCurrent(s))return prefetch?.(plan,job.index,job.round.controller.signal);
        });
        // Playback reports failures in order, but either outcome frees a preparation slot.
        const finished=()=>{s.warming--;warmAudio(s);};
        job.audio.then(finished,finished);
        return job.audio;
    }
    function warmAudio(s) {
        if(!isCurrent(s))return;
        const rounds=new Set();
        for(const job of s.waiting){
            if(s.warming>=2)break;
            if(job.round.controller.signal.aborted)continue;
            rounds.add(job.round);
            if(rounds.size>2)break;
            prepareAudio(s,job);
        }
    }
    function receive(event) {
        const chat=currentChat();
        if (!event || !validId(event.sessionId) || !chat || (event.chatId!=null && event.chatId!==chat)) return;
        if (event.phase === 'open') {
            if (session?.id === event.sessionId && isCurrent(session)) return;
            close();
            onOpen();
            session = {id:event.sessionId, chat, rounds:new Map(), waiting:[], warming:0, previousSpeech:{},
                controller:new AbortController(), textTail:Promise.resolve(), tail:Promise.resolve()};
            return;
        }
        const s = session;
        if (!s || s.id !== event.sessionId || !isCurrent(s)) return;
        if (event.phase === 'close') { close(); return; }
        if (!validId(event.roundId)) return;
        if (event.phase === 'round') {
            if (s.rounds.has(event.roundId)) return;
            const processing = event.processing === undefined ? 'extract' : event.processing;
            if (!modes().includes(processing)) {
                onError(new Error('当前插件未启用所选处理方式。'),s.id,event.roundId);
                return;
            }
            const rows = Array.isArray(event.rows) ? event.rows.map(row=>meetingSpeechRow(row,processing)) : [];
            if (!rows.length || rows.includes(null)) {
                onError(new Error('本轮含无效发言，请核对署名和原文。'),s.id,event.roundId);
                return;
            }
            const archiveId=validId(event.archiveId)?event.archiveId:event.roundId;
            const profiles=processing==='extract'?meetingProfiles(rows,event.profiles):[];
            const round={rows, profiles, processing, archiveId, whole:event.wholeRound===true,queued:new Set(), plan:null, controller:new AbortController()};
            s.rounds.set(event.roundId,round);
            if(event.resume && restore) {
                return Promise.resolve().then(()=>restore(rows,processing,archiveId,round.whole)).then(position=>{
                    if(!isCurrent(s) || round.controller.signal.aborted)return;
                    const anchor=Number.isSafeInteger(position) ? Math.max(0,Math.min(rows.length,position)) : 0;
                    onStatus?.(s.id,'position',{roundId:event.roundId,anchor});
                }).catch(error=>{if(isCurrent(s))onError(error,s.id,event.roundId);});
            }
            return;
        }
        if (event.phase !== 'read') return;
        const round = s.rounds.get(event.roundId), index = event.anchor;
        if(round?.whole && index!==0)return;
        if (!round || round.controller.signal.aborted || !Number.isSafeInteger(index) || index < 0 || index >= round.rows.length || round.queued.has(index)) return;
        round.queued.add(index);
        if(!round.plan){
            // Character updates from a previous extraction are available to the next one.
            // Audio generation and playback never hold up this queue.
            round.plan=s.textTail.then(()=>{
                round.controller.signal.throwIfAborted();
                if(isCurrent(s))return prepare(round.rows,round.controller.signal,round.processing,event.roundId,s.id,round.archiveId,round.profiles,round.whole);
            });
            s.textTail=round.plan.catch(()=>{});
        }
        const job={round,index,audio:null};
        s.waiting.push(job);
        warmAudio(s);
        s.tail = s.tail.then(async () => {
            if (!isCurrent(s) || round.controller.signal.aborted) return;
            const plan=await round.plan;
            const audio=await prepareAudio(s,job);
            if (isCurrent(s) && !round.controller.signal.aborted) {
                await speak(plan,index,round.controller.signal,()=>onStatus?.(s.id,'playing',{roundId:event.roundId,anchor:index}),s.previousSpeech,audio);
                if(isCurrent(s))onStatus?.(s.id,'played',{roundId:event.roundId,anchor:round.whole?round.rows.length-1:index});
            }
        }).catch(error => {
            if (isCurrent(s) && !round.controller.signal.aborted) {
                round.controller.abort();round.plan=null;onError(error,s.id,event.roundId);
            }
        }).finally(()=>{
            s.waiting.shift();
            warmAudio(s);
        });
        return s.tail;
    }
    return {receive,close,isOpen:()=>Boolean(session && isCurrent(session))};
}

function playMeetingClip(audio, clip, signal, onPlaying) {
    signal.throwIfAborted();
    const view = audio.ownerDocument.defaultView;
    const url = view.URL.createObjectURL(clip);
    return new Promise((resolve,reject) => {
        const finish = error => {
            audio.onended = audio.onerror = audio.onplaying = null;
            signal.removeEventListener('abort',abort);
            audio.pause(); audio.removeAttribute('src'); audio.load();
            view.URL.revokeObjectURL(url);
            if (error) reject(error); else resolve();
        };
        let complete = false;
        const once = error => { if (!complete) { complete = true; finish(error); } };
        const abort = () => once(signal.reason);
        signal.addEventListener('abort',abort,{once:true});
        audio.onended = () => once();
        audio.onerror = () => once(new Error('商议音频无法播放。'));
        audio.onplaying = () => {audio.onplaying=null;onPlaying?.();};
        audio.src = url;
        audio.play().catch(once);
    });
}
