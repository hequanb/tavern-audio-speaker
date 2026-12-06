import { speakerDossier } from './meeting-profiles.js';
import { createStoredZip, readStoredZip } from './stored-zip.js';

const profileFileFormat='tavern-voice-profiles';
const maxProfileFileBytes=128*1024*1024;
const profilePresetIds=['narrator','male','female'];
const profileManifest='人物设定.json';
const roleReferenceFields=['referenceAudio','referenceType','referenceName','referenceText','designDescription'];

export function normalizedName(value) {
    return String(value ?? '').normalize('NFKC').trim().toLowerCase();
}

function isProfileRecord(value) {
    return Boolean(value) && typeof value==='object' && !Array.isArray(value);
}

function profileText(source,fields) {
    return Object.fromEntries(fields.filter(field=>typeof source?.[field]==='string').map(field=>[field,source[field]]));
}

export function roleVoice(profile, exportedService) {
    const bindings=Object.values(profile?.bindings || {});
    const exported=profile?.bindings?.[exportedService];
    const recordings=bindings.filter(binding=>binding.referenceAudio);
    const [first]=recordings;
    const shared=first && recordings.every(binding=>binding.referenceAudio===first.referenceAudio);
    const matching=profile?.referenceAudio && recordings.find(binding=>binding.referenceAudio===profile.referenceAudio);
    const recording=profile?.referenceAudio ? {...matching,...profile} : shared ? first : exported;
    const voices=[...new Set(bindings.map(binding=>binding.voice).filter(Boolean))];
    const voice=profile?.voice ?? recording?.voice ?? exported?.voice ?? (voices.length===1 ? voices[0] : '');
    const voicePath=bindings.find(binding=>voice && voice===binding.voice);
    return {voice,...profileText(voicePath,['referenceText']),...profileText(profile,['referenceText']),
        ...(recording?.referenceAudio && profileText(recording,roleReferenceFields))};
}

export function saveRoleVoice(profile,voice) {
    const updated={...profile,...voice};
    if(!voice.referenceAudio || !profile.bindings)return updated;
    const otherBindings=Object.entries(profile.bindings).filter(([,binding])=>
        (binding.voice && binding.voice!==voice.voice) ||
        !roleReferenceFields.every(field=>(binding[field] || '')===(voice[field] || '')));
    if(otherBindings.length)updated.bindings=Object.fromEntries(otherBindings);
    else delete updated.bindings;
    return updated;
}

function stripFlacMetadata(audio) {
    if(!audio.startsWith('ZkxhQ'))return audio;
    const bytes=atob(audio);
    if(!bytes.startsWith('fLaC'))return audio;
    const streamInfoEnd=42; // Signature, block header and the mandatory 34-byte STREAMINFO.
    if(bytes.length<streamInfoEnd || (bytes.charCodeAt(4)&127)!==0 || bytes.slice(5,8)!=='\x00\x00\x22')
        throw new Error('参考 FLAC 缺少有效的音频信息。');
    let offset=4, last=false;
    while(!last){
        if(offset+4>bytes.length)throw new Error('参考 FLAC 的文件头不完整。');
        last=Boolean(bytes.charCodeAt(offset)&128);
        const length=(bytes.charCodeAt(offset+1)<<16)|(bytes.charCodeAt(offset+2)<<8)|bytes.charCodeAt(offset+3);
        offset+=4+length;
    }
    if(offset>=bytes.length)throw new Error('参考 FLAC 缺少音频帧，请重新上传完整录音。');
    if(offset===streamInfoEnd)return audio;
    // Discard optional tags (including ComfyUI prompts) and leave every frame unchanged.
    return btoa(bytes.slice(0,4)+'\x80'+bytes.slice(5,streamInfoEnd)+bytes.slice(offset));
}

function profileVoiceBinding(source) {
    if(!isProfileRecord(source))throw new Error('文件里有无法识别的音色绑定。');
    const binding=profileText(source,['voice',...roleReferenceFields]);
    const audio=binding.referenceAudio;
    if(audio && (audio.length%4!==0 || /[^A-Za-z0-9+/]/u.test(audio.replace(/={1,2}$/u,''))))
        throw new Error('文件里有损坏的参考音频。');
    if(source.referenceAudio!=null && typeof source.referenceAudio!=='string')
        throw new Error('文件里有无法识别的参考音频。');
    if(audio)binding.referenceAudio=stripFlacMetadata(audio);
    return binding;
}

