import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {openMeetingTTS} from '../src/meeting-client.js';

const manifest=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
const entry=new URL('../'+manifest.js,import.meta.url);
const code=await readFile(entry,'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {attachStoryReadingBridge,openStoryPipeline,publishedStory,readerDefaults,readProfileSettings,exportProfileSettings,voicePresets,attachVoiceFields,resolveVoicePreset,saveVoicePreset,readSettings,voiceDesignDirection,readerConfig,writeSettings,voiceService,voiceFor,speechInput,renderSpeech,audioQueue,runComfyWorkflow,importComfyWorkflow,wholeMeetingClip};')();

test('SillyTavern can import the manifest entry and resolve each lifecycle hook',async()=>{
    const module=await import(entry.href);
    for(const hook of Object.values(manifest.hooks))assert.equal(typeof module[hook],'function');
    assert.equal(manifest.display_name,'Tavern Audio Speaker');
});

test('ordinary chat text keeps narration and explicit speaker labels',()=>{
    const pieces=api.publishedStory('**雨停了。**\n[队长|跟我来。]\n<thinking>这段不朗读。</thinking>');
    assert.deepEqual(pieces,[{name:'',text:'雨停了。'},{name:'队长',text:'跟我来。'}]);
});

test('connection-specific voice descriptions supplement natural speech without overriding a dedicated voice',()=>{
    const enabled={transport:'speech',endpoint:'https://one.example/v1/audio/speech',model:'gemini-3.8-flash-tts',voice:'Kore'};
    const disabled={...enabled,endpoint:'https://two.example/v1/audio/speech'};
    const services={[api.voiceService(enabled)]:{sendVoiceDescription:true},[api.voiceService(disabled)]:{sendVoiceDescription:false}};
    const settings={profiles:[],reader:{general:{sendVoiceDescription:true},services}};
    const role={voice:'Kore',voiceGuide:{description:'成年女声，中低音',dailyTone:'句尾轻收'},referenceAudio:'saved-wav'};
    const row={text:'等等。',tts:{instructions:'急促地提醒。'}};
    const render=(connection,segment=row,person=role)=>{
        const current={...settings,...connection};
        const config=api.readerConfig({},current);
        return api.speechInput(segment,person,current,config);
    };
    assert.deepEqual(render(enabled),{profile:role,text:row.text,tone:'声音描述：成年女声，中低音\n急促地提醒。',language:''});
    assert.equal(render(disabled).tone,row.tts.instructions);
    assert.doesNotMatch(render(disabled,{text:row.text,tone:'急促'}).tone,/中低音/);
    assert.equal(render(enabled,row,{...role,voice:'voice_custom'}).tone,row.tts.instructions);
    const duplicate={...row,tts:{instructions:'成年女声，中低音，急促地提醒。'}};
    assert.equal(render(enabled,duplicate).tone,duplicate.tts.instructions);
    const hasReference={transport:'speech',template:'{"body":{"ref":"{{voice.referenceAudio}}"}}',
        engine:'vox',sendVoiceDescription:true};
    assert.equal(api.speechInput(row,role,enabled,hasReference).tone,row.tts.instructions);
    assert.equal(render({...enabled,transport:'comfy'}).tone,row.tts.instructions);
});

test('speech requests read styled Latin as plain letters and preserve the source and other symbols',async t=>{
    const text='第①句：𝔖𝔞𝔫𝔠𝔱𝔲𝔞𝔯𝔦𝔲𝔪 𝔙𝔬𝔩𝔲𝔭𝔱𝔞𝔱𝔦𝔰 ＆ ℭ！';
    const plain='第①句：Sanctuarium Voluptatis ＆ C！';
    const row=Object.freeze({text,speaker:'',language:'zh-CN'});
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'sample',voice:'sample'};
    const requests=[];
    t.mock.method(globalThis,'fetch',async(_,request)=>{
        requests.push(JSON.parse(request.body));
        return new Response('RIFF....WAVEdata',{headers:{'content-type':'audio/wav'}});
    });
    await api.renderSpeech(row,{},settings,{engine:'vox'});
    const tags='[whispering] ';
    const template=JSON.stringify({body:{input:'{{segment.text}}',language:'{{segment.language}}'}});
    await api.renderSpeech({...row,tts:{text:tags+text}},{},settings,{engine:'fish',template});
    assert.deepEqual(requests.map(body=>body.input),[plain,tags+plain]);
    assert.equal(requests[1].language,row.language);
    assert.equal(row.text,text);
    const queue=api.audioQueue({settings,cfg:{engine:'vox'}});
    assert.equal(await queue.identify(row,{}),await queue.identify({...row,text:plain},{}));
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
    assert.equal(api.voiceDesignDirection(character,'年长女性旁白','从容'),'年长女性旁白，从容');
    assert.equal(api.voiceDesignDirection(character,'低沉沙哑',''),'低沉沙哑');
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
    const rows=[{speaker:'UNKNOWN|男声',text:'我们去吧。',anchor:0},{speaker:'UNKNOWN|女声',text:'我们去吧。𝔖𝔞𝔫𝔠𝔱𝔲𝔞𝔯𝔦𝔲𝔪！',anchor:1}];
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
    assert.equal(requests[1][2].inputs.text,'我们去吧。Sanctuarium！');
    assert.match(requests[2][2].inputs.script,/\[spk2\]我们去吧。Sanctuarium！/u);
    const [male,female]=requests.slice(0,2).map(g=>from(g,g[2].inputs.reference_audio));
    assert.equal(uploads.size,2);
    assert.notEqual(male,female);
    assert.ok(male.startsWith('test-voices/ref-') && female.startsWith('test-voices/ref-'));
    assert.deepEqual([from(requests[2],requests[2][2].inputs.audio_1),from(requests[2],requests[2][2].inputs.audio_2)],[male,female]);
});

