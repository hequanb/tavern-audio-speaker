import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {emptyStoryArchive,normalizeStoryArchive,planStoryArchive,storyReplyKey} from '../src/story-archive.js';

const MiB=1024*1024;
const clip=(size,created=1)=>({size:size*MiB,created});
const key=reply=>storyReplyKey('archive',reply);
const entry=(id,...hashes)=>({snapshot:id,hashes,progressKey:'progress-'+id});
const change=(reply,...hashes)=>({replyKey:key(reply),mode:'original',entry:entry(reply,...hashes)});
function apply(archive,clips,request,options={},pins=[]){
    return planStoryArchive(archive,clips,request,options,new Set(pins),new Set());
}

test('replies are evicted in commit order, even with tied clip times',()=>{
    const clips=new Map([['a',clip(30)],['b',clip(35)],['c',clip(50)]]);
    let archive=emptyStoryArchive();
    for(const id of ['a','b'])archive=apply(archive,clips,change(id,id),{maxMiB:100}).archive;
    const result=apply(archive,clips,change('c','c'),{maxMiB:100});
    assert.equal(result.status,'saved');
    assert.deepEqual(Object.keys(result.archive.replies),['b','c'].map(key));
    assert.deepEqual([...result.removedClips],['a']);
    assert.deepEqual(result.removedSnapshots,['a']);
});

test('same-floor replies from the old index stay readable and are evicted independently',()=>{
    const a=entry('a','clip-a'), b=entry('b','clip-b');
    const oldArchive={sequence:5,consumed:['old-recording'],floors:{first:{
        chat:'archive',floorId:'first',order:5,replies:{a:{original:a},b:{original:b}}
    }}};
    const archive=normalizeStoryArchive(oldArchive);
    assert.deepEqual(archive.replies[key('a')].modes.original,a);
    assert.deepEqual(archive.replies[key('b')].modes.original,b);
    assert.deepEqual(archive.consumed,oldArchive.consumed);
    const clips=new Map([['clip-a',clip(60)],['clip-b',clip(15)],['new-b',clip(45)]]);
    const result=apply(archive,clips,change('b','new-b'),{maxMiB:100});
    assert.equal(result.status,'saved');
    assert.equal(result.archive.sequence,6);
    assert.deepEqual(Object.keys(result.archive.replies),[key('b')]);
    assert.deepEqual([...result.removedClips],['clip-a','clip-b']);
    assert.equal(archive.replies[key('a')].modes.original.progressKey,'progress-a');
});

test('each reply uses one slot and shared clips survive while any retained reply uses them',()=>{
    const clips=new Map([['shared',clip(20)],['a',clip(5)],['b',clip(5)]]);
    let archive=emptyStoryArchive();
    for(const request of [change('a','shared','a'),change('b','shared'),change('c','b')]){
        const result=apply(archive,clips,request,{maxReplies:2});
        if(request.replyKey===key('c'))assert.deepEqual([...result.removedClips],['a']);
        archive=result.archive;
    }
    assert.deepEqual(Object.keys(archive.replies),['b','c'].map(key));
});

test('pinned replies and insufficient space for one complete reply preserve existing recordings',()=>{
    const clips=new Map([['a',clip(20)],['b',clip(35)],['large',clip(110)]]);
    const archive=apply(emptyStoryArchive(),clips,change('a','a')).archive;
    assert.equal(apply(archive,clips,change('b','large'),{maxMiB:100}).status,'oversize');
    assert.equal(apply(archive,clips,change('b','b'),{maxReplies:1},[key('a')]).status,'busy');
    const result=apply(archive,clips,change('b','b'),{maxReplies:1});
    assert.equal(result.status,'saved');
    assert.deepEqual(Object.keys(result.archive.replies),[key('b')]);
    assert.deepEqual(Object.keys(archive.replies),[key('a')]);
});

test('swipe extra keeps a reply identity across deletion and gives a copied alternative a fresh ID',async()=>{
    const code=await readFile(new URL('../index.js',import.meta.url),'utf8');
    const {captureStoryStamp,storyMessageIdentity}=new Function(code.slice(0,code.indexOf('export function onActivate'))+
        '\nreturn {captureStoryStamp,storyMessageIdentity};')();
    const message={mes:'A',swipe_id:0,swipes:['A','B'],swipe_info:[{extra:{keep:true}},{extra:{}}],extra:{keep:true}};
    let persisted;
    const context={saveChat(){persisted=structuredClone(message);}};
    const a=captureStoryStamp(context,message);
    await a.ready;
    message.swipe_id=1;message.mes='B';message.extra={...message.swipe_info[0].extra};
    message.swipe_info[1]={extra:structuredClone(message.extra)};
    const b=captureStoryStamp(context,message);
    await b.ready;
    assert.equal(a.stamp.floorId,b.stamp.floorId);
    assert.notEqual(a.stamp.replyId,b.stamp.replyId);
    assert.equal(persisted.swipe_info[0].extra.keep,true);
    const before=storyMessageIdentity('save',persisted,8);
    persisted.swipe_info.splice(0,1);persisted.swipes.splice(0,1);persisted.swipe_id=0;
    assert.deepEqual(storyMessageIdentity('save',persisted,7),before);
    assert.equal(message.mes,'B');
});
