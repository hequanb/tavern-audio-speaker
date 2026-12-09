import { emptyStoryArchive, storyArchiveEntries, planStoryArchive } from './story-archive.js';

export async function readingHash(value) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function openReadingLibrary(view, onDirectoryBlocked = () => {}, onStorageError = () => {}) {
    let database;
    let directory;
    let blockedDirectory = '';
    const db = () => database ||= new Promise((resolve, reject) => {
        const req = view.indexedDB.open('tavern-tts-library', 1);
        req.onupgradeneeded = () => {
            const clips = req.result.createObjectStore('clips', { keyPath:'key' });
            clips.createIndex('created', 'created');
            req.result.createObjectStore('records');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { database = undefined; reject(req.error); };
    });
    async function transaction(table, mode, action) {
        const database = await db();
        return new Promise((resolve, reject) => {
            const tx = database.transaction(table, mode);
            const result = action(tx.objectStore(Array.isArray(table)?table[0]:table));
            tx.oncomplete = () => resolve(result?.result);
            tx.onabort = tx.onerror = () => reject(tx.error || new Error('音频库写入失败。'));
        });
    }
    const remember = (key, value) => transaction('records','readwrite',s => s.put(value,key));
    const legacyRange=()=> (view.IDBKeyRange || globalThis.IDBKeyRange)?.bound('recording-','recording-\uffff') || null;
    function accessDenied(error) {
        return error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
    }
    function useSiteForSession(folder) {
        blockedDirectory = folder.name || 'Tavern Audio Speaker 录音库';
        directory = null;
        onDirectoryBlocked();
    }
    const ready = transaction('records','readonly',s => s.get('directory')).then(async handle => {
        directory = handle;
        if (!handle?.queryPermission) return;
        try {
            if (await handle.queryPermission({mode:'readwrite'}) === 'granted') return;
        } catch (error) {
            if (!accessDenied(error)) throw error;
        }
        useSiteForSession(handle);
    });
    ready.catch(onStorageError);
    async function withStorage(onDisk, onSite) {
        try {return await accessStorage(onDisk,onSite);}
        catch(error){onStorageError(error);throw error;}
    }
    async function accessStorage(onDisk,onSite) {
        await ready;
        const folder = directory;
        if (folder) {
            try { return await onDisk(folder); }
            catch (error) {
                if (!accessDenied(error)) throw error;
                if (directory === folder) useSiteForSession(folder);
                else if (directory) throw new DOMException('录音位置已更改。','AbortError');
            }
        }
        return onSite();
    }
    const audioTypes = {'audio/wav':'wav','audio/x-wav':'wav','audio/mpeg':'mp3','audio/ogg':'ogg','audio/flac':'flac','audio/mp4':'m4a','audio/webm':'webm','audio/aac':'aac'};
    const audioExtensions = [...new Set([...Object.values(audioTypes),'audio'])];
    async function diskRead(name, folder) {
        try { return await (await folder.getFileHandle(name)).getFile(); }
        catch (err) { if (err.name !== 'NotFoundError') throw err; }
    }
    async function diskWrite(name, value, folder) {
        const file = await folder.getFileHandle(name,{create:true});
        const writer = await file.createWritable();
        try { await writer.write(value); await writer.close(); }
        catch (err) { await writer.abort().catch(() => {}); throw err; }
    }
    function removeHashes(record, removed) {
        if (!record?.hashes) return false;
        let changed=false;
        for (const [index,hash] of Object.entries(record.hashes)) {
            if (removed.has(hash)) { delete record.hashes[index]; changed=true; }
        }
        return changed;
    }
    async function diskClip(key,folder) {
        for (const ext of audioExtensions) {
            const file=await diskRead('clip-'+key+'.'+ext,folder);
            if (file) return file;
        }
    }
    const archiveKey='story-archive-v1';
    const pinPrefix='tavern-tts-floor:';
    const locks=view.navigator?.locks;
    const localPins=new Map();
    const deferredStories=new Map();
    let drainingStories=false;
    let storageTail=Promise.resolve();
    function withDiskLock(action) {
        if(locks)return locks.request('tavern-tts-disk',action);
        const result=storageTail.then(action);
        storageTail=result.catch(()=>{});
        return result;
    }
    function pinStory(key,signal) {
        return withDiskLock(async()=>{
            signal.throwIfAborted();
            if(locks?.query){
                const entered=Promise.withResolvers(), released=Promise.withResolvers();
                const release=()=>released.resolve();
                locks.request(pinPrefix+key,{mode:'shared'},()=>{
                    entered.resolve();
                    return released.promise;
                }).then(drainStories,entered.reject);
                await entered.promise;
                if(signal.aborted)release();
                else signal.addEventListener('abort',release,{once:true});
                return;
            }
            localPins.set(key,(localPins.get(key)||0)+1);
            signal.addEventListener('abort',()=>{
                const count=localPins.get(key)-1;
                if(count)localPins.set(key,count);
                else localPins.delete(key);
                void drainStories();
            },{once:true});
        });
    }
    async function pinnedStories(){
        if(!locks?.query)return new Set(localPins.keys());
        const {held}=await locks.query();
        return new Set(held.filter(lock=>lock.name.startsWith(pinPrefix)).map(lock=>lock.name.slice(pinPrefix.length)));
    }
    async function diskArchive(folder){
        const file=await diskRead(archiveKey+'.json',folder);
        return file?.size ? JSON.parse(await file.text()) : emptyStoryArchive();
    }
    const archiveHashes=archive=>new Set(storyArchiveEntries(archive).flatMap(entry=>entry.hashes));
    function archivePlan(archive,clips,change,options,pinned,legacyHashes){
        const writes=new Map();
        const needed=new Set(change.entry?.hashes);
        for(const [hash,blob] of change.staged || []){
            if(!needed.has(hash) || clips.has(hash))continue;
            clips.set(hash,{size:blob.size,created:Date.now(),names:[]});
            writes.set(hash,blob);
        }
        return {...planStoryArchive(archive,clips,change,options,pinned,legacyHashes),writes};
    }
    async function writeDiskClip(key,blob,folder){
        const suffix=audioTypes[blob.type.split(';')[0]] || 'audio';
        const name='clip-'+key+'.'+suffix;
        await diskWrite(name,blob,folder);
        return name;
    }
    async function diskArchiveChange(folder,change,options,pinned){
        const archive=await diskArchive(folder);
        const clips=new Map(),legacyHashes=new Set(),snapshots=[];
        const consumed=new Set([...(archive.consumed || []),...(change.legacyRecordings || [])]);
        const legacyFiles=[];
        for await(const [name,handle] of folder.entries()){
            const match=/^clip-([a-f0-9]{64})\.(?:wav|mp3|ogg|flac|m4a|webm|aac|audio)$/u.exec(name);
            if(match){
                const file=await handle.getFile();
                const row=clips.get(match[1]) || {size:0,created:file.lastModified,names:[]};
                row.size+=file.size;
                row.names.push(name);
                clips.set(match[1],row);
            }else if(/^recording-[a-f0-9]{64}\.json$/u.test(name)){
                if(consumed.has(name.slice(0,-5))){legacyFiles.push(name);continue;}
                const data=JSON.parse(await (await handle.getFile()).text());
                for(const hash of Object.values(data.hashes || {}))legacyHashes.add(hash);
            }else if(/^story-snapshot-[\da-f-]+\.json$/u.test(name))snapshots.push(name);
        }
        const plan=archivePlan(archive,clips,change,options,pinned,legacyHashes);
        if(plan.status!=='saved')return plan.status;
        plan.archive.consumed=legacyFiles.map(name=>name.slice(0,-5));
        if(change.valid && !change.valid())return 'stale';
        const written=[];
        let committed=false;
        try{
            for(const [hash,blob] of plan.writes)written.push(await writeDiskClip(hash,blob,folder));
            if(change.entry){
                const name=change.entry.snapshot+'.json';
                written.push(name);
                await diskWrite(name,JSON.stringify(change.records),folder);
            }
            if(change.valid && !change.valid())return 'stale';
            await diskWrite(archiveKey+'.json',JSON.stringify(plan.archive),folder);
            committed=true;
        }finally{
            if(!committed)for(const name of written)await folder.removeEntry(name).catch(onStorageError);
        }
        const visible=new Set(storyArchiveEntries(plan.archive).map(entry=>entry.snapshot+'.json'));
        // A crash before the index switch leaves files unreachable. Remove them after the next successful switch.
        for(const name of snapshots)if(!visible.has(name))await folder.removeEntry(name).catch(onStorageError);
        for(const name of legacyFiles)await folder.removeEntry(name).catch(onStorageError);
        for(const hash of plan.removedClips)
            for(const name of clips.get(hash)?.names || [])await folder.removeEntry(name).catch(onStorageError);
        for(const key of plan.removedProgress)await folder.removeEntry(key+'.json').catch(()=>{});
        return 'saved';
    }
    function browserArchiveChange(change,options,pinned){
        return transaction(['records','clips'],'readwrite',records=>{
            const clips=records.transaction.objectStore('clips');
            const sizes=new Map(),legacyHashes=new Set();
            let archive=emptyStoryArchive(), remaining=3, status;
            function plan(){
                if(--remaining)return;
                const result=archivePlan(archive,sizes,change,options,pinned,legacyHashes);
                status=result.status;
                if(status!=='saved')return;
                if(change.valid && !change.valid()){status='stale';return;}
                for(const [key,blob] of result.writes)clips.put({key,blob,size:blob.size,created:Date.now()});
                if(change.entry)records.put(change.records,change.entry.snapshot);
                records.put(result.archive,archiveKey);
                for(const key of change.legacyRecordings || [])records.delete(key);
                for(const key of result.removedSnapshots)records.delete(key);
                for(const key of result.removedProgress)records.delete(key);
                for(const hash of result.removedClips)clips.delete(hash);
            }
            const scan=clips.openCursor();
            scan.onsuccess=()=>{
                const row=scan.result;
                if(!row)return plan();
                sizes.set(row.key,{size:row.value.size,created:row.value.created});
                row.continue();
            };
            const stored=records.get(archiveKey);
            stored.onsuccess=()=>{archive=stored.result || emptyStoryArchive();plan();};
            const indices=records.openCursor(legacyRange());
            indices.onsuccess=()=>{
                const row=indices.result;
                if(!row)return plan();
                if(String(row.key).startsWith('recording-') && !change.legacyRecordings?.has(row.key))
                    for(const hash of Object.values(row.value.hashes || {}))legacyHashes.add(hash);
                row.continue();
            };
            return {get result(){return status;}};
        });
    }
    async function changeStoryArchive(change,options={}){
        return withDiskLock(async()=>{
            if(change.valid && !change.valid())return 'stale';
            const pinned=await pinnedStories();
            const key=change.entry && JSON.stringify([change.floor.key,change.reply,change.mode]);
            const result=await withStorage(async folder=>{
                if(!change.entry && !hasDeletedReplies(await diskArchive(folder),change))return 'unchanged';
                return diskArchiveChange(folder,change,options,pinned);
            },async()=>{
                if(!change.entry && !hasDeletedReplies(await transaction('records','readonly',s=>s.get(archiveKey)),change))
                    return 'unchanged';
                return browserArchiveChange(change,options,pinned);
            });
            if(key){
                if(result==='busy')deferredStories.set(key,{change,options});
                else deferredStories.delete(key);
            }
            return result;
        });
    }
    function hasDeletedReplies(archive,change){
        const floor=archive?.floors[change.floor.key];
        return floor && Object.keys(floor.replies).some(reply=>!change.liveReplies.has(reply));
    }
    async function drainStories(){
        if(drainingStories || !deferredStories.size)return;
        drainingStories=true;
        try{
            for(const [key,{change,options}] of [...deferredStories]){
                if(change.valid && !change.valid()){deferredStories.delete(key);continue;}
                const result=await changeStoryArchive(change,options).catch(()=>{deferredStories.delete(key);return 'failed';});
                if(result && result!=='busy')change.staged?.clear();
            }
        }finally{drainingStories=false;}
    }
    async function checkedDiskRecording(value,folder) {
        const recording={...value,hashes:{...value.hashes}};
        const removed=new Set();
        for (const hash of new Set(Object.values(recording.hashes))) {
            if (!await diskClip(hash,folder)) removed.add(hash);
        }
        removeHashes(recording,removed);
        return recording;
    }
    async function browserRecording(key,value) {
        const database=await db();
        return new Promise((resolve,reject)=>{
            const tx=database.transaction(['clips','records'],value?'readwrite':'readonly');
            const clips=tx.objectStore('clips'),records=tx.objectStore('records');
            let recording;
            function check(data) {
                if (!data) return;
                recording={...data,hashes:{...data.hashes}};
                const entries=Object.entries(recording.hashes);
                let remaining=entries.length;
                if (!remaining && value) records.put(recording,key);
                for (const [index,hash] of entries) {
                    const get=clips.getKey(hash);
                    get.onsuccess=()=>{
                        if (get.result===undefined) delete recording.hashes[index];
                        if (--remaining===0 && value) records.put(recording,key);
                    };
                }
            }
            if(value) check(value);
            else {const read=records.get(key);read.onsuccess=()=>check(read.result);}
            tx.oncomplete=()=>resolve(recording);
            tx.onabort=tx.onerror=()=>reject(tx.error);
        });
    }
    async function diskPrune(options, folder) {
        if (!options.maxMiB) return;
        const protectedClips=archiveHashes(await diskArchive(folder));
        const clips = [];
        let bytes = 0;
        for await (const [name,handle] of folder.entries()) {
            if (!/^clip-[a-f0-9]{64}\.(?:wav|mp3|ogg|flac|m4a|webm|aac|audio)$/u.test(name)) continue;
            const file = await handle.getFile();
            clips.push({ name, size:file.size, created:file.lastModified });
            bytes += file.size;
        }
        clips.sort((a,b) => a.created-b.created);
        const removed=new Set();
        for (const clip of clips) {
            if (bytes <= options.maxMiB*1048576) break;
            if(protectedClips.has(clip.name.slice(5,69)))continue;
            await folder.removeEntry(clip.name);
            removed.add(clip.name.slice(5,69));
            bytes -= clip.size;
        }
        if (removed.size) for await (const [name,handle] of folder.entries()) {
            if (!/^recording-[a-f0-9]{64}\.json$/u.test(name)) continue;
            const record=JSON.parse(await (await handle.getFile()).text());
            if (removeHashes(record,removed)) await diskWrite(name,JSON.stringify(record),folder);
        }
    }
    function saveBrowserClip(key, blob, options) {
        return transaction(['clips','records'],'readwrite',store => {
            const records=store.transaction.objectStore('records');
            store.put({ key, blob, size:blob.size, created:Date.now() });
            if (!options.maxMiB) return;
            const all=[];
            let bytes=0, protectedClips, scanned=false;
            const removed=new Set();
            const archive=records.get(archiveKey);
            archive.onsuccess=()=>{protectedClips=archiveHashes(archive.result || emptyStoryArchive());prune();};
            const req = store.index('created').openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if(!cursor){scanned=true;prune();return;}
                bytes += cursor.value.size;
                all.push({key:cursor.primaryKey,size:cursor.value.size});
                cursor.continue();
            };
            function prune(){
                if(!scanned || !protectedClips)return;
                for(const clip of all){
                    if(bytes<=options.maxMiB*1048576)break;
                    if(protectedClips.has(clip.key))continue;
                    store.delete(clip.key);removed.add(clip.key);bytes-=clip.size;
                }
                if(!removed.size)return;
                const scan=records.openCursor(legacyRange());
                scan.onsuccess=()=>{
                    const entry=scan.result;
                    if(!entry)return;
                    if(String(entry.key).startsWith('recording-')){
                        const record=entry.value;
                        if(removeHashes(record,removed))entry.update(record);
                    }
                    entry.continue();
                };
            }
        });
    }
    return {
        ready,
        pinStory,
        async readStoryArchive(floor,reply,mode){
            return withStorage(async folder=>{
                const entry=(await diskArchive(folder)).floors[floor.key]?.replies[reply]?.[mode];
                const file=entry && await diskRead(entry.snapshot+'.json',folder);
                return file ? JSON.parse(await file.text()) : undefined;
            },async()=>{
                const database=await db();
                return new Promise((resolve,reject)=>{
                    const tx=database.transaction('records','readonly'), store=tx.objectStore('records');
                    const read=store.get(archiveKey);
                    let data;
                    read.onsuccess=()=>{
                        const entry=read.result?.floors[floor.key]?.replies[reply]?.[mode];
                        if(entry){const record=store.get(entry.snapshot);record.onsuccess=()=>{data=record.result;};}
                    };
                    tx.oncomplete=()=>resolve(data);
                    tx.onabort=tx.onerror=()=>reject(tx.error);
                });
            });
        },
        saveStoryArchive(change,options){
            const hashes=[...new Set(Object.values(change.records).flatMap(row=>Object.values(row.hashes)))];
            return changeStoryArchive({...change,entry:{snapshot:'story-snapshot-'+crypto.randomUUID(),hashes,
                progressKey:change.progressKey}},options);
        },
        reconcileStoryArchive(floor,liveReplies,valid){
            return changeStoryArchive({floor,liveReplies,valid});
        },
        storageKind:()=>directory?'directory':blockedDirectory?'site-fallback':'site',
        location() {
            if (directory) return '本地目录 · '+directory.name;
            if (blockedDirectory) return '此浏览器的站点音频库（本次无法访问「'+blockedDirectory+'」，新录音已改存此处）';
            return '此浏览器的站点音频库';
        },
        async choose() {
            if (!view.showDirectoryPicker) throw new Error('此浏览器未提供目录选择，可使用站点音频库。');
            let picked;
            try {
                const root = await view.showDirectoryPicker({mode:'readwrite'});
                picked = await root.getDirectoryHandle('Tavern Audio Speaker 录音库',{create:true});
            } catch (error) {
                if (error.name === 'AbortError') return;
                if (accessDenied(error)) throw new Error('当前页面没有获得录音目录的读写权限。可以使用浏览器站点音频库，或重新选择原来的文件夹。');
                throw error;
            }
            await ready;
            await remember('directory',picked);
            directory = picked; blockedDirectory = '';
        },
        async useBrowser() {
            await ready; await remember('directory',null);
            directory = null; blockedDirectory = '';
        },
        async record(key) {
            const recording=key.startsWith('recording-');
            return withStorage(async folder => {
                const file = await diskRead(key+'.json',folder);
                if (!file) return;
                if(recording && (await diskArchive(folder)).consumed?.includes(key))return;
                const data=JSON.parse(await file.text());
                return recording ? checkedDiskRecording(data,folder) : data;
            }, () => recording ? browserRecording(key) : transaction('records','readonly',s => s.get(key)));
        },
        async saveRecord(key,data) {
            const recording=key.startsWith('recording-');
            return withStorage(folder => recording
                ? withDiskLock(async()=>diskWrite(key+'.json',JSON.stringify(await checkedDiskRecording(data,folder)),folder))
                : diskWrite(key+'.json',JSON.stringify(data),folder),
            () => recording ? browserRecording(key,data) : remember(key,data));
        },
        async clip(key) {
            return withStorage(folder => diskClip(key,folder),
                async () => (await transaction('clips','readonly',s => s.get(key)))?.blob);
        },
        async saveClip(key,blob,options) {
            if (options.maxMiB && blob.size > options.maxMiB*1048576) throw new Error('单段音频超过保存容量上限，请缩短分段或提高上限。');
            return withStorage(folder => withDiskLock(async () => {
                await writeDiskClip(key,blob,folder);
                await diskPrune(options,folder);
            }), () => saveBrowserClip(key,blob,options));
        }
    };
}
