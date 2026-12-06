import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {openMeetingTTS} from '../src/meeting-client.js';

const manifest=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
const entry=new URL('../'+manifest.js,import.meta.url);
const code=await readFile(entry,'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {openStoryPipeline,publishedStory,readerDefaults,readProfileSettings,exportProfileSettings,voicePresets,attachVoiceFields,resolveVoicePreset,saveVoicePreset,readSettings,voiceDesignDirection,readerConfig,writeSettings,voiceService,voiceFor,speechInput,runComfyWorkflow,importComfyWorkflow,wholeMeetingClip};')();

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
    assert.deepEqual(requests.toSorted(),pieces.map(p=>p.text).toSorted());
    const track=await reader.group(6);
    assert.equal(await (await track.get(0)).text(),pieces[6].text);
});

test('saved character reference audio round-trips in a profile ZIP',async()=>{
    const referenceAudio=btoa('RIFF fixture WAVE data');
    const voice={referenceAudio,referenceType:'audio/wav',referenceText:'雨停了。'};
    const service=JSON.stringify(['https://speech.example.test/v1/audio/speech','fixture']);
    const blob=api.exportProfileSettings([{name:'队长',aliases:[],bindings:{[service]:voice}}],{});
    const {profiles}=await api.readProfileSettings(blob);
    assert.equal(profiles[0].referenceAudio,referenceAudio);
    assert.equal(profiles[0].bindings,undefined);
});

test('editable narrator personality and notes survive save and profile export',async()=>{
    const context={extensionSettings:{},saveSettingsDebounced(){}};
    const settings=()=>api.readSettings(context);
    const narrator=api.voicePresets.find(p=>p.id==='narrator');
    const inputs=new Map();
    const panel={ownerDocument:{createElement:()=>({append(input){inputs.set(this.textContent,input);}})},querySelector:()=>({before(){}})};
    const editor=api.attachVoiceFields(panel,settings,()=>api.readerDefaults);
    const previous=api.resolveVoicePreset(settings(),narrator);
    editor.editProfile(previous);
    const personality=inputs.get('角色性格'),notes=inputs.get('补充角色设定');
    assert.ok(!personality.disabled && !notes.disabled);
    personality.value='疏朗沉稳';personality.oninput();notes.value='擅长讲述旧事。';
    const profile=await editor.saveProfile(previous,previous,{guideOnly:true});
    api.saveVoicePreset(context,narrator,profile,true);
    const saved=api.resolveVoicePreset(settings(),narrator);
    editor.editProfile(saved);
    assert.deepEqual([personality.value,notes.value],['疏朗沉稳','擅长讲述旧事。']);
    const file=await api.readProfileSettings(api.exportProfileSettings([],settings().voicePresets,null));
    assert.deepEqual([file.presets.narrator.personalityOverride,file.presets.narrator.roleNotes],[personality.value,notes.value]);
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
    speech.submitRound('fixture',[{speaker:'甲',text:'先走。'},{speaker:'乙',text:'等一下。'}],{processing:'provided'});
    await Promise.resolve();
    speech.close();
    assert.deepEqual(received.map(d=>d.phase),['open','round','read','read','close']);
    assert.deepEqual(received.filter(d=>d.phase==='read').map(d=>d.anchor),[0,1]);
});

test('voice design uses the voice description and omits raw drafting notes',()=>{
    const character={voiceTarget:'女声',voiceGuide:{basis:'只给起草模型的资料'},dossier:{}};
    assert.equal(api.voiceDesignDirection(character,'年长女性旁白','从容'),'声音描述：年长女性旁白\n日常语气：从容');
    assert.equal(api.voiceDesignDirection(character,'低沉沙哑',''),'声音描述：女声，低沉沙哑');
});


test('default male and female voices use different embedded references on a saved stock Vox workflow',async t=>{
    const context={extensionSettings:{},saveSettingsDebounced(){}};
    const settings={transport:'comfy',endpoint:'http://127.0.0.1:8189',model:'VoxCPM2',voice:'tavern-narrator.wav',
        voicePresets:{male:{voice:'default'},female:{voice:'tavern-narrator.wav'}}};
    const speechName='VoxCPM2-朗读-API.json',roundName='VoxCPM2-整轮多人-API.json';
    const flow=async name=>api.importComfyWorkflow(JSON.parse(await readFile(new URL('../comfyui/workflows/'+name,import.meta.url),'utf8')),name);
    const speechWorkflow=await flow(speechName),roundWorkflow=await flow(roundName);
    delete speechWorkflow.bindings.reference;
    api.writeSettings(context,{...settings,reader:{services:{[api.voiceService(settings)]:{speechWorkflow,roundWorkflow}}}});
    const current=api.readSettings(context),cfg=api.readerConfig(context);
    const rows=[{speaker:'UNKNOWN|男声',text:'我们去吧。',anchor:0},{speaker:'UNKNOWN|女声',text:'我们去吧。',anchor:1}];
    const profiles=rows.map(row=>api.voiceFor(row,current,cfg));
    assert.deepEqual(profiles.map(p=>p.voiceTarget),['男声','女声']);
    assert.notEqual(profiles[0].referenceAudio,profiles[1].referenceAudio);
    const explicit={...current,voicePresets:{...current.voicePresets,female:{referenceAudio:btoa('user-recording'),referenceText:'自己的参考音。'}}};
    assert.equal(api.voiceFor(rows[1],explicit,cfg).referenceAudio,btoa('user-recording'));
    assert.equal(api.voiceFor(rows[1],{...current,voicePresets:{female:{voice:'custom-female.wav'}}},cfg).voice,'custom-female.wav');

    const uploads=new Set(),requests=[];
    t.mock.method(globalThis,'fetch',async(url,req)=>{
        const path=new URL(url).pathname;
        if(path.endsWith('/upload/image')){
            const file=req.body.get('image');
            uploads.add(file.name);
            return Response.json({name:file.name,subfolder:'test-voices'});
        }
        if(path.endsWith('/prompt')){
            requests.push(JSON.parse(req.body).prompt);
            return Response.json({prompt_id:'voice'});
        }
        if(path.endsWith('/history/voice'))return Response.json({voice:{outputs:{3:{audio:[{filename:'clip.flac'}]}}}});
        assert.equal(path,'/view');
        return new Response('sample');
    });
    for(const [i,row] of rows.entries())await api.runComfyWorkflow(cfg.speechWorkflow,{settings:current,...api.speechInput(row,profiles[i],current,cfg)});
    await api.wholeMeetingClip({segments:rows},{settings:current,cfg:{...cfg,speakerPauseMs:0},key:'',
        signal:new AbortController().signal,library:{clip:async()=>null,saveClip:async()=>{}}});
    const from=(graph,link)=>graph[link[0]].inputs.audio;
    const [male,female]=requests.slice(0,2).map(g=>from(g,g[2].inputs.reference_audio));
    assert.equal(uploads.size,2);
    assert.notEqual(male,female);
    assert.ok(male.startsWith('test-voices/ref-') && female.startsWith('test-voices/ref-'));
    assert.deepEqual([from(requests[2],requests[2][2].inputs.audio_1),from(requests[2],requests[2][2].inputs.audio_2)],[male,female]);
});
