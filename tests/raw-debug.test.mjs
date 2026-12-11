import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const code=await readFile(new URL('../index.js',import.meta.url),'utf8');
const api=new Function(code.slice(0,code.indexOf('export function onActivate'))+
    '\nreturn {use:j=>{rawDebugLive=j},extractPlan,readingModel,debugClean,renderSpeech,debugAnchors,queryRawDebug};')();

function capture(){
    const rows=[];
    api.use({enabled:true,begin(stage,scope,anchors=[],meta){
        const row={stage,scope,anchors,meta,events:[]};rows.push(row);
        return {add(type,data,err,secrets,omitted){row.events.push({type,data:api.debugClean(data,secrets,omitted),err});}};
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
