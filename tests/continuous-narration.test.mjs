import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const entry=await readFile(new URL('../index.js',import.meta.url),'utf8');
const {openStoryPipeline,readerDefaults}=new Function(entry.split('export function onActivate')[0]+
    '\nreturn {openStoryPipeline,readerDefaults};')();

function environment(t,{maxChars=70,archive=false,llm=false}={}){
    const clips=new Map(),records=new Map(),archives=new Map(),speech=[],analysis=[];
    const library={
        record:key=>records.get(key),saveRecord:(key,value)=>records.set(key,structuredClone(value)),
        hasClip:key=>clips.has(key),clip:key=>clips.get(key),saveClip:(key,blob)=>clips.set(key,blob)
    };
    if(archive)Object.assign(library,{
        pinStory(){},readStoryArchive:(_,mode)=>archives.get(mode),
        saveStoryArchive({records,staged,mode}){
            for(const [hash,blob] of staged)clips.set(hash,blob);
            archives.set(mode,structuredClone(records));
            return 'saved';
        }
    });
    t.mock.method(globalThis,'fetch',async(url,request)=>{
        const body=JSON.parse(request.body);
        if(new URL(url).host==='model.test'){
            const units=JSON.parse(body.messages[1].content).paragraphs;
            analysis.push(units);
            return Response.json({choices:[{message:{content:JSON.stringify(units.map(({id,speaker,text})=>({
                id,speaker,language:text.startsWith('雨')?'ja':'zh',tone:'当句语气'+id,
                tts:{instructions:'演法'+id,text:text==='雨停。'?'雨がやんだ。':text}
            })))}}]});
        }
        speech.push(body);
        return new Response('RIFF....WAVE'+body.input,{headers:{'content-type':'audio/wav'}});
    });
    const cfg={...readerDefaults,maxChars,concurrency:1,continuousNarration:'on',extractor:llm?'http':'off',
        llmUrl:llm?'https://model.test/v1':'',llmModel:llm?'fixture':''};
    const settings={transport:'speech',model:'fixture',voice:'narrator',endpoint:'https://speech.test/v1/audio/speech',profiles:[]};
    async function open(pieces,overrides={},options={}){
        const source={floor:1,identity:['save','reply-a'],pieces,...(archive && {archive:{key:'reply-a'}})};
        return openStoryPipeline(source,{settings,signal:new AbortController().signal,cfg:{...cfg,...overrides},
            library,getContext:()=>({}),rememberPeople(){}},options);
    }
    async function play(reader,count){
        const performance=[];
        for(let i=0;i<count;){
            const track=await reader.group(i);
            for(const [n,row] of track.chunks.entries()){
                performance.push((await (await track.get(n)).slice(12).text()));
                track.release(n);
            }
            i=(track.chunks.at(-1).narrationSpan?.[1] ?? i)+1;
        }
        await reader.complete;await reader.archiveResult;
        return performance;
    }
    return {open,play,speech,analysis,archives,records,clips};
}
const piece=text=>({name:'',text});

test('whole-story narration groups only adjacent narrator paragraphs within the TTS limit',async t=>{
    const {open,play,speech}=environment(t,{maxChars:7});
    assert.equal(readerDefaults.continuousNarration,'off');
    const pieces=[...['天黑。','起风。','灯灭。'].map(piece),{name:'路人',text:'等等！'},piece('潮升。'),piece('帆落。')];
    const joined=['天黑。\n起风。','灯灭。','等等！','潮升。\n帆落。'];
    assert.deepEqual(await play(await open(pieces),pieces.length),joined);
    assert.deepEqual(speech.map(call=>call.input).sort(),joined.slice().sort());
    assert.deepEqual(await play(await open(pieces,{continuousNarration:'off'}),pieces.length),pieces.map(p=>p.text));
});

