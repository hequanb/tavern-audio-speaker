import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {openMeetingTTS} from '../src/meeting-client.js';

const manifest=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
const entry=new URL('../'+manifest.js,import.meta.url);
const code=await readFile(entry,'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {attachStoryReadingBridge,openStoryPipeline,publishedStory,readerDefaults,readProfileSettings,exportProfileSettings,voicePresets,attachVoiceFields,resolveVoicePreset,saveVoicePreset,readSettings,voiceDesignDirection,readerConfig,writeSettings,voiceService,voiceFor,speechInput,renderSpeech,audioQueue,runComfyWorkflow,importComfyWorkflow,wholeMeetingClip,extractPlan,splitSpeechSegments,storyMessageIdentity,readingHash};')();

test('SillyTavern can import the manifest entry and resolve each lifecycle hook',async()=>{
    const module=await import(entry.href);
    for(const hook of Object.values(manifest.hooks))assert.equal(typeof module[hook],'function');
    assert.equal(manifest.display_name,'Tavern Audio Speaker');
});

test('story extraction uses the model speaker, including explicit narration, and keeps omitted labels compatible',async()=>{
    const units=[
        {anchor:0,offset:0,text:'躺在门口，身上还盖着斗篷。',name:'哥布林尸体',dialogue:true,speakerId:'corpse'},
        {anchor:1,offset:0,text:'快跟上。',name:'哥布林大哥',dialogue:true,speakerId:'old-name'},
        {anchor:2,offset:0,text:'等一下。',name:'林舟',dialogue:true,speakerId:'lin'},
        {anchor:3,offset:0,text:'是谁？',name:'哥布林小怪',dialogue:true}
    ];
    const actors=[{name:'哥布林',aliases:['大哥']}];
    const answer=[
        {id:0,speaker:'',summary:'他躺在门口。'},
        {id:1,speaker:'大哥'},
        {id:2,tts:{text:'待って。'}},
        {id:3,speaker:'UNKNOWN|女声'}
    ];
    const run=async(system,input)=>{
        assert.equal(JSON.parse(input).paragraphs[0].speaker,'哥布林尸体');
        assert.equal(JSON.parse(input).paragraphs[0].quoted,true);
        return JSON.stringify(answer);
    };
    const plan=await api.extractPlan(units,actors,[],{mode:'summary',storyBatch:true,voxPerformance:true},run);
    assert.deepEqual(plan.map(row=>row.speaker),['','大哥','林舟','UNKNOWN|女声']);
    assert.equal(plan[0].dialogue,false);
    assert.equal(plan[0].speakerId,undefined);
    assert.equal(plan[0].text,'他躺在门口。');
    assert.equal(plan[1].speakerId,undefined);
    assert.equal(plan[2].speakerId,'lin');
    assert.equal(plan[2].tts.text,'待って。');
    const off=await api.extractPlan(units,actors,[],{extractor:'off',storyBatch:true},()=>assert.fail('unexpected extraction'));
    assert.equal(off[0].speaker,'哥布林尸体');
    const meeting=await api.extractPlan(units,actors,[],{mode:'original',meeting:true},run);
    assert.equal(meeting[0].speaker,'哥布林尸体');
});

test('story aliases are explicit, grounded in the source and tied to a known speaker',async()=>{
    const names=['哥布林大哥','哥布林尸体','小怪','哥布林'];
    const units=names.map((name,anchor)=>({anchor,offset:0,text:'快跟上。',name,dialogue:true}));
    const actors=[{name:'哥布林',aliases:[]}];
    const answer=[
        {id:0,speaker:'哥布林',alias:'哥布林大哥'},
        {id:1,speaker:'',alias:'哥布林尸体'},
        {id:2,speaker:'哥布林',alias:'编造的称呼'},
        {id:3,speaker:'哥布林',alias:'哥布林'}
    ];
    const run=async system=>{
        assert.match(system,/"speaker":"哥布林","alias":"哥布林大哥"/u);
        return JSON.stringify(answer);
    };
    const plan=await api.extractPlan(units,actors,[],{mode:'original',storyBatch:true,voxPerformance:true},run);
    assert.deepEqual(plan.map(row=>[row.speaker,row.alias,row.aliasFor]),[
        ['哥布林','哥布林大哥','哥布林'],
        ['',undefined,''],
        ['哥布林',undefined,''],
        ['哥布林',undefined,'']
    ]);
});

