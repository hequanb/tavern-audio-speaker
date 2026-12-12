import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const code=await readFile(new URL('../index.js',import.meta.url),'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {use:j=>{rawDebugLive=j},extractPlan,readingModel,debugClean,rawRequestRedactor,renderSpeech,debugAnchors,queryRawDebug,importComfyWorkflow,runComfyWorkflow};')();

function capture(){
    const rows=[];
    api.use({enabled:true,begin(stage,scope,anchors=[],meta){
        const row={stage,scope,anchors,meta,events:[]};rows.push(row);
        const redactor=api.rawRequestRedactor();
        return {add(type,data,err,secrets,omitted){row.events.push({type,data:redactor.clean(data,secrets,omitted),err});},omitAudio:redactor.omitAudio};
    }});
    return rows;
}

test('parallel extraction pairs each original wire response, parse result or parse error with its own request',async t=>{
    const rows=capture();
    t.after(()=>api.use(undefined));
    const good='[{"id":0,"tone":"低声"}]',bad='[{"id":0,}]';
    const cfg={llmModel:'test',llmUrl:'https://example.test/v1',storyBatch:true,requireAll:true};
    let unblock;
    const wait=new Promise(r=>unblock=r);
    t.mock.method(globalThis,'fetch',async(url,{body})=>{
        const text=JSON.parse(JSON.parse(body).messages[1].content).paragraphs[0].text;
        if(text==='A')await wait;else unblock();
        return Response.json({choices:[{message:{content:text==='A'?good:bad}}]});
    });
    const run=text=>api.extractPlan([{anchor:4,text,name:'',dialogue:false}],[],[],{...cfg,debugScope:text},
        (system,input,op)=>api.readingModel(cfg,'hidden-token',system,input,undefined,op));
    const [ok,fail]=await Promise.allSettled([run('A'),run('B')]);
    assert.equal(ok.status,'fulfilled');assert.equal(fail.status,'rejected');
    for(const row of rows){
        assert.deepEqual(row.anchors,[4]);
        const events=Object.fromEntries(row.events.map(e=>[e.type,e.data]));
        assert.equal(JSON.parse(events.request.messages[1].content).paragraphs[0].text,row.scope);
        assert.equal(JSON.parse(events.response).choices[0].message.content,row.scope==='A'?good:bad);
        if(row.scope==='B')assert.equal(events.error.message,fail.reason.message);
        else assert.equal(events.parsed[0].tone,'低声');
    }
});

test('speech log captures the actual wire input, respects a translated sentence and never uploads debug data',async t=>{
    const rows=capture();t.after(()=>api.use(undefined));
    let payload,calls=0;
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        calls++;payload=JSON.parse(request.body);
        const bytes=new Uint8Array(44);bytes.set(Buffer.from('RIFF'));bytes.set(Buffer.from('WAVE'),8);
        return new Response(bytes,{headers:{'content-type':'audio/wav'}});
    });
    const segment={anchor:5,speaker:'小林',language:'ja',tone:'低声',text:'你好',tts:{text:'こんにちは。',instructions:'压低声音'}};
    await api.renderSpeech(segment,{voice:'my-id'},{endpoint:'https://speech.example.test/v1/audio/speech',model:'test',
        transport:'speech',voice:'default',instructions:''},{engine:'vox'},'test-secret',new AbortController().signal,'scope-a');
    assert.equal(calls,1);
    const row=rows[0],req=row.events.find(e=>e.type==='request').data,l=row.events.find(e=>e.type==='lines').data[0];
    assert.deepEqual(req,payload);assert.equal(row.scope,'scope-a');assert.deepEqual(row.anchors,[5]);
    assert.equal(l.ttsText,'こんにちは。');assert.equal(l.speaker,'小林');assert.equal(l.instructions,'压低声音');
    assert.equal(JSON.stringify(row).includes('test-secret'),false);
});

test('summarized narration keeps the original source for extraction and actual speech projections',async t=>{
    const events=capture();t.after(()=>api.use(undefined));
    const text='城门边堆着货物，远处传来一声梆子响。',summary='门外传来梆子声。';
    const [segment]=await api.extractPlan([{anchor:3,text,dialogue:false,name:'',offset:0}],[],[],{mode:'summary',storyBatch:true,requireAll:true,debugScope:'floor'},
        ()=>JSON.stringify([{id:0,speaker:'',summary,tone:'轻声',tts:{instructions:'句尾轻收'}}]));
    assert.equal(segment.text,summary);
    let wire;
    t.mock.method(globalThis,'fetch',async(url,{body})=>{
        wire=JSON.parse(body);const wav=Buffer.alloc(44);wav.write('RIFF');wav.write('WAVE',8);
        return new Response(wav,{headers:{'content-type':'audio/wav'}});
    });
    await api.renderSpeech(segment,{voice:'voice'},{endpoint:'https://speech.example.test/v1/audio/speech',model:'test',voice:'default'},
        {engine:'vox'},'',new AbortController().signal,'floor');
    const line=row=>row.events.find(e=>e.type==='lines').data[0];
    assert.equal(wire.input,summary);
    assert.equal(line(events[0]).sourceText,text);assert.equal(line(events[1]).sourceText,text);
    assert.equal(line(events[1]).ttsText,summary);
});

