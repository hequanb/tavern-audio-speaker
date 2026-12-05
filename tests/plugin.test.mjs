import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {openMeetingTTS} from '../src/meeting-client.js';

const manifest=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
const entry=new URL('../'+manifest.js,import.meta.url);
const code=await readFile(entry,'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {openStoryPipeline,publishedStory,readerDefaults,readProfileSettings,exportProfileSettings};')();

test('SillyTavern can import the manifest entry and resolve each lifecycle hook',async()=>{
    const module=await import(entry.href);
    for(const hook of Object.values(manifest.hooks))assert.equal(typeof module[hook],'function');
    assert.equal(manifest.display_name,'Tavern Audio Speaker');
});

test('ordinary chat text keeps narration and explicit speaker labels',()=>{
    const pieces=api.publishedStory('**雨停了。**\n[队长|跟我来。]\n<thinking>这段不朗读。</thinking>');
    assert.deepEqual(pieces,[{name:'',text:'雨停了。'},{name:'队长',text:'跟我来。'}]);
});

test('all extracted paragraphs are synthesized and saved before playback asks for audio', {timeout:5000},async t=>{
    const cfg={...api.readerDefaults,extractor:'off',template:JSON.stringify({body:{input:'{{segment.text}}'}})};
    const clips=new Map(),records=new Map(),saved=new Set(),requests=[];
    const library={clip:key=>clips.get(key),saveClip:(key,blob)=>clips.set(key,blob),record:key=>records.get(key),saveRecord:(key,value)=>records.set(key,value)};
    const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
    globalThis.fetch=async(_,request)=>{
        const line=JSON.parse(request.body).input;
        requests.push(line);
        return new Response(line,{headers:{'content-type':'audio/wav'}});
    };
    const pieces=Array.from({length:7},(_,i)=>({name:'',text:'灯'+i+'亮了。'}));
    const runtime={cfg,library,signal:new AbortController().signal,rememberPeople(){},getContext:()=>({}),
        settings:{endpoint:'https://speech.example.test/',model:'fixture',voice:'fixture',profiles:[]}};
    const done=Promise.withResolvers();
    const reader=await api.openStoryPipeline({floor:0,identity:['test',0],pieces},runtime,{onMark:(i,status)=>{
        if(status==='已存录音')saved.add(i);
        if(saved.size===pieces.length)done.resolve();
    }});
    await done.promise;
    assert.deepEqual(requests,pieces.map(p=>p.text));
    const track=await reader.group(6);
    assert.equal(await (await track.get(0)).text(),pieces[6].text);
});

test('saved character reference audio round-trips in a profile ZIP',async()=>{
    const referenceAudio=btoa('RIFF fixture WAVE data');
    const voice={referenceAudio,referenceType:'audio/wav',referenceText:'雨停了。'};
    const service=JSON.stringify(['https://speech.example.test/v1/audio/speech','fixture']);
    const blob=api.exportProfileSettings([{name:'队长',aliases:[],bindings:{[service]:voice}}],{},service);
    const {profiles}=await api.readProfileSettings(blob);
    assert.equal(profiles[0].bindings[service].referenceAudio,referenceAudio);
});

test('a client in the SillyTavern page sends one ordered round through the host event bus',async()=>{
    const bus=new EventEmitter(),received=[],type='aistudio-tts:live-meeting:v1';
    bus.on(type,data=>{
        if(data.phase==='probe')bus.emit(type+':status',{type:type+':status',state:'ready',sessionId:data.sessionId,processingModes:['provided']});
        else received.push(data);
    });
    const page={location:{origin:'https://tavern.example.test'},SillyTavern:{getContext:()=>({eventSource:bus})},crypto,
        setInterval,clearInterval,addEventListener(){},removeEventListener(){},postMessage(){assert.fail('used window transport');}};
    const speech=openMeetingTTS(page);
    speech.submitRound('fixture',[{speaker:'甲',text:'先走。'},{speaker:'乙',text:'等一下。'}]);
    await Promise.resolve();
    speech.close();
    assert.deepEqual(received.map(d=>d.phase),['open','round','read','read','close']);
    assert.deepEqual(received.filter(d=>d.phase==='read').map(d=>d.anchor),[0,1]);
});