function isVoiceServiceKey(key) {
    try{
        const parts=JSON.parse(key);
        if(!Array.isArray(parts) || (parts.length!==2 && !(parts.length===3 && parts[0]==='comfy')))return false;
        const [endpoint,model]=parts.slice(-2);
        if(typeof endpoint!=='string' || typeof model!=='string')return false;
        const url=new URL(endpoint);
        return !url.username && !url.password && !url.search && !url.hash &&
            (url.protocol==='https:' || (url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)));
    }catch{return false;}
}

function portableProfile(source,preset=false) {
    if(!isProfileRecord(source))throw new Error('文件里有无法识别的人物设定。');
    const profile=profileText(source,['instructions','language','voiceTarget','personalityOverride','roleNotes']);
    if(isProfileRecord(source.voiceGuide)){
        profile.voiceGuide=profileText(source.voiceGuide,['basis','description','dailyTone','origin','designInstructions']);
        if(Array.isArray(source.voiceGuide.fishTags))profile.voiceGuide.fishTags=source.voiceGuide.fishTags
            .filter(tag=>typeof tag==='string' && tag.length<=48).slice(0,6);
    }
    if(isProfileRecord(source.bindings)){
        profile.bindings=Object.fromEntries(Object.entries(source.bindings).map(([key,binding])=>{
            if(!isVoiceServiceKey(key))throw new Error('人物设定中有无法识别的服务地址或音色绑定。');
            return [key,profileVoiceBinding(binding)];
        }));
    }
    if(preset)return {...profile,...profileVoiceBinding(source)};
    const name=typeof source.name==='string'?source.name.trim():'';
    if(!name)throw new Error('文件里有人物缺少角色名。');
    const aliases=Array.isArray(source.aliases)?source.aliases.filter(alias=>typeof alias==='string' && alias.trim()).map(alias=>alias.trim()):[];
    const actorId=typeof source.actorId==='string'?source.actorId.trim():'';
    if(actorId.length>128)throw new Error('文件里有人物标识超过 128 个字符。');
    return {...profile,...profileVoiceBinding(source),...profileText(source,['gender','genderSource']),
        name,aliases,...(actorId && {actorId}),...(isProfileRecord(source.dossier) && {dossier:speakerDossier(source.dossier)})};
}

function profilePayload(profiles,presets,activeService) {
    const characters=profiles.map(p=>portableProfile(p));
    const voices=Object.fromEntries(profilePresetIds.filter(id=>Object.hasOwn(presets,id)).map(id=>[id,portableProfile(presets[id],true)]));
    const canMap=isVoiceServiceKey(activeService) && [...characters,...Object.values(voices)].some(p=>Object.hasOwn(p.bindings || {},activeService));
    return {profiles:characters,presets:voices,...(canMap && {activeService})};
}

function audioExtension(bytes,binding) {
    const signature=String.fromCharCode(...bytes.subarray(0,4));
    const known={fLaC:'flac',RIFF:'wav',OggS:'ogg'};
    if(Object.hasOwn(known,signature))return known[signature];
    if(signature.startsWith('ID3'))return 'mp3';
    const types={'audio/flac':'flac','audio/wav':'wav','audio/x-wav':'wav','audio/mpeg':'mp3','audio/ogg':'ogg',
        'audio/mp4':'m4a','audio/aac':'aac','audio/webm':'webm','audio/opus':'opus','audio/aiff':'aiff'};
    const type=binding.referenceType?.toLowerCase().split(';')[0];
    const ext=binding.referenceName?.match(/\.(flac|wav|ogg|opus|mp3|m4a|aac|webm|aiff)$/iu)?.[1].toLowerCase();
    return (Object.hasOwn(types,type)?types[type]:ext) || 'audio';
}

function profileAudioBindings(payload) {
    return [...payload.profiles,...Object.values(payload.presets)].flatMap(profile=>[profile,...Object.values(profile?.bindings || {})]);
}