test('story extraction sends saved character languages and refreshes only their audio, preserving custom prompts',async t=>{
    const originalPrompt='保留 Gemini 调好的全部规则。\n3. language 填原文语言。\n4. 语气遵循原来的要求。';
    const cfg={...api.readerDefaults,engine:'vox',voxPerformance:true,llmUrl:'https://llm.example.test/v1',llmModel:'fixture',
        promptPreset:{systems:{original:originalPrompt}}};
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'VoxCPM2',voice:'fixture',
        profiles:[{name:'林舟',aliases:['小舟'],voice:'actor'}]};
    const source={floor:0,identity:['role-language',0],pieces:[
        {name:'',text:'风忽然停了。'},
        {name:'小舟',text:'等等，我也去。'},
        {name:'队长',text:'走吧。'}
    ]};
    const clips=new Map(),records=new Map(),requests=[],spoken=[];
    const library={clip:key=>clips.get(key),record:key=>records.get(key),
        saveClip:(key,blob)=>clips.set(key,blob),saveRecord:(key,value)=>records.set(key,structuredClone(value))};
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).hostname==='llm.example.test'){
            const [system,input]=body.messages;
            const data=JSON.parse(input.content);
            const language=data.candidates.find(person=>person.name==='林舟')?.language;
            requests.push({system:system.content,language,paragraphs:data.paragraphs});
            const rows=data.paragraphs.map(({id,speaker})=>speaker==='小舟' && language
                ? {id,speaker:'林舟',language,tts:{text:'待って、私も行く。'}} : {id});
            return Response.json({choices:[{message:{content:JSON.stringify(rows)}}]});
        }
        spoken.push(body.input);
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    async function read(current){
        const pipeline=await api.openStoryPipeline(source,{settings:current,cfg,library,getContext:()=>({}),
            rememberPeople(){},signal:new AbortController().signal});
        for(let i=0;i<source.pieces.length;i++){
            const group=await pipeline.group(i);
            await group.get(0);
        }
    }
    await read(settings);
    assert.equal(requests[0].system,originalPrompt);
    assert.equal(requests[0].paragraphs.length,3);
    const japanese={...settings,profiles:[{...settings.profiles[0],language:'ja'}]};
    const speechCount=spoken.length;
    await read(japanese);
    assert.equal(requests.length,2);
    assert.match(requests[1].system,/language 填原文语言。\n【角色默认语言】[\s\S]*"text":"ちょっと待ってください。"[\s\S]*\n4\. 语气遵循原来的要求。/u);
    assert.match(requests[1].system,/tts\.text 使用该角色的 language/u);
    assert.equal(requests[1].system.replace(/【角色默认语言】[\s\S]*?(?=4\. 语气遵循原来的要求。)/u,''),originalPrompt);
    assert.equal(requests[1].language,'ja');
    assert.deepEqual(requests[1].paragraphs.map(p=>p.speaker),['小舟']);
    assert.deepEqual(spoken.slice(speechCount),['待って、私も行く。']);
    assert.equal(cfg.promptPreset.systems.original,originalPrompt);
    assert.equal(source.pieces[1].text,'等等，我也去。');
    await read(japanese);
    assert.equal(requests.length,2);
});

test('an inferred speaker without a nearby name follows a changed preferred language',async t=>{
    const dialogue='“我们走吧。”';
    const japanese='行きましょう。',english="Let's go.";
    const source={floor:0,identity:['inferred-language',0],pieces:[
        {name:'葵',text:'我想再等一会。'},{name:'',text:'她望着门外。'},{name:'',text:dialogue}
    ]};
    const cfg={...api.readerDefaults,engine:'vox',voxPerformance:true,llmUrl:'https://llm.example.test/v1',llmModel:'fixture'};
    const clips=new Map(),records=new Map(),requests=[],spoken=[];
    const library={clip:k=>clips.get(k),record:k=>records.get(k),saveClip:(k,v)=>clips.set(k,v),
        saveRecord:(k,v)=>records.set(k,structuredClone(v))};
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).hostname==='llm.example.test'){
            const {candidates,paragraphs}=JSON.parse(body.messages[1].content);
            const language=candidates.find(person=>person.name==='葵')?.language;
            requests.push({language,texts:paragraphs.map(p=>p.text)});
            const rows=paragraphs.map(({id,text})=>text===dialogue ?
                {id,speaker:'葵',language,tts:{text:language==='ja'?japanese:english}} : {id});
            return Response.json({choices:[{message:{content:JSON.stringify(rows)}}]});
        }
        spoken.push(body.input);
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    async function read(language){
        const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'VoxCPM2',
            voice:'default',profiles:[{name:'葵',language,aliases:[],voice:'aoi'}]};
        const pipeline=await api.openStoryPipeline(source,{settings,cfg,library,getContext:()=>({}),
            rememberPeople(){},signal:new AbortController().signal});
        for(let i=0;i<source.pieces.length;i++)await (await pipeline.group(i)).get(0);
    }
    await read('ja');
    assert.ok(spoken.includes(japanese));
    const firstSpeechCount=spoken.length;
    await read('en');
    assert.ok(requests.some(req=>req.language==='en' && req.texts.includes(dialogue)));
    assert.ok(spoken.slice(firstSpeechCount).includes(english));
    assert.ok(!spoken.slice(firstSpeechCount).includes(japanese));
    const requestCount=requests.length;
    await read('en');
    assert.equal(requests.length,requestCount);
});

