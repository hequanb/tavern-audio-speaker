function builtinWorkflowSettings(settings,connection,workflows) {
    const reader=settings.reader || {}, id=voiceService(connection);
    const service={...reader.services?.[id]};
    for(const [slot,{name,graph}] of Object.entries(ttsEngine(connection,service)==='fish'?fishWorkflows():workflows)) {
        if(!service[slot])service[slot]=withFishChineseDefault(importComfyWorkflow(structuredClone(graph),name),slot);
    }
    return {reader:{...reader,services:{...reader.services,[id]:service}}};
}

function voxWorkflowVariants(workflows) {
    return Object.fromEntries(Object.entries(workflows).map(([slot,{name,graph}])=>{
        function variant(optimized) {
            const copy=structuredClone(graph);
            for(const node of Object.values(copy))
                if(node.class_type==='RunningHub_VoxCPM_LoadModel')node.inputs.optimize=optimized;
            const file=name.replace(/(?:-10步编译)?-API\.json$/u,optimized?'-10步编译-API.json':'-API.json');
            return importComfyWorkflow(copy,file);
        }
        return [slot,{standard:variant(false),compiled:variant(true)}];
    }));
}

function installedVoxWorkflow(flow,variants) {
    if(!flow)return '';
    for(const [mode,stock] of Object.entries(variants)){
        if(flow.name!==stock.name || flow.output!==stock.output || JSON.stringify(flow.graph)!==JSON.stringify(stock.graph))continue;
        const bindings=withVoxDefaultReference(flow).bindings;
        const expected=withVoxDefaultReference(stock).bindings;
        if(Object.keys(bindings).length===Object.keys(expected).length &&
            Object.entries(expected).every(([key,value])=>bindings[key]===value))return mode;
    }
    return '';
}