export function exportProfileSettings(profiles,presets) {
    const portable=profile=>saveRoleVoice(profile,roleVoice(profile));
    const voices=Object.fromEntries(Object.entries(presets).map(([id,profile])=>[id,portable(profile)]));
    const payload=profilePayload(profiles.map(portable),voices);
    const audio=[];
    let audioBytes=0;
    for(const binding of profileAudioBindings(payload)){
        if(!binding.referenceAudio)continue;
        const bytes=Uint8Array.from(atob(binding.referenceAudio),c=>c.charCodeAt(0));
        audioBytes+=bytes.byteLength;
        if(audioBytes>maxProfileFileBytes)throw new Error('人物文件超过 128 MiB，请分角色导出。');
        const name='audio/'+String(audio.length+1).padStart(4,'0')+'.'+audioExtension(bytes,binding);
        binding.referenceFile=name;
        delete binding.referenceAudio;
        audio.push([name,bytes]);
    }
    const manifest=JSON.stringify({format:profileFileFormat,version:1,...payload},null,2);
    const blob=createStoredZip([[profileManifest,manifest],...audio]);
    if(blob.size>maxProfileFileBytes)throw new Error('人物文件超过 128 MiB，请分角色导出。');
    return blob;
}

function encodeProfileAudio(bytes) {
    let result='';
    for(let offset=0;offset<bytes.length;offset+=24576)result+=btoa(String.fromCharCode(...bytes.subarray(offset,offset+24576)));
    return result;
}

export async function readProfileSettings(file) {
    if(file.size>maxProfileFileBytes)throw new Error('人物文件超过 128 MiB，请使用分角色导出的文件。');
    const entries=readStoredZip(await file.arrayBuffer());
    let data;
    try{data=JSON.parse(new TextDecoder().decode(entries.get(profileManifest)));}
    catch{throw new Error('人物备份 ZIP 内缺少可读取的人物设定。');}
    if(data?.format!==profileFileFormat || data.version!==1 || !Array.isArray(data.profiles) || !isProfileRecord(data.presets))
        throw new Error('请选择当前版本导出的人物备份 ZIP。');
    for(const binding of profileAudioBindings(data)){
        if(!isProfileRecord(binding))throw new Error('文件里有无法识别的音色绑定。');
        if(!Object.hasOwn(binding,'referenceFile'))continue;
        const path=binding.referenceFile;
        const clip=typeof path==='string' && /^audio\/\d{4,5}\.(?:flac|wav|ogg|opus|mp3|m4a|aac|webm|aiff|audio)$/u.test(path) && entries.get(path);
        if(!clip?.length)throw new Error('人物备份缺少参考音频文件，或重复引用同一文件。');
        binding.referenceAudio=encodeProfileAudio(clip);
        entries.delete(path);
    }
    return profilePayload(data.profiles,data.presets,data.activeService);
}

export function applyProfileSettings(payload,settings,{scope,overwrite=false}) {
    const profiles=[...settings.profiles], presets={...settings.voicePresets};
    const imported=[], usedNames=new Set();
    let presetCount=0, skipped=0, restoredReferences=0;
    function restoreReference(existing,voice) {
        if(!voice.referenceAudio || roleVoice(existing).referenceAudio)return existing;
        restoredReferences++;
        return saveRoleVoice(existing,profileText(voice,roleReferenceFields));
    }
    for(const profile of payload.profiles){
        const name=normalizedName(profile.name);
        const index=profiles.findIndex(p=>normalizedName(p.name)===name);
        const names=new Set([name,...profile.aliases.map(normalizedName)]);
        const collision=profiles.some((p,i)=>i!==index && (
            (profile.actorId && p.actorId===profile.actorId) ||
            [p.name,...(p.aliases || [])].some(n=>names.has(normalizedName(n)))
        ));
        if(usedNames.has(name) || collision){
            skipped++;
            continue;
        }
        const existing=profiles[index];
        const voice=roleVoice(profile,payload.activeService);
        if(existing && !overwrite){
            const matches=!existing.actorId || !profile.actorId || existing.actorId===profile.actorId;
            const restored=matches?restoreReference(existing,voice):existing;
            if(restored===existing)skipped++;
            else {profiles[index]=restored;usedNames.add(name);}
            continue;
        }
        const entry={...saveRoleVoice(profile,voice),scope:existing ? existing.scope : scope};
        if(index<0)profiles.push(entry);
        else profiles[index]=entry;
        imported.push(entry.name);
        usedNames.add(name);
    }
    for(const [id,profile] of Object.entries(payload.presets)){
        const existing=presets[id],voice=roleVoice(profile,payload.activeService);
        if(existing && !overwrite){
            const restored=restoreReference(existing,voice);
            if(restored===existing)skipped++;
            else presets[id]=restored;
            continue;
        }
        presets[id]=saveRoleVoice(profile,voice);
        presetCount++;
    }
    return {profiles,voicePresets:presets,imported,presetCount,skipped,restoredReferences};
}