test('the built-in Vox preset keeps Chinese source characters in speech without changing authored text',async()=>{
    const base={mode:'original',voxPerformance:true,engine:'vox',promptPreset:{id:'builtin-vox'}};
    const unit={anchor:0,offset:0,name:'巡夜人',dialogue:true,text:'小心台阶。'};
    const read=async(settings,row,source=unit,actors=[])=>{
        const [line]=await api.extractPlan([source],actors,[],{...base,...settings},async()=>JSON.stringify([{id:0,language:'zh-CN',...row}]));
        return line.tts;
    };
    const voice={text:'小心臺階。',instructions:'轻声提醒'};
    assert.deepEqual(await read({meeting:true},{tts:voice}),{...voice,text:unit.text});
    const segmented={text:'[sigh]小心臺階。',instructions:'温和',segments:[
        {text:'[sigh]小心',instructions:'轻声'},{text:'臺階。',instructions:'慢些'}]};
    assert.deepEqual(await read({storyBatch:true},{tts:segmented}),{...segmented,text:'[sigh]小心台阶。',
        segments:[segmented.segments[0],{...segmented.segments[1],text:'台阶。'}]});
    const narrator={...unit,name:'',dialogue:false,text:'夜色深了，楼梯上落着雨。'};
    assert.deepEqual(await read({mode:'summary',storyBatch:true},{speaker:'',summary:'台阶湿了。',tts:{text:'[sigh]臺階濕了。'}},narrator),
        {text:'[sigh]台阶湿了。'});
    for(const language of ['zh-Hant','ja']){
        const translated={text:language==='ja'?'足元に気をつけて。':'小心臺階。'};
        assert.deepEqual(await read({storyBatch:true},{speaker:unit.name,language,tts:translated},unit,[{name:unit.name,language}]),translated);
    }
    assert.deepEqual(await read({promptPreset:{id:'custom',systems:{meeting:'请用繁体字'}},meeting:true},{tts:voice}),voice);
    const fish={text:'[whispering]小心臺階。'};
    assert.deepEqual(await read({engine:'fish',voxPerformance:false,promptPreset:{id:'builtin-fish'}},{tts:fish}),fish);
});

test('localized character names can use the configured language candidate reference',async()=>{
    const units=['早安。','闭眼倒在门口。','快走。','可以。','请进。','跟我走。'].map((text,anchor)=>({
        anchor,offset:0,text,name:'柜台小姐',dialogue:true
    }));
    const candidates=[{name:'何',aliases:[]},{name:'柜台小姐',language:'ja',aliases:[]}];
    const plan=await api.extractPlan(units,candidates,[],{mode:'original',storyBatch:true,voxPerformance:true},async(system,input)=>{
        assert.deepEqual(JSON.parse(input).candidates,candidates.map((actor,i)=>i===1?{...actor,speakerRef:1}:actor));
        assert.match(system,/保留原字形和简繁.*speakerRef/u);
        return JSON.stringify([
            {id:0,speaker:'櫃檯小姐',speakerRef:1,language:'ja',tts:{text:'おはようございます。'}},
            {id:1,speaker:'',speakerRef:1},
            {id:2,speaker:'何',speakerRef:1},
            {id:3,speaker:'UNKNOWN|女声',speakerRef:1},
            {id:4,speaker:'櫃檯小姐',language:'ja-JP',tts:{text:'お入りください。'}},
            {id:5,speaker:'他の人',language:'en',tts:{text:'Follow me.'}}
        ]);
    });
    assert.deepEqual(plan.map(row=>row.speaker),['柜台小姐','','何','UNKNOWN|女声','柜台小姐','UNKNOWN']);
    assert.equal(plan[0].tts.text,'おはようございます。');
});

test('multiple complete extraction arrays are combined by id without changing strings',async()=>{
    const units=[{text:'甲',name:'',anchor:0,offset:0},{text:'乙',name:'',anchor:1,offset:0}];
    const cfg={mode:'original',storyBatch:true,requireAll:true,voxPerformance:true};
    const output='[{id:0,"speaker":"","tts":{"text":"甲][乙"}}]\n\n[{"id":1,"speaker":"","tts":{"text":"竹"}}]';
    const rows=await api.extractPlan(units,[],[],cfg,async()=>output);
    assert.deepEqual(rows.map(row=>row.tts.text),['甲][乙','竹']);
    await assert.rejects(api.extractPlan(units,[],[],cfg,async()=> '[{"id":0}][{"id":0}]'),/段号有误/u);
    await assert.rejects(api.extractPlan(units,[],[],cfg,async()=> '[{"id":0}] prose [{"id":1}]'),SyntaxError);
});

