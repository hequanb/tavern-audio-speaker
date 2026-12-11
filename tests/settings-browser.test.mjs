import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Run with TAS_BROWSER pointing to a Chromium executable. Use a separate profile
// and a loopback test host, including a real same-origin game/plugin frame.
test('manager navigation, raw tail and per-paragraph lookup in Chromium', {skip:!process.env.TAS_BROWSER,timeout:60000}, async()=>{
    const entry=await readFile(new URL('../index.js',import.meta.url));
    const style=await readFile(new URL('../style.css',import.meta.url));
    let finish,lastSpeechPayload,extractions=0,syntheses=0;
    const result=new Promise(r=>{finish=r;});
    const server=createServer((req,res)=>{
        if(req.url==='/index.js'||req.url==='/style.css'){
            res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css':'text/javascript');
            res.end(req.url.endsWith('.css')?style:entry);return;
        }
        if(req.url==='/v1/chat/completions'){
            req.resume();res.setHeader('Content-Type','application/json');
            const content=++extractions===1?'[{"id":0, "broken-field"???]':JSON.stringify([{id:0,speaker:'',language:'ja',tone:'轻声',
                tts:{text:'雨が上がった。',instructions:'句尾轻收'}}]);
            res.end(JSON.stringify({choices:[{message:{content}}]}));return;
        }
        if(req.url==='/v1/audio/speech'){
            let body='';req.on('data',s=>{body+=s;});req.on('end',()=>{
                syntheses++;const payload=JSON.parse(body);lastSpeechPayload=payload;
                if(payload.input!=='雨が上がった。'){res.writeHead(422);res.end();return;}
                const wav=Buffer.alloc(204);wav.write('RIFF');wav.writeUInt32LE(196,4);wav.write('WAVEfmt ',8);
                wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);
                wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);
                wav.writeUInt32LE(160,40);res.setHeader('Content-Type','audio/wav');res.end(wav);
            });return;
        }
        if(req.url==='/done'){
            let raw='';req.on('data',s=>{raw+=s;});req.on('end',()=>{res.end('ok');finish(JSON.parse(raw));});return;
        }
        res.setHeader('Content-Type','text/html; charset=utf-8');
        if(req.url==='/frame'){
            res.end('<link rel="stylesheet" href="/style.css"><div id="extensions_settings2"></div><section id="chat"><div class="mes" mesid="0"><div class="mes_text"><p>雨停了。</p></div></div></section>');return;
        }
        res.end('<iframe id="game" src="/frame"></iframe><script>'+ '('+browserChecks.toString()+')()'+'</script>');
    });
    const profile=await mkdtemp(join(tmpdir(),'tas-ui-browser-'));
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const url='http://127.0.0.1:'+server.address().port;
    const child=spawn(process.env.TAS_BROWSER,['--headless','--disable-gpu','--no-first-run','--disable-default-apps',
        '--disable-background-networking','--disable-sync','--disable-extensions','--user-data-dir='+profile,url],{stdio:'ignore',windowsHide:true});
    let timer;
    const stopped=new Promise(resolve=>child.once('close',resolve));
    try{
        const report=await Promise.race([result,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('browser smoke timed out')),45000);child.on('error',reject);})]);
        assert.equal(report.ok,true,report.error);assert.equal(extractions,2);assert.equal(syntheses,1);
        assert.equal(report.ttsText,lastSpeechPayload.input);assert.equal(report.instructions,lastSpeechPayload.instructions);
    }finally{
        clearTimeout(timer);child.kill();await stopped;server.closeAllConnections();await new Promise(r=>server.close(r));
        await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    }
});