test('joined narration selects each paragraph source and tone alongside the shared wire text',async t=>{
    t.after(()=>api.use(undefined));
    const lines=[{anchors:[3,4],anchor:3,ttsText:'整组台词',instructions:'本组用首段的演法',
        narrationSources:[{sourceText:'第一段原文',tone:'平缓'},{sourceText:'第二段原文',tone:'压低声音'}]}];
    api.use({enabled:true,list:async()=>[{id:1,state:'response',stage:'tts.comfy',lines}]});
    const inspected=(await api.queryRawDebug('floor',4)).lines[0];
    assert.equal(inspected.sourceText,'第二段原文');assert.equal(inspected.tone,'压低声音');
    assert.equal(inspected.ttsText,'整组台词');assert.equal(inspected.instructions,'本组用首段的演法');
});

test('single-line inspector loads only its selected request, including owned IDs outside the recent page',async t=>{
    t.after(()=>api.use(undefined));
    const key=JSON.stringify(['reply-a',2]), other=JSON.stringify(['reply-b',2]), nearby=JSON.stringify(['reply-a',3]);
    const requests=new Map(Array.from({length:52},(_,i)=>[i+1,{id:i+1,stage:'llm.story',anchors:[key],lines:[]}]));
    requests.set(99,{id:99,anchors:[other],lines:[]});requests.set(100,{id:100,anchors:[nearby],lines:[]});
    const reads=[];
    api.use({enabled:true,list:async(limit,errors,anchor)=>[...requests.values()].reverse()
        .filter(r=>r.anchors.includes(anchor)).slice(0,limit).map(({anchors,...r})=>r),
        request:async id=>requests.get(id),events:async id=>{reads.push(id);return [{type:'response',data:'body-'+id}];}});
    const inspect=options=>api.queryRawDebug('reply-a',2,options);
    assert.equal((await inspect({})).records.length,50);assert.deepEqual(reads,[]);
    let result=await inspect({detail:true});assert.equal(result.selectedRequestId,52);
    assert.deepEqual(result.records.filter(r=>r.events).map(r=>r.id),[52]);
    result=await inspect({detail:true,requestId:51});assert.equal(result.selectedRequestId,51);
    result=await inspect({detail:true,requestId:1});assert.equal(result.selectedRequestId,1);
    assert.deepEqual(result.records.find(r=>r.id===1).events,[{type:'response',data:'body-1'}]);
    for(const id of [99,100,1234,0,null,'51']){
        result=await inspect({detail:true,requestId:id});
        assert.equal(result.selectedRequestId,null);assert.ok(result.records.every(r=>r.events===undefined));
    }
    assert.deepEqual(reads,[52,51,1]);
});

test('a validation error echoing the submitted reference audio in a custom field is redacted',async t=>{
    const ops=capture();t.after(()=>api.use(undefined));
    const sample='QUJD'.repeat(32),secret='sample-fixture-key';
    const config={method:'POST',body:{line:'{{segment.text}}',clip:'{{voice.referenceAudio}}'}};
    t.mock.method(globalThis,'fetch',async(url,{body})=>{
        assert.equal(JSON.parse(body).clip,sample);
        return Response.json({detail:[{loc:['body','clip'],input:sample,context:'mock-key='+secret}]},{status:422});
    });
    await assert.rejects(api.renderSpeech({anchor:0,text:'测试。'},{voice:'role',referenceAudio:sample},
        {endpoint:'https://speech.example.test/v1',model:'test',voice:'default'},{engine:'vox',template:JSON.stringify(config)},
        secret,new AbortController().signal,'floor'),/422/);
    assert.equal(ops.length,1);
    const stored=JSON.stringify(ops[0].events);
    assert.ok(!stored.includes(sample));assert.ok(!stored.includes(secret));
    assert.equal(JSON.parse(ops[0].events.find(r=>r.type==='HTTP 422').data).detail[0].input,'[audio omitted]');
});