test('the extraction parser accepts an escaped array without discarding dialogue quotes or slashes',async()=>{
    const units=[{text:'早安。',name:'柜台小姐',anchor:0,offset:0,dialogue:true}];
    const people=[{name:'柜台小姐',language:'ja'}];
    const cfg={mode:'original',storyBatch:true,requireAll:true,voxPerformance:true};
    const dialogue='「おはよう」 "counter\\hall"';
    const row={id:0,speaker:'柜台小姐',language:'ja',tts:{text:dialogue}};
    const escaped=output=>JSON.stringify(JSON.stringify(output)).slice(1,-1);
    const plan=await api.extractPlan(units,people,[],cfg,async()=>escaped([row]));
    assert.equal(plan[0].tts.text,dialogue);
    await assert.rejects(api.extractPlan(units,people,[],cfg,async()=>escaped([{...row,id:1}])),/段号有误/u);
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

test('reading keeps the text returned by the prompt and splits it without cutting cues',async()=>{
    const text='我以为你不来了。你终于到了！';
    const instructions='开头低沉，后面轻快';
    const customCues='[轻声]'.repeat(25);
    const source=[
        {text,name:'队长',dialogue:true,offset:0},
        {text:'夜深以后，走廊渐渐恢复了安静。',name:'',offset:0},
        {text:'另一条走廊也慢慢恢复平静。',name:'',offset:0},
        {text:'停一下。',name:'',offset:0}
    ];
    const system='返回完整合成文本，可以写自己的演绎标签。';
    const cfg={engine:'vox',voxPerformance:false,mode:'summary',promptPreset:{systems:{summary:system}}};
    const rows=await api.extractPlan(source,[],[],cfg,(prompt,input)=>{
        assert.equal(prompt,system);
        assert.deepEqual(JSON.parse(input).paragraphs.map(p=>p.text),source.map(p=>p.text));
        return JSON.stringify([
            {id:0,tts:{instructions,text:'[sigh]我以为你不来了。(突然笑起来)原来你到了！'}},
            {id:1,summary:'走廊静了。',tts:{text:'[sigh]走廊静了。'}},
            {id:2,summary:'走廊静了。',tts:{instructions,text:'[sigh]'+source[2].text,segments:[{text:'不完整的片段'},{}]}},
            {id:3,tts:{instructions,text:customCues+'停一下。'}}
        ]);
    });
    assert.equal(rows[0].text,text);
    assert.equal(api.splitSpeechSegments(rows[0],80).length,1);
    const chunks=api.splitSpeechSegments(rows[0],8);
    assert.deepEqual(chunks.map(row=>row.tts),[
        {instructions,text:'[sigh]我以为你不来了。'},
        {instructions,text:'(突然笑起来)原来你到了！'}
    ]);
    assert.deepEqual(rows.slice(1).map(({text,tts})=>({text,tts})),[
        {text:'走廊静了。',tts:{text:'[sigh]走廊静了。'}},
        {text:'走廊静了。',tts:{instructions,text:'[sigh]'+source[2].text}},
        {text:'停一下。',tts:{instructions,text:customCues+'停一下。'}}
    ]);
});

test('speech requests use the prepared text with or without recognized Vox metadata',async t=>{
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'openbmb/VoxCPM2',voice:'sample'};
    const cfg=api.readerConfig({},settings);
    assert.equal(cfg.voxPerformance,true);
    const row={speaker:'',text:'你回来了！',tts:{text:'[laughing]你回来了！',instructions:'轻快地说'}};
    const requests=[];
    t.mock.method(globalThis,'fetch',async(_,request)=>{
        requests.push(JSON.parse(request.body));
        return new Response('RIFF....WAVEdata',{headers:{'content-type':'audio/wav'}});
    });
    await api.renderSpeech(row,{},settings,cfg);
    const other={...settings,model:'my-local-alias'};
    const otherConfig=api.readerConfig({},other);
    assert.equal(otherConfig.voxPerformance,false);
    await api.renderSpeech(row,{},other,otherConfig);
    await api.renderSpeech({...row,tts:{instructions:row.tts.instructions}},{},other,otherConfig);
    assert.deepEqual(requests.map(({input,instructions})=>[input,instructions]),[
        [row.tts.text,row.tts.instructions],[row.tts.text,row.tts.instructions],[row.text,row.tts.instructions]
    ]);
    const queue=api.audioQueue({settings:other,cfg:otherConfig});
    assert.notEqual(await queue.identify(row,{}),await queue.identify({...row,tts:{instructions:row.tts.instructions}},{}));
});

test('one story line can use two instructions and reuse an unchanged synthesis segment',async t=>{
    const original='我还以为你不来了……太好了！';
    const first={text:'[sigh]我还以为你不来了……',instructions:'低声说，有些失落'};
    const second={text:'太好了！',instructions:'语气转为轻快'};
    const edited={...second,instructions:'开心地喊出来'};
    const cfg={...api.readerDefaults,engine:'vox',voxPerformance:true,llmUrl:'https://llm.example.test/v1',llmModel:'test'};
    const source={floor:0,identity:['segments',0],pieces:[{name:'林舟',text:original}],
        archive:{key:JSON.stringify(['segments','reply']),valid:()=>true}};
    const clips=new Map(),records=new Map(),calls=[];
    let archive;
    const library={clip:key=>clips.get(key),record:key=>records.get(key),saveRecord:(key,value)=>records.set(key,value),
        pinStory(){},readStoryArchive:()=>archive,saveStoryArchive({records,staged}){
            for(const [key,blob] of staged)clips.set(key,blob);
            archive=structuredClone(records);
            return 'saved';
        }};
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'VoxCPM2',voice:'narration',profiles:[]};
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).hostname==='llm.example.test'){
            const [system,input]=body.messages;
            const [line]=JSON.parse(input.content).paragraphs;
            assert.equal(line.text,original);
            assert.equal(line.quoted,true);
            if(system.content!=='调整后半段语气')assert.match(system.content,/tts\.segments/u);
            const segments=[first,system.content==='调整后半段语气' ? edited : second];
            const content=JSON.stringify([{id:line.id,tts:{text:'完整文本仅供旧格式回退',segments}}]);
            return Response.json({choices:[{message:{content}}]});
        }
        calls.push({text:body.input,instructions:body.instructions,voice:body.voice});
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    const runtime={cfg,settings,library,signal:new AbortController().signal,getContext:()=>({}),rememberPeople(){}};
    async function listen(config){
        const reader=await api.openStoryPipeline(source,{...runtime,cfg:config});
        const track=await reader.group(0);
        assert.deepEqual(track.chunks.map(c=>c.anchor),[0,0]);
        for(const [i,{text}] of [first,second].entries())
            assert.equal(await (await track.get(i)).slice(12).text(),text);
        assert.equal(await reader.archiveResult,'saved');
        assert.equal(Object.values(archive)[0].chunks.length,2);
    }
    await listen(cfg);
    const byText=(a,b)=>a.text.localeCompare(b.text);
    assert.deepEqual(calls.toSorted(byText),[first,second].map(segment=>({...segment,voice:'narration'})).sort(byText));
    await listen({...cfg,promptPreset:{systems:{original:'调整后半段语气'}}});
    assert.equal(calls.length,3);
    assert.deepEqual(calls[2],{...edited,voice:'narration'});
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

