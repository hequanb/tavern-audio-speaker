export function emptyStoryArchive(){
    return {sequence:0,replies:{}};
}

export function storyReplyKey(chat,replyId){
    return JSON.stringify([chat,replyId]);
}

export function normalizeStoryArchive(archive){
    if(!archive)return emptyStoryArchive();
    if(archive.replies)return archive;
    const {floors, ...rest}=archive;
    const replies={};
    // Older indexes only recorded one order per floor. Keep that order for its replies.
    for(const floor of Object.values(floors || {}).sort((a,b)=>a.order-b.order)){
        for(const [replyId,modes] of Object.entries(floor.replies)){
            const key=storyReplyKey(floor.chat,replyId);
            replies[key]={order:floor.order,modes:{...replies[key]?.modes,...modes}};
        }
    }
    return {...rest,replies};
}

export function storyArchiveEntries(archive){
    return Object.values(archive.replies).flatMap(reply=>Object.values(reply.modes));
}

function storyClipHashes(replies){
    const hashes=new Set();
    for(const reply of replies)for(const entry of Object.values(reply.modes))
        for(const hash of entry.hashes)hashes.add(hash);
    return hashes;
}

export function planStoryArchive(archive,clips,change,options,pinned,legacyHashes){
    const next=structuredClone(archive);
    const {replyKey,mode,entry}=change;
    if(entry.hashes.some(hash=>!clips.has(hash)))return {status:'missing'};
    const modes={...next.replies[replyKey]?.modes,[mode]:entry};
    const reply=next.replies[replyKey]={order:++next.sequence,modes};
    const limit=options.maxMiB ? options.maxMiB*1048576 : Infinity;
    const bytes=hashes=>[...hashes].reduce((sum,hash)=>sum+(clips.get(hash)?.size || 0),0);
    if(bytes(storyClipHashes([reply]))>limit)return {status:'oversize'};
    const oldest=Object.entries(next.replies).sort((a,b)=>a[1].order-b[1].order);
    const counts=new Map();
    for(const [,item] of oldest)for(const hash of storyClipHashes([item]))counts.set(hash,(counts.get(hash)||0)+1);
    let used=bytes(counts.keys()), count=oldest.length;
    for(const [id,item] of oldest){
        if((!options.maxReplies || count<=options.maxReplies) && used<=limit)break;
        if(id===replyKey || pinned.has(id))continue;
        for(const hash of storyClipHashes([item])){
            const refs=counts.get(hash)-1;
            if(refs)counts.set(hash,refs);
            else {counts.delete(hash);used-=clips.get(hash)?.size || 0;}
        }
        delete next.replies[id];
        count--;
    }
    if((options.maxReplies && count>options.maxReplies) || used>limit)return {status:'busy'};

    const removedClips=new Set([...storyClipHashes(Object.values(archive.replies))]
        .filter(hash=>!counts.has(hash) && !legacyHashes.has(hash)));
    // Older recordings and external dialogue retain their clip cache until space is needed.
    const loose=[...clips].filter(([hash])=>!counts.has(hash) && !removedClips.has(hash))
        .sort((a,b)=>a[1].created-b[1].created || a[0].localeCompare(b[0]));
    let total=used+loose.reduce((sum,[,clip])=>sum+clip.size,0);
    for(const [hash,clip] of loose){
        if(total<=limit)break;
        removedClips.add(hash);
        total-=clip.size;
    }
    const snapshots=new Set(storyArchiveEntries(next).map(entry=>entry.snapshot));
    const removed=storyArchiveEntries(archive).filter(entry=>!snapshots.has(entry.snapshot));
    return {status:'saved',archive:next,removedClips,removedSnapshots:removed.map(entry=>entry.snapshot)};
}