test('the public plugin answers the story bridge and reads only verified visible paragraphs',async()=>{
    const origin='https://host.example.test',messages=[],listeners=new Map(),starts=[],reads=[],stops=[];
    const parent={postMessage(data,target){assert.equal(target,origin);messages.push(data);}};
    const room={parent,location:{origin},addEventListener(type,fn){listeners.set(type,fn);},
        removeEventListener(type,fn){assert.equal(listeners.get(type),fn);listeners.delete(type);}};
    const panel={ownerDocument:{defaultView:room,createElement:()=>({})}};
    const eventSource=new EventEmitter();
    const type='aistudio-tts:story-reading:v1';
    eventSource.on(type+':status',data=>messages.push(data));
    let reading;
    const release=api.attachStoryReadingBridge({
        panel,eventSource,line:()=>50,
        latestMessage:floor=>floor===3?{mes:'<content>[记录|藏起来。]\n雨停了。\n[队长|跟我来。]</content>',swipe_id:2}:null,
        active:()=>reading,
        start(control,follow,anchor,restore,stored){
            reading={control,follow,target:anchor,played:new Set()};
            starts.push({follow,anchor,restore,stored});
            control.status.textContent='准备朗读';
        },
        stop(...args){stops.push(args);reading=undefined;},
        playAnchor(state,anchor){reads.push(anchor);state.target=anchor;return Promise.resolve();},
        audio:{play:async()=>{}}
    });
    try{
        const send=(phase,extra={},sender=parent,senderOrigin=origin)=>listeners.get('message')({
            source:sender,origin:senderOrigin,data:{type,id:'test',phase,...extra}
        });
        send('probe',{},parent,'https://unrelated.example.test');
        send('probe',{},room);
        assert.equal(messages.length,0);
        eventSource.emit(type,{type,id:'test',phase:'probe'});
        assert.equal(messages.at(-1).message,'ready');
        assert.equal(messages.at(-1).startAtAnchor,true);
        send('probe');
        assert.equal(messages.length,2);
        send('open',{mode:'all',floor:3,rows:['伪造句子。'],anchor:0});
        assert.match(messages.at(-1).message,/尚未对齐/);
        assert.equal(starts.length,0);
        const rows=['雨停了。','跟我来。'];
        send('open',{mode:'stored',floor:3,rows,anchor:0});
        assert.deepEqual(starts[0],{follow:false,anchor:0,restore:false,stored:true});
        assert.deepEqual(reading.control.snapshot.map(({name,text})=>({name,text})),
            [{name:'',text:'雨停了。'},{name:'队长',text:'跟我来。'}]);
        assert.equal(reading.control.swipe,2);
        send('open',{mode:'all',floor:3,rows,anchor:1});
        assert.deepEqual(starts[1],{follow:false,anchor:1,restore:false,stored:false});
        send('open',{mode:'follow',floor:3,rows,anchor:0,paragraphMarks:true});
        await send('read',{anchor:1});
        assert.deepEqual(reads,[1]);
        reading.control.markParagraph(1,'已存录音');
        assert.deepEqual(messages.at(-1),{type:type+':status',id:'test',anchor:1,paragraphState:'已存录音'});
        send('close',{switching:true});
        assert.deepEqual(stops,[['已停止。',true]]);
    }finally{release();}
    assert.equal(eventSource.listenerCount(type),0);
    assert.equal(listeners.size,0);
});