function attachWorkflowEditor(panel,getContext,onChange,workflows) {
    const doc=panel.ownerDocument, block=doc.createElement('details');
    block.setAttribute('data-manager-view','workflow');
    block.innerHTML='<summary>ComfyUI 工作流</summary><p>工作流按当前连接保存。自定义工作流可以在对应栏目导入 ComfyUI 的 API 格式 JSON。</p>';
    panel.querySelector('[data-field="saveConnection"]').after(block);
    const install=doc.createElement('button'),installStatus=doc.createElement('p');
    install.type='button';install.className='menu_button';
    const voxVariants=voxWorkflowVariants(workflows);
    const voxOptions=doc.createElement('div'), label=doc.createElement('label'), mode=doc.createElement('select');
    label.textContent='VoxCPM2 内置工作流版本';mode.className='text_pole';
    const names={standard:'标准版',compiled:'编译加速版'};
    const empty=new Option('请选择版本','');empty.disabled=true;mode.add(empty);
    for(const [id,title] of Object.entries(names))mode.add(new Option(title,id));
    const help=doc.createElement('p');help.className='aistudio-reading-hint';
    help.textContent='标准版适合首次使用。编译加速版首次可能较慢，后续再比较速度。遇到编译或显存错误，可切回标准版。应用范围为朗读、设计样音和整轮多人，保留自定义工作流。';
    label.append(mode);voxOptions.append(label,help);
    mode.onchange=()=>{install.disabled=!mode.value;installStatus.textContent='';};
    installStatus.setAttribute('role','status');block.append(voxOptions,install,installStatus);
    install.onclick=()=>{
        try{
            const ctx=getContext(),s=readSettings(ctx);
            if(s.transport!=='comfy')throw new Error('请先保存 ComfyUI 连接。');
            let update,message;
            if(readerConfig(ctx).engine==='fish'){
                update=builtinWorkflowSettings(s,s,workflows);
                message='已补齐当前方案的内置工作流。';
            }else{
                const selected=mode.value;
                if(!Object.hasOwn(names,selected))return;
                const reader=s.reader || {},id=voiceService(s),service={...reader.services?.[id]};
                let custom=0;
                for(const [slot,variants] of Object.entries(voxVariants)){
                    const current=service[slot];
                    if(current && !installedVoxWorkflow(current,variants)){custom++;continue;}
                    service[slot]=structuredClone(variants[selected]);
                }
                if(custom===Object.keys(voxVariants).length){installStatus.textContent='当前三项都是自定义工作流。';return;}
                update={reader:{...reader,services:{...reader.services,[id]:service}}};
                message='已应用'+names[selected]+(custom?'，已保留 '+custom+' 项自定义工作流。':'。');
            }
            writeSettings(ctx,update);onChange();reload();
            diagnosticEvent('preset','ok');installStatus.textContent=message;
        }catch(error){diagnosticError('preset',error);installStatus.textContent=error.message;}
    };
    const editors=[],sections=new Map();
    const workflowChoice=doc.createElement('select'), workflowLabel=doc.createElement('label');
    workflowLabel.textContent='编辑哪套工作流';workflowChoice.className='text_pole';
    workflowLabel.append(workflowChoice);block.append(workflowLabel);
    workflowChoice.onchange=()=>{for(const [key,section] of sections)section.hidden=key!==workflowChoice.value;};
    for(const [slot,title] of [['speechWorkflow','朗读'],['designWorkflow','设计样音'],['roundWorkflow','整轮多人']]){
        const section=doc.createElement('fieldset'), legend=doc.createElement('legend');legend.textContent=title+'工作流';section.append(legend);block.append(section);
        workflowChoice.add(new Option(title,slot));sections.set(slot,section);section.hidden=slot!=='speechWorkflow';
        const label=doc.createElement('label');label.textContent='导入'+title+'工作流 JSON';
        const input=doc.createElement('input');input.type='file';input.accept='.json,application/json';label.append(input);section.append(label);
        const mapping=doc.createElement('div'), status=doc.createElement('p');status.setAttribute('role','status');section.append(mapping,status);
        let draft,revision=0;
        function show(flow){
            revision++;draft=flow?structuredClone(flow):null;mapping.replaceChildren();
            status.textContent=draft?'当前文件：'+draft.name:'尚未导入';
            if(!draft)return;
            function select(label,choices,value,change){
                const row=doc.createElement('label');row.textContent=label;const s=doc.createElement('select');s.className='text_pole';
                for(const [v,t] of choices)s.add(new Option(t,v));s.value=value||'';s.onchange=()=>change(s.value);row.append(s);mapping.append(row);
            }
            const fields=workflowFields(draft.graph);
            for(const [token,[caption]] of Object.entries(workflowInputs)){
                if(slot==='roundWorkflow'?!['script','speakers','dialogue','seed'].includes(token):['script','speakers','dialogue'].includes(token)){
                    delete draft.bindings[token];continue;
                }
                const used=fields.filter(f=>String(f.value).includes('{{'+token+'}}')).map(f=>f.label);
                select(caption,[['',used.length?'占位符 → '+used.join('、'):'沿用工作流原值'],...fields.map(f=>[f.path,f.label])],draft.bindings[token],v=>{draft.bindings[token]=v;});
            }
            select('音频输出节点',[['','选择节点'],...Object.entries(draft.graph).map(([id,n])=>[id,'#'+id+' '+(n._meta?.title||n.class_type)])],draft.output,v=>{draft.output=v;});
        }
        input.onchange=async()=>{
            const file=input.files?.[0], version=++revision;
            if(!file)return;
            try{
                if(file.size>4*1024*1024)throw new Error('工作流超过 4 MiB。请导出 API 格式。');
                const flow=importComfyWorkflow(JSON.parse(await file.text()),file.name);
                if(version!==revision)return;
                show(flow);status.textContent='已读取 '+file.name+'，核对输入后点「保存'+title+'工作流」。';
            }catch(e){if(version===revision){show(null);status.textContent='导入失败：'+e.message;}}
            finally{input.value='';}
        };
        const save=doc.createElement('button');save.type='button';save.className='menu_button';save.textContent='保存'+title+'工作流';section.append(save);
        save.onclick=()=>{
            try{
                const ctx=getContext(),s=readSettings(ctx);
                if(s.transport!=='comfy')throw new Error('请先选择 ComfyUI 工作流并保存连接。');
                const content=slot==='roundWorkflow'?workflowHas(draft,'script')||workflowHas(draft,'dialogue'):workflowHas(draft,'text');
                const fishDesign=slot==='designWorkflow' && draft?.output && Object.values(reachableWorkflow(draft)).some(n=>n.class_type==='FishS2TTS');
                if(!draft || !content || (slot==='designWorkflow' && !fishDesign && !workflowHas(draft,'tone')))
                    throw new Error('请选择音频输出，绑定台词'+(slot==='designWorkflow'?'和声音描述':'')+'，并检查它们与输出节点相连。');
                const bindings=Object.values(draft.bindings).filter(Boolean);
                if(new Set(bindings).size!==bindings.length)throw new Error('同一个节点输入不能绑定到多个字段。');
                const reader=s.reader||{},id=voiceService(s);
                writeSettings(ctx,{reader:{...reader,services:{...reader.services,[id]:{...reader.services?.[id],[slot]:structuredClone(draft)}}}});
                onChange();status.textContent='已保存 '+draft.name;
            }catch(e){status.textContent=e.message;}
        };
        editors.push(()=>show(readerConfig(getContext())[slot]));
    }
    function reload(){
        const ctx=getContext(),settings=readSettings(ctx),config=readerConfig(ctx,settings);
        const fish=config.engine==='fish';
        installStatus.textContent='';block.hidden=settings.transport!=='comfy';voxOptions.hidden=fish;
        install.textContent=fish?'补齐 Fish FP8 逐句和整轮工作流':'应用所选 VoxCPM2 工作流';
        const service=settings.reader?.services?.[voiceService(settings)] || {};
        const installed=new Set(Object.entries(voxVariants).map(([slot,variants])=>installedVoxWorkflow(service[slot],variants)).filter(Boolean));
        mode.value=installed.size>1?'':([...installed][0] || 'standard');
        install.disabled=!fish && !mode.value;
        editors.forEach(f=>f());
    }
    reload();return {reload};
}