test('returning to an interrupted paragraph reuses its LLM plan and playable clip', {timeout:5000},async t=>{
    const cfg={...api.readerDefaults,llmUrl:'https://llm.example.test/v1',llmModel:'fixture',maxChars:10,concurrency:1};
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'fixture',voice:'fixture',profiles:[]};
    const original='第一句话。第二句话。第三句话。', newText='新楼到了。';
    const message={name:'林舟',send_date:'2026-12-08T05:01:02.345Z',mes:original};
    const oldFloor=(floor)=>({floor,identity:api.storyMessageIdentity('switch',message,floor),raw:message.mes,
        pieces:[{name:'林舟',text:original}]});
    const source=oldFloor(1), moved=oldFloor(0);
    const nextSource={floor:1,identity:api.storyMessageIdentity('switch',{send_date:'2026-12-08T05:01:20.000Z'},1),
        pieces:[{name:'',text:newText}]};
    const clips=new Map(),records=new Map(),extractions=[],speech=[];
    const library={clip:key=>clips.get(key),saveClip:(key,blob)=>clips.set(key,blob),record:key=>records.get(key),
        saveRecord:(key,value)=>records.set(key,structuredClone(value))};
    const controller=new AbortController(), blocked=Promise.withResolvers();
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).hostname==='llm.example.test'){
            const {paragraphs}=JSON.parse(body.messages[1].content);
            extractions.push(paragraphs.map(p=>p.text).join(''));
            const content=JSON.stringify(paragraphs.map(p=>({id:p.id,speaker:p.speaker,tone:'第 '+extractions.length+' 次提取'})));
            return Response.json({choices:[{message:{content}}]});
        }
        speech.push(body.input);
        if(speech.length===2 && request.signal===controller.signal){
            blocked.resolve();
            return new Promise((_,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true}));
        }
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    const runtime={cfg,settings,library,getContext:()=>({}),rememberPeople(){}};
    const open=(floor,signal=new AbortController().signal,options={},voices=settings)=>
        api.openStoryPipeline(floor,{...runtime,settings:voices,signal},options);
    const first=await (await open(source,controller.signal)).group(0);
    const heard=await (await first.get(0)).text();
    await blocked.promise;
    controller.abort();
    await (await (await open(nextSource)).group(0)).get(0);
    const stored=await (await open(moved,undefined,{archived:true})).group(0);
    assert.equal(await (await stored.get(0)).text(),heard);
    const profiles=[{name:'林舟',aliases:[],roleNotes:'新楼补充了人物资料'}];
    const replay=await (await open(moved,undefined,{},{...settings,profiles})).group(0);
    assert.equal(await (await replay.get(0)).text(),heard);
    await replay.get(replay.chunks.length-1);
    assert.deepEqual(extractions,[original,newText]);
    assert.equal(speech.filter(line=>'RIFF....WAVE'+line===heard).length,1);
    // An old version stored this floor's recording and playback position under its number.
    const legacyIdentity=['older-install',4,0,'story'];
    const legacy={...source,floor:4,identity:legacyIdentity};
    const track=await (await open(legacy)).group(0);
    const legacyClip=await (await track.get(0)).text();
    await track.get(track.chunks.length-1);
    await library.saveRecord('progress-'+await api.readingHash(legacyIdentity),{anchor:0,source:await api.readingHash(legacy.raw)});
    const migrated={...moved,floor:3,identity:api.storyMessageIdentity('older-install',message,3)};
    const before=[extractions.length,speech.length];
    const recovered=await (await open(migrated,undefined,{archived:true})).group(0);
    assert.equal(await (await recovered.get(0)).text(),legacyClip);
    const shiftedAgain=await (await open({...migrated,floor:1})).group(0);
    assert.equal(await (await shiftedAgain.get(0)).text(),legacyClip);
    assert.deepEqual([extractions.length,speech.length],before);
});