test('grouped archive resolves member anchors, replays with zero new requests and keeps exact paragraph playback separate',async t=>{
    const {open,play,speech,archives}=environment(t,{archive:true});
    const pieces=['天黑。','起风。'].map(piece);
    const first=await open(pieces);
    assert.deepEqual(await play(first,2),['天黑。\n起风。']);
    const records=Object.values(archives.get('original-continuous'));
    assert.equal(records.filter(r=>r.chunks).length,1);
    assert.deepEqual(records.find(r=>r.chunks).chunks[0].narrationSources.map(r=>r.sourceText),['天黑。','起风。']);
    assert.equal(records.filter(r=>r.narrationOwner).length,1);
    const stored=await open(pieces,{}, {archived:true});
    const second=await stored.group(1);
    assert.deepEqual(second.chunks[0].narrationSpan,[0,1]);
    assert.equal(await (await second.get(0)).slice(12).text(),'天黑。\n起风。');
    assert.deepEqual(await play(await open(pieces),2),['天黑。\n起风。']);
    assert.equal(speech.length,1);
    const exact=await open(pieces,{continuousNarration:'off'},{startAnchor:1});
    const track=await exact.group(1);
    assert.equal(await (await track.get(0)).slice(12).text(),'起风。');
    await exact.archiveResult;
    assert.deepEqual([...archives.keys()].sort(),['original','original-continuous']);
    const edited=[piece('有潮声。'),...pieces];
    assert.deepEqual(await play(await open(edited),3),['有潮声。\n天黑。\n起风。']);
    assert.deepEqual(await play(await open(edited,{maxChars:5}),3),edited.map(p=>p.text));
});

test('grouping uses model attribution, rendered speech and opening direction, not original text labels alone',async t=>{
    const {open,play,speech,analysis}=environment(t,{llm:true});
    const pieces=['雾散。','风停。','雨停。'].map(piece);
    assert.deepEqual(await play(await open(pieces),3),['雾散。\n风停。','雨がやんだ。']);
    assert.equal(analysis.length,1);
    assert.match(speech.find(r=>r.input.includes('风停')).instructions,/演法0$/u);
});


test('same-language narration stays together across incremental extraction batches',async t=>{
    const {open,play,analysis,speech}=environment(t,{llm:true});
    const pieces=['天黑。','起风。','灯灭。','帆落。'].map(piece);
    const reader=await open(pieces,{storyTextChars:3,maxChars:11});
    assert.deepEqual(await play(reader,4),['天黑。\n起风。\n灯灭。','帆落。']);
    assert.equal(analysis.length,4);
    assert.equal(speech.length,2);
});

test('stored-only playback after switching layout uses an existing whole-reply recording without any API calls',async t=>{
    for(const archive of [false,true]){
        for(const firstMode of ['on','off']){
            await t.test('archive '+archive+', initially '+firstMode,async sub=>{
                const {open,play,speech}=environment(sub,{archive});
                const pieces=['云低。','雾散。'].map(piece);
                const first=await play(await open(pieces,{continuousNarration:firstMode}),2);
                assert.equal(first.length,firstMode==='on'?1:2);
                const calls=speech.length;
                const opposite=firstMode==='on'?'off':'on';
                assert.deepEqual(await play(await open(pieces,{continuousNarration:opposite},{archived:true}),2),first);
                assert.equal(speech.length,calls);
            });
        }
    }
});

test('stored-only playback selects a complete alternate when only the first preferred paragraph was saved',async t=>{
    const {open,play,speech,records}=environment(t);
    const pieces=[piece('雨歇。'),piece('夜深。')];
    const continuous=await play(await open(pieces),2);
    await play(await open(pieces,{continuousNarration:'off'}),2);
    const interrupted=[...records].find(([,r])=>r.chunks?.[0].text==='夜深。');
    assert.ok(interrupted);
    records.delete(interrupted[0]);
    const count=speech.length;
    const replay=await open(pieces,{continuousNarration:'off'},{archived:true});
    assert.deepEqual(await play(replay,2),continuous);
    assert.equal(speech.length,count);
});

test('stored replay recovers the other layout when an indexed audio file is missing',async t=>{
    const {open,play,speech,archives,clips}=environment(t,{archive:true});
    const pieces=[piece('雨歇。'),piece('夜深。')];
    const grouped=await play(await open(pieces),2);
    await play(await open(pieces,{continuousNarration:'off'}),2);
    const second=Object.values(archives.get('original')).find(row=>row.chunks?.[0].text==='夜深。');
    assert.ok(clips.delete(second.hashes[0]));
    const calls=speech.length;
    const reader=await open(pieces,{continuousNarration:'off'},{archived:true});
    assert.deepEqual(await play(reader,2),grouped);
    assert.equal(speech.length,calls);
});