async function browserChecks(){
    try{
        const frame=document.querySelector('#game');
        if(frame.contentDocument?.readyState!=='complete'||!frame.contentDocument.querySelector('#chat'))await new Promise(r=>frame.addEventListener('load',r,{once:true}));
        const win=frame.contentWindow,doc=win.document, bus=new Map(),ctx={chatId:'smoke',name2:'test',chat:[{mes:'雨停了。',name:'旁白',is_user:false,send_date:'today'}],
            extensionSettings:{},saveSettingsDebounced(){},eventTypes:{},eventSource:{
                on(k,fn){if(!bus.has(k))bus.set(k,new Set());bus.get(k).add(fn);},
                removeListener(k,fn){bus.get(k)?.delete(fn);},emit(k,data){for(const fn of bus.get(k)||[])fn(data);}
            }};
        win.SillyTavern={getContext:()=>ctx};
        const script=doc.createElement('script');script.type='module';script.textContent="import * as plugin from '/index.js';window.plugin=plugin;";doc.body.append(script);
        const wait=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,30));}throw Error('UI did not reach '+fn);};
        const check=(value,msg)=>{if(!value)throw Error(msg);};
        await wait(()=>win.plugin);win.plugin.onActivate();
        const sel=s=>doc.querySelector(s), panel=sel('[data-extension-id]');panel.open=true;
        const tab=label=>[...doc.querySelectorAll('.tas-manager-nav nav button')].find(b=>b.textContent===label).click();
        const pick=key=>{const s=sel('.tas-manager-nav select');s.value=key;s.dispatchEvent(new win.Event('change'));};
        const visible=key=>!sel('[data-manager-pane="'+key+'"]').hidden;
        check(visible('speech'),'first setup route');
        sel('[data-field="model"]').value='draft-preserved';
        tab('角色');pick('design');check(visible('design'),'voice design visible');check(sel('[data-field="edit"]').getClientRects().length,'shared actor selector visible');
        tab('朗读');pick('story');check(!sel('[data-manager-reader-save]').hidden,'save in reading view');
        tab('连接');check(sel('[data-field="model"]').value==='draft-preserved','draft lost');
        tab('调试');const toggle=sel('[data-on]');toggle.click();await wait(()=>!!sel('.tas-sentence-debug'));
        const request=(phase,more={})=>new Promise((resolve,reject)=>{
            const ch=new MessageChannel(),t=setTimeout(()=>reject(Error('debug bridge timeout')),2000);
            ch.port1.onmessage=e=>{clearTimeout(t);ch.port1.close();resolve(e.data);};
            win.postMessage({type:'aistudio-tts:story-reading:v1',phase,...more},location.origin,[ch.port2]);
        });
        check((await request('debug-enabled')).enabled,'probe not enabled');
        check((await request('debug',{floor:0,anchor:0,rows:['雨停了。']})).records.length===0,'expected missing historical log');
        check((await request('debug',{floor:0,anchor:0,rows:['别的回复。']})).error,'mismatched reply accepted');
        const badge=sel('.tas-sentence-debug');badge.open=true;await wait(()=>badge.textContent.includes('本句没有'));
        check(!ctx.chat[0].extra,'inspection wrote chat state');
        tab('连接');pick('speech');sel('[data-field="endpoint"]').value=location.origin+'/v1/audio/speech';
        sel('[data-field="defaultVoice"]').value='fixture';sel('[data-field="saveConnection"]').click();
        pick('extraction');
        const field=label=>[...sel('[data-manager-pane="extraction"]').querySelectorAll('label')].find(l=>l.firstChild.textContent===label).querySelector('input');
        field('提取 API 地址').value=location.origin+'/v1';
        field('提取模型').value='test-extractor';sel('[data-manager-reader-save] button').click();
        const play=()=>[...sel('.aistudio-story-tts').querySelectorAll('button')].find(b=>b.textContent==='朗读本楼').click();
        play();tab('调试');
        await wait(()=>!!sel('[data-errors] details'));
        const errorRow=sel('[data-errors] details');errorRow.open=true;
        await wait(()=>errorRow.textContent.includes('broken-field'));
        play();await wait(()=>sel('[data-all]').textContent.includes('tts.api'));
        const scope={floor:0,anchor:0,rows:['雨停了。']};
        let hit,spoken;
        for(let i=0;i<45;i++){
            hit=await request('debug',{...scope,detail:true});
            spoken=hit.lines.find(l=>l.stage==='tts.api' && l.state==='response' && l.ttsText==='雨が上がった。');
            if(spoken)break;
            await new Promise(r=>setTimeout(r,25));
        }
        check(spoken?.instructions?.includes('句尾轻收') && spoken?.tone==='轻声','per-line actual TTS: '+JSON.stringify(hit.lines));
        check(hit.records.filter(r=>r.events).length===1,'expanded more than one request');
        const failed=hit.records.find(r=>r.stage==='llm.story'&&r.error);
        const selected=await request('debug',{...scope,detail:true,requestId:failed.id});
        check(selected.selectedRequestId===failed.id && JSON.stringify(selected.records).includes('broken-field'),'raw failed model response missing');
        doc.querySelector('[data-limit]').value='1';doc.querySelector('[data-limit]').dispatchEvent(new win.Event('change'));
        await wait(()=>doc.querySelectorAll('[data-all] details').length===1);
        check((await request('debug',scope)).records.length>1,'tail filter deleted history');
        tab('连接');check(!sel('[data-all] details'),'hidden log pane retained expanded payloads');
        tab('调试');await wait(()=>!!sel('[data-all] details'));
        const mes=sel('#chat .mes');
        ctx.chat.push({...ctx.chat[0],extra:{},send_date:'next'});
        const beforeMove=sel('.tas-sentence-debug');mes.setAttribute('mesid','1');
        await wait(()=>sel('.tas-sentence-debug') && sel('.tas-sentence-debug')!==beforeMove);
        const moved=sel('.tas-sentence-debug');moved.open=true;await wait(()=>moved.textContent.includes('本句没有'));
        ctx.chat[1].mes='第一段。\n\n第二段。';sel('.mes_text').innerHTML='<p>第一段。</p>';
        await wait(()=>sel('.mes_text p + .tas-sentence-debug'));
        const later=doc.createElement('p');later.textContent='第二段。';sel('.mes_text').append(later);
        await wait(()=>later.nextElementSibling?.matches('.tas-sentence-debug'));
        toggle.click();await wait(()=>!sel('.tas-sentence-debug'));check(!(await request('debug-enabled')).enabled,'probe still enabled');
        win.plugin.onDeactivate();check(!sel('[data-extension-id]'),'leaked settings after unmount');
        win.plugin.onActivate();check(doc.querySelectorAll('.tas-manager-nav').length===1,'duplicate nav after remount');
        await fetch('/done',{method:'POST',body:JSON.stringify({ok:true,ttsText:spoken.ttsText,instructions:spoken.instructions})});
    }catch(e){await fetch('/done',{method:'POST',body:JSON.stringify({ok:false,error:String(e.stack||e)})});}
}
