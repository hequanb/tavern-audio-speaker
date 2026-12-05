const dossierLabels={
    gender:'性别',age:'年龄／人生阶段',species:'种族',identity:'身份',occupation:'职业',origin:'出身',
    background:'身份背景',history:'小简历',appearance:'档案外貌',personality:'性格',relationship:'与主角关系',
    addressTerms:'称呼',language:'常用语言',speechStyle:'说话习惯',accent:'口音／方言',catchphrase:'口头禅',voice:'声线设定'
};

export function speakerDossier(source) {
    const fields={};
    for(const key of Object.keys(dossierLabels)){
        let value=source?.[key];
        if(key==='age' && Number.isFinite(value))value=String(value);
        if(typeof value!=='string' || !value.trim() || /^(?:未知|不详|未记录|暂无记录|待初始化)$/u.test(value.trim()))continue;
        const limit={background:1200,history:1200,appearance:600,gender:80}[key] || 320;
        fields[key]=value.trim().slice(0,limit);
    }
    return fields;
}

// Select once per actual speaker, before crossing the bridge and again at the receiver.
export function meetingProfiles(rows, profiles) {
    if(!Array.isArray(profiles))return [];
    const result=[], seen=new Set();
    const norm=s=>typeof s==='string'?s.normalize('NFKC').trim().toLowerCase():'';
    for(const row of rows){
        const rawName=row.speaker ?? row.name;
        const speaker=typeof rawName==='string'?rawName.trim():'', id=typeof row.speakerId==='string'?row.speakerId.trim():'';
        const key=JSON.stringify([norm(speaker),id]);
        if(!speaker || seen.has(key))continue;
        seen.add(key);
        let matches=id ? profiles.filter(p=>p?.speakerId===id) : [];
        if(!matches.length){
            matches=profiles.filter(p=>p && norm(p.speaker)===norm(speaker) && (!id || !p.speakerId));
            if(matches.length===1 && rows.some(r=>norm(r.speaker ?? r.name)===norm(speaker) && (r.speakerId || '')!==id))continue;
        }
        if(matches.length!==1)continue;
        const source=matches[0], profile={speaker,...speakerDossier(source)};
        if(typeof source.companion==='boolean')profile.companion=source.companion;
        if(typeof source.currentThought==='string' && source.currentThought.trim())
            profile.currentThought=source.currentThought.trim().slice(0,400);
        if(Object.keys(profile).length===1)continue;
        if(id)profile.speakerId=id;
        result.push(profile);
    }
    return result;
}

function tableSpeakerProfiles(rows,table) {
    const entries=Array.isArray(table) ? table.map(value=>[value?.name || value?.姓名,value]) : Object.entries(table || {});
    const profiles=entries.filter(([name])=>typeof name==='string').map(([speaker,fields])=>({
        ...speakerDossier({gender:fields?.性别,personality:fields?.性格,identity:fields?.身份,...fields}),
        speaker, speakerId:fields?.speakerId, companion:fields?.companion
    }));
    return meetingProfiles(rows,profiles);
}