test('binary audio and credentials are excluded while node links and model control text stay inspectable',()=>{
    const base64='A'.repeat(512);
    const snapshot=api.debugClean({reference_audio:base64,file:'ref/kept.flac',nested:[{audio:['4',0],control_instruction:'低声'}],
        Authorization:'danger', custom:base64, echo:'echo test-secret'},['test-secret'],[base64]);
    assert.equal(snapshot.reference_audio,'[audio omitted]');assert.equal(snapshot.custom,'[audio omitted]');
    assert.equal(snapshot.Authorization,'[redacted]');assert.equal(snapshot.echo,'echo [redacted]');
    assert.equal(snapshot.file,'ref/kept.flac');assert.equal(snapshot.nested[0].control_instruction,'低声');
    assert.deepEqual(snapshot.nested[0].audio,['4',0]);
    assert.deepEqual(api.debugAnchors({anchor:3,narrationSpan:[3,5]}),[3,4,5]);
});


test('ComfyUI aggregate debug lines match the graph submitted for each output including role reference paths',async t=>{
    const rows=capture();t.after(()=>api.use(undefined));
    const raw=new Function(code.slice(0,code.indexOf('export function onActivate'))+
        '\nreturn {set:j=>{rawDebugLive=j},importComfyWorkflow,runComfyWorkflow};')();
    raw.set({enabled:true,begin(stage,scope,anchors){
        const row={stage,scope,anchors,events:[]};rows.push(row);
        return {add:(type,data)=>row.events.push({type,data:api.debugClean(data)})};
    }});
    const name='VoxCPM2-朗读-API.json',flow=raw.importComfyWorkflow(JSON.parse(await readFile(new URL('../comfyui/workflows/'+name,import.meta.url),'utf8')),name);
    const settings={transport:'comfy',endpoint:'http://127.0.0.1:8189',model:'VoxCPM2',voice:'fixture.flac'};
    let wire;
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const path=new URL(url).pathname;
        if(path==='/prompt'){wire=JSON.parse(request.body);return Response.json({prompt_id:'batch'});}
        if(path==='/history/batch'){
            const outputs=Object.fromEntries(Object.entries(wire.prompt).filter(([,node])=>node.class_type==='PreviewAudio')
                .map(([id])=>[id,{audio:[{filename:'clip.flac'}]}]));
            return Response.json({batch:{status:{status_str:'success'},outputs}});
        }
        assert.equal(path,'/view');return new Response('fixture');
    });
    const batch=[0,1].map(anchor=>({text:'台词'+anchor,tone:'语气'+anchor,profile:{voice:'role.flac'},language:'zh',
        debugSource:{anchor,anchors:[anchor],scope:'story',tone:'即兴'+anchor}}));
    const result=await raw.runComfyWorkflow(flow,{settings,signal:new AbortController().signal,batch});
    assert.ok(result.every(r=>r.status==='fulfilled'));
    const row=rows[0],events=Object.fromEntries(row.events.map(e=>[e.type,e.data]));
    assert.deepEqual(row.anchors,[0,1]);assert.deepEqual(events.request,wire);
    for(const [i,line] of events.lines.entries()){
        const input=wire.prompt['tts'+i+'_2'].inputs;
        assert.equal(line.ttsText,input.text);assert.equal(line.instructions,input.control_instruction);
        assert.equal(line.reference,wire.prompt[input.reference_audio[0]].inputs.audio);
    }
});

test('ComfyUI records each failed output once for single and batch requests', async t=>{
    const rows=capture();t.after(()=>api.use(undefined));
    const name='VoxCPM2-朗读-API.json';
    const graph=JSON.parse(await readFile(new URL('../comfyui/workflows/'+name,import.meta.url),'utf8'));
    const flow=api.importComfyWorkflow(graph,name);
    const settings={transport:'comfy',endpoint:'http://127.0.0.1:8189',model:'VoxCPM2',voice:'fixture.flac'};
    const line={text:'台词',tone:'平缓',profile:{voice:'fixture.flac'},language:'zh'};
    let outputs;
    t.mock.method(globalThis,'fetch',async(url,req)=>{
        switch(new URL(url).pathname){
            case '/prompt':
                outputs=Object.fromEntries(Object.entries(JSON.parse(req.body).prompt)
                    .filter(([,node])=>node.class_type==='PreviewAudio').map(([id])=>[id,{audio:[{filename:'clip.flac'}]}]));
                return Response.json({prompt_id:'job'});
            case '/history/job':return Response.json({job:{status:{status_str:'success'},outputs}});
            case '/view':return new Response('');
            default:throw new Error('Unexpected URL '+url);
        }
    });
    await assert.rejects(api.runComfyWorkflow(flow,{settings,...line}),/空音频/);
    const batch=await api.runComfyWorkflow(flow,{settings,batch:[line,line]});
    assert.ok(batch.every(item=>item.status==='rejected' && /空音频/.test(item.reason.message)));
    assert.deepEqual(rows.map(r=>r.events.filter(e=>e.type==='error').length),[1,2]);
});
