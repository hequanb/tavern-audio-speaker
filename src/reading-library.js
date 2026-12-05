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
    function withDiskLock(action) {
        return view.navigator?.locks ? view.navigator.locks.request('tavern-tts-disk',action) : action();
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
        if (!options.maxFiles && !options.maxMiB) return;
        const clips = [];
        let bytes = 0;
        for await (const [name,handle] of folder.entries()) {
            if (!/^clip-[a-f0-9]{64}\.(?:wav|mp3|ogg|flac|m4a|webm|aac|audio)$/u.test(name)) continue;
            const file = await handle.getFile();
            clips.push({ name, size:file.size, created:file.lastModified });
            bytes += file.size;
        }
        clips.sort((a,b) => a.created-b.created);
        let count = clips.length;
        const removed=new Set();
        for (const clip of clips) {
            if ((!options.maxFiles || count <= options.maxFiles) && (!options.maxMiB || bytes <= options.maxMiB*1048576)) break;
            await folder.removeEntry(clip.name);
            removed.add(clip.name.slice(5,69));
            count--;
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
            store.put({ key, blob, size:blob.size, created:Date.now() });
            if (!options.maxFiles && !options.maxMiB) return;
            // Traverse newest first; retained bytes and file count never exceed either limit.
            let bytes = 0, count = 0, full = false;
            const removed=new Set();
            const req = store.index('created').openCursor(null,'prev');
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) {
                    if (removed.size) {
                        const scan=store.transaction.objectStore('records').openCursor();
                        scan.onsuccess=()=>{
                            const entry=scan.result;
                            if (!entry) return;
                            if (String(entry.key).startsWith('recording-')) {
                                const record=entry.value;
                                if (removeHashes(record,removed)) entry.update(record);
                            }
                            entry.continue();
                        };
                    }
                    return;
                }
                count++;
                bytes += cursor.value.size;
                full ||= Boolean((options.maxFiles && count > options.maxFiles) || (options.maxMiB && bytes > options.maxMiB*1048576));
                if (full) {removed.add(cursor.primaryKey);cursor.delete();}
                cursor.continue();
            };
        });
    }
    return {
        ready,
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
                const suffix=audioTypes[blob.type.split(';')[0]] || 'audio';
                await diskWrite('clip-'+key+'.'+suffix,blob,folder);
                await diskPrune(options,folder);
            }), () => saveBrowserClip(key,blob,options));
        }
    };
}
