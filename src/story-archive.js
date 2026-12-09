export function emptyStoryArchive(){
    return {sequence:0,floors:{}};
}

export function storyArchiveEntries(archive){
    return Object.values(archive.floors).flatMap(floor=>Object.values(floor.replies).flatMap(Object.values));
}

function storyClipHashes(floors){
    const hashes=new Set();
    for(const floor of floors)for(const modes of Object.values(floor.replies))
        for(const entry of Object.values(modes))for(const hash of entry.hashes)hashes.add(hash);
    return hashes;
}

export function planStoryArchive(archive,clips,change,options,pinned,legacyHashes){
    const next=structuredClone(archive);
    const {key,chat,floorId}=change.floor;
    const existing=next.floors[key];
    const floor=existing || {chat,floorId,order:0,replies:{}};
    const deletedReplies=[];
    if(change.liveReplies){
        for(const reply of Object.keys(floor.replies))if(!change.liveReplies.has(reply)){
            deletedReplies.push(...Object.values(floor.replies[reply]));
            delete floor.replies[reply];
        }
    }
    const limit=options.maxMiB ? options.maxMiB*1048576 : Infinity;
    if(change.entry){
        if(change.entry.hashes.some(hash=>!clips.has(hash)))return {status:'missing'};
        const modes=floor.replies[change.reply] || {};
        modes[change.mode]=change.entry;
        floor.replies[change.reply]=modes;
        floor.order=++next.sequence;
        next.floors[key]=floor;
    }else if(existing && !Object.keys(floor.replies).length)delete next.floors[key];
    else if(!existing || Object.keys(floor.replies).length===Object.keys(archive.floors[key].replies).length)
        return {status:'unchanged'};

    const bytes=hashes=>[...hashes].reduce((sum,hash)=>sum+(clips.get(hash)?.size || 0),0);
    if(change.entry && bytes(storyClipHashes([floor]))>limit)return {status:'oversize'};
    const oldest=Object.entries(next.floors).sort((a,b)=>a[1].order-b[1].order);
    const counts=new Map();
    for(const [,item] of oldest)for(const hash of storyClipHashes([item]))counts.set(hash,(counts.get(hash)||0)+1);
    let used=bytes(counts.keys()), count=oldest.length;
    if(change.entry)for(const [id,item] of oldest){
        if((!options.maxFloors || count<=options.maxFloors) && used<=limit)break;
        if(id===key || pinned.has(id))continue;
        for(const hash of storyClipHashes([item])){
            const refs=counts.get(hash)-1;
            if(refs)counts.set(hash,refs);
            else {counts.delete(hash);used-=clips.get(hash)?.size || 0;}
        }
        delete next.floors[id];
        count--;
    }
    if(change.entry && ((options.maxFloors && count>options.maxFloors) || used>limit))return {status:'busy'};

    const removedClips=new Set([...storyClipHashes(Object.values(archive.floors))]
        .filter(hash=>!counts.has(hash) && !legacyHashes.has(hash)));
    // Older recordings and external dialogue retain their clip cache until space is needed.
    if(change.entry){
        const loose=[...clips].filter(([hash])=>!counts.has(hash) && !removedClips.has(hash))
            .sort((a,b)=>a[1].created-b[1].created || a[0].localeCompare(b[0]));
        let total=used+loose.reduce((sum,[,clip])=>sum+clip.size,0);
        for(const [hash,clip] of loose){
            if(total<=limit)break;
            removedClips.add(hash);
            total-=clip.size;
        }
    }
    const kept=storyArchiveEntries(next);
    const snapshots=new Set(kept.map(entry=>entry.snapshot));
    const progress=new Set(kept.map(entry=>entry.progressKey));
    const removed=storyArchiveEntries(archive).filter(entry=>!snapshots.has(entry.snapshot));
    return {status:'saved',archive:next,removedClips,
        removedSnapshots:removed.map(entry=>entry.snapshot),
        removedProgress:[...new Set(deletedReplies.map(entry=>entry.progressKey).filter(key=>key && !progress.has(key)))]};
}