test('normal Vox reading falls back to old audio during an extraction outage and refreshes after recovery',async t=>{
    const text='你终于回来了！',marked='[laughing]'+text,updated='[语气缓和]'+text;
    const source={floor:0,identity:['vox-refresh',0],pieces:[{name:'',text}]};
    const cfg={...api.readerDefaults,engine:'vox',voxPerformance:true,llmUrl:'https://llm.example.test/v1',llmModel:'test'};
    const settings={transport:'speech',endpoint:'https://speech.example.test/v1/audio/speech',model:'VoxCPM2',voice:'sample',profiles:[]};
    const clips=new Map(),records=new Map(),spoken=[];
    const library={clip:key=>clips.get(key),saveClip:(key,blob)=>clips.set(key,blob),record:key=>records.get(key),saveRecord:(key,value)=>records.set(key,value)};
    const runtime={cfg,settings,library,signal:new AbortController().signal,getContext:()=>({}),rememberPeople(){}};
    let extractionCalls=0,extractionOffline=false;
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).hostname==='llm.example.test'){
            extractionCalls++;
            if(extractionOffline)return new Response(null,{status:503});
            const [system,input]=body.messages;
            const id=JSON.parse(input.content).paragraphs[0].id;
            const result=system.content==='换一套提示词' ? updated : marked;
            return Response.json({choices:[{message:{content:JSON.stringify([{id,tts:{text:result}}])}}]});
        }
        spoken.push(body.input);
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    async function playback(reader){
        const track=await reader.group(0);
        return (await track.get(0)).slice(12).text();
    }
    const old=await api.openStoryPipeline(source,{...runtime,cfg:{...cfg,extractor:'off'}});
    assert.equal(await playback(old),text);
    assert.equal(await playback(await api.openStoryPipeline(source,runtime,{archived:true})),text);
    assert.equal(extractionCalls,0);
    extractionOffline=true;
    const offline=await api.openStoryPipeline(source,runtime);
    assert.equal(await playback(offline),text);
    await offline.complete;
    const mixed=await api.openStoryPipeline({...source,pieces:[...source.pieces,{name:'',text:'新段落。'}]},runtime);
    assert.equal(await playback(mixed),text);
    await assert.rejects(mixed.group(1),/提取模型 HTTP 503/u);
    assert.deepEqual(spoken,[text]);
    extractionOffline=false;
    for(let i=0;i<2;i++){
        assert.equal(await playback(await api.openStoryPipeline(source,runtime)),marked);
    }
    assert.equal(extractionCalls,3);
    assert.deepEqual(spoken,[text,marked]);
    const edited={...runtime,cfg:{...cfg,promptPreset:{systems:{original:'换一套提示词'}}}};
    assert.equal(await playback(await api.openStoryPipeline(source,edited)),updated);
    assert.equal(extractionCalls,4);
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
    const segments=[{text:'等一下。',instructions:'先压低声音'},{text:'还有一件事。'}];
    speech.submitRound('fixture',[{speaker:'甲',text:'先走。'},{speaker:'乙',text:'等一下。还有一件事。',tts:{segments}}],{processing:'provided'});
    await Promise.resolve();
    speech.close();
    assert.deepEqual(received.map(d=>d.phase),['open','round','read','read','close']);
    assert.deepEqual(received[1].rows[1].tts,{segments});
    assert.deepEqual(received.filter(d=>d.phase==='read').map(d=>d.anchor),[0,1]);
});

