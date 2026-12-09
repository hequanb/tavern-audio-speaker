import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {emptyStoryArchive,planStoryArchive} from '../src/story-archive.js';

const MiB=1024*1024;
const clip=(size,created=1)=>({size:size*MiB,created});
const floor=floorId=>({key:floorId,chat:'archive',floorId});
const entry=(id,...hashes)=>({snapshot:id,hashes,progressKey:'progress-'+id});
const change=(id,reply,...hashes)=>({floor:floor(id),reply,mode:'original',entry:entry(reply,...hashes)});
function apply(archive,clips,request,options={},pins=[]){
    return planStoryArchive(archive,clips,request,options,new Set(pins),new Set());
}

test('story archive evicts a complete floor in commit order, even with tied clip times',()=>{
    const clips=new Map([['a',clip(30)],['b',clip(35)],['c',clip(50)]]);
    let archive=emptyStoryArchive();
    for(const id of ['a','b'])archive=apply(archive,clips,change(id,id,id),{maxMiB:100}).archive;
    const result=apply(archive,clips,change('c','c','c'),{maxMiB:100});
    assert.equal(result.status,'saved');
    assert.deepEqual(Object.keys(result.archive.floors),['b','c']);
    assert.deepEqual([...result.removedClips],['a']);
    assert.deepEqual(result.removedSnapshots,['a']);
    assert.deepEqual(result.removedProgress,[]);
});

test('a floor takes one slot for all swipes, and shared clips survive until their last floor is gone',()=>{
    const clips=new Map([['shared',clip(20)],['a',clip(5)],['b',clip(5)]]);
    let archive=emptyStoryArchive();
    for(const req of [change('first','one','shared'),change('first','two','a'),change('second','three','shared')])
        archive=apply(archive,clips,req,{maxFloors:2}).archive;
    assert.deepEqual(Object.keys(archive.floors.first.replies),['one','two']);
    const result=apply(archive,clips,change('third','four','b'),{maxFloors:2});
    assert.deepEqual(Object.keys(result.archive.floors),['second','third']);
    assert.deepEqual([...result.removedClips],['a']);
    assert.deepEqual(result.removedSnapshots,['one','two']);
});

test('deleting a swipe removes only its archive and progress; a pinned or oversized addition keeps older archives',()=>{
    const clips=new Map([['a',clip(20)],['b',clip(35)],['large',clip(110)]]);
    let archive=emptyStoryArchive();
    for(const id of ['a','b'])archive=apply(archive,clips,change('first',id,id)).archive;
    assert.equal(apply(archive,clips,change('second','c','large'),{maxMiB:100}).status,'oversize');
    assert.equal(apply(archive,clips,change('second','c','b'),{maxFloors:1},['first']).status,'busy');
    const result=apply(archive,clips,{floor:floor('first'),liveReplies:new Set(['b'])});
    assert.deepEqual(Object.keys(result.archive.floors.first.replies),['b']);
    assert.deepEqual(result.removedProgress,['progress-a']);
    assert.deepEqual([...result.removedClips],['a']);
    assert.deepEqual(Object.keys(archive.floors.first.replies),['a','b']);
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