test('voice design uses the voice description and omits raw drafting notes',()=>{
    const character={voiceTarget:'女声',voiceGuide:{basis:'只给起草模型的资料'},dossier:{}};
    assert.equal(api.voiceDesignDirection(character,'年长女性旁白','从容'),'年长女性旁白，从容');
    assert.equal(api.voiceDesignDirection(character,'低沉沙哑',''),'低沉沙哑');
});


test('workflow picker switches installed Vox presets and preserves imported workflows on the selected connection',async t=>{
    class FixtureElement {
        constructor(type){this.type=type;this.children=[];}
        append(...children){this.children.push(...children);}
        add(option){this.append(option);}
        replaceChildren(){this.children=[];}
        setAttribute(){}
    }
    const {attachWorkflowEditor}=new Function('Option',code.slice(0,code.indexOf('export function onActivate'))+
        '\nreturn {attachWorkflowEditor};')(class {constructor(label,value){this.textContent=label;this.value=value;}});
    const workflows={};
    for(const [slot,title] of [['speechWorkflow','朗读'],['designWorkflow','声音设计'],['roundWorkflow','整轮多人']]){
        const name='VoxCPM2-'+title+'-API.json';
        workflows[slot]={name,graph:JSON.parse(await readFile(new URL('../comfyui/workflows/'+name,import.meta.url),'utf8'))};
    }
    const ctx={extensionSettings:{},saveSettingsDebounced(){}};
    const connection={transport:'comfy',model:'VoxCPM2',endpoint:'http://127.0.0.1:8189'};
    const serviceId=api.voiceService(connection);
    const imported=api.importComfyWorkflow(structuredClone(workflows.designWorkflow.graph),workflows.designWorkflow.name);
    imported.graph[2].inputs.seed=23;
    const speech=api.importComfyWorkflow(workflows.speechWorkflow.graph,workflows.speechWorkflow.name);
    api.writeSettings(ctx,{...connection,reader:{services:{[serviceId]:{speechWorkflow:speech,designWorkflow:imported},
        unrelated:{roundWorkflow:imported}}}});
    let block,changes=0;
    const panel={ownerDocument:{createElement:type=>new FixtureElement(type)},querySelector:()=>({after(node){block=node;}})};
    const editor=attachWorkflowEditor(panel,()=>ctx,()=>{changes++;},workflows);
    const submitted=[];
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const {origin,pathname}=new URL(url);
        assert.equal(origin,connection.endpoint);
        if(pathname==='/prompt'){
            submitted.push(JSON.parse(request.body).prompt);
            return Response.json({prompt_id:'fixture'});
        }
        if(pathname==='/history/fixture')return Response.json({fixture:{outputs:{3:{audio:[{filename:'clip.wav'}]}}}});
        assert.equal(pathname,'/view');
        return new Response('fixture audio');
    });
    async function speak(){
        const flow=api.readerConfig(ctx).speechWorkflow;
        await api.runComfyWorkflow(flow,{settings:api.readSettings(ctx),profile:{voice:'fixture.wav'},text:'雨停了。',tone:'轻声'});
    }
    const [options,button,status]=block.children;
    const picker=options.children[0].children[0];
    assert.equal(picker.value,'standard');
    assert.ok(picker.children.some(option=>option.textContent==='编译加速版'));
    picker.value='compiled';picker.onchange();button.onclick();
    let current=api.readSettings(ctx);
    let service=current.reader.services[serviceId];
    assert.equal(current.endpoint,connection.endpoint);
    assert.equal(picker.value,'compiled');
    assert.equal(changes,1);
    assert.match(status.textContent,/已应用编译加速版.*保留 1 项/u);
    assert.deepEqual(service.designWorkflow,imported);
    assert.deepEqual(current.reader.services.unrelated,{roundWorkflow:imported});
    assert.equal(service.speechWorkflow.graph[1].inputs.optimize,true);
    assert.equal(service.roundWorkflow.graph[1].inputs.optimize,true);
    assert.equal(service.speechWorkflow.graph[2].inputs.inference_steps,10);
    assert.equal(api.readerConfig(ctx).speechWorkflow.bindings.reference,JSON.stringify(['4','audio']));
    assert.equal(workflows.speechWorkflow.graph[1].inputs.optimize,false);
    await speak();
    editor.reload();
    assert.equal(picker.value,'compiled');
    picker.value='standard';picker.onchange();button.onclick();
    service=api.readSettings(ctx).reader.services[serviceId];
    assert.equal(service.speechWorkflow.graph[1].inputs.optimize,false);
    assert.equal(service.roundWorkflow.graph[1].inputs.optimize,false);
    assert.deepEqual(service.designWorkflow,imported);
    await speak();
    assert.deepEqual(submitted.map(graph=>[graph[1].inputs.optimize,graph[2].inputs.inference_steps]),[[true,10],[false,10]]);
    api.writeSettings(ctx,{engineMode:'fish',model:'Fish S2-Pro FP8'});
    editor.reload();
    assert.equal(options.hidden,true);
    assert.match(button.textContent,/补齐 Fish/u);
    button.onclick();
    assert.equal(api.readerConfig(ctx).speechWorkflow.graph[2].class_type,'FishS2VoiceCloneTTS');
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
    const rows=[{speaker:'UNKNOWN|男声',text:'我们去吧。',anchor:0},{speaker:'UNKNOWN|女声',text:'我们去吧。𝔖𝔞𝔫𝔠𝔱𝔲𝔞𝔯𝔦𝔲𝔪！',anchor:1,
        tts:{text:'[sigh]我们去吧。[spk5][laughing]𝔖𝔞𝔫𝔠𝔱𝔲𝔞𝔯𝔦𝔲𝔪！',instructions:'先轻声，后转为轻快'}}];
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
    assert.equal(requests[1][2].inputs.text,'[sigh]我们去吧。[spk5][laughing]Sanctuarium！');
    assert.equal(requests[1][2].inputs.control_instruction,rows[1].tts.instructions);
    assert.match(requests[2][2].inputs.script,/\[spk2\]\[sigh\]我们去吧。［spk5］\[laughing\]Sanctuarium！/u);
    const [male,female]=requests.slice(0,2).map(g=>from(g,g[2].inputs.reference_audio));
    assert.equal(uploads.size,2);
    assert.notEqual(male,female);
    assert.ok(male.startsWith('test-voices/ref-') && female.startsWith('test-voices/ref-'));
    assert.deepEqual([from(requests[2],requests[2][2].inputs.audio_1),from(requests[2],requests[2][2].inputs.audio_2)],[male,female]);
    const segments=[{text:'先等一下。',instructions:'低声提醒'},{text:'现在走！',instructions:'急促地喊'}];
    await api.wholeMeetingClip({segments:[{...rows[0],tts:{segments}}]},{settings:current,cfg:{...cfg,speakerPauseMs:0},key:'',
        signal:new AbortController().signal,library:{clip:async()=>null,saveClip:async()=>{}}});
    const round=requests[3];
    const generated=Object.values(round).filter(node=>node.class_type==='RunningHub_VoxCPM_MultiSpeaker_ListReference');
    assert.deepEqual(generated.map(({inputs})=>[inputs.script,inputs.speaker_controls,from(round,inputs.audio_1)]),
        segments.map(({text,instructions})=>['[spk1]'+text,'[spk1]'+instructions,male]));
    assert.equal(round[2].class_type,'AudioConcat');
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
        latestMessage:floor=>floor===3?{mes:'<content>[记录|藏起来。]\n雨停了。\n[队长|跟我来。]</content>',swipe_id:2}:
            floor===4?{mes:'> 风起。\n>>雨落。\n1. 上楼。\n2) 敲门。\n- 等候。'}:null,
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
        const formatted={mode:'follow',floor:4,anchor:3,rows:['风起。','雨落。','上楼。','敲门。','等候。'],
            formats:['quote','quote','ol','ol','ul']};
        send('open',{...formatted,formats:undefined});
        assert.match(messages.at(-1).message,/尚未对齐/);
        send('open',{...formatted,rows:['风起。','雨落。','上楼。','改过的台词。','等候。']});
        assert.match(messages.at(-1).message,/尚未对齐/);
        assert.equal(starts.length,3);
        send('open',formatted);
        assert.deepEqual(starts[3],{follow:true,anchor:3,restore:false,stored:false});
        assert.deepEqual(reading.control.snapshot.map(p=>p.text),['风起。','雨落。','1. 上楼。','2) 敲门。','- 等候。']);
        assert.deepEqual(api.publishedStory('>5\n[队长|>>保留。]').map(p=>p.text),['>5','>>保留。']);
    }finally{release();}
    assert.equal(eventSource.listenerCount(type),0);
    assert.equal(listeners.size,0);
});
