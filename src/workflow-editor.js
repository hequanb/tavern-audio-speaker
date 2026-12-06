function builtinWorkflowSettings(settings,connection,workflows) {
    const reader=settings.reader || {}, id=voiceService(connection);
    const service={...reader.services?.[id]};
    for(const [slot,{name,graph}] of Object.entries(ttsEngine(connection,service)==='fish'?fishWorkflows():workflows)) {
        if(!service[slot])service[slot]=withFishChineseDefault(importComfyWorkflow(structuredClone(graph),name),slot);
    }
    return {reader:{...reader,services:{...reader.services,[id]:service}}};
}

function attachWorkflowEditor(panel,getContext,onChange,workflows) {
    const doc=panel.ownerDocument, block=doc.createElement('details');
    block.innerHTML='<summary>ComfyUI 工作流</summary><p>自有 ComfyUI 也可使用内置工作流。下方按钮只补齐当前连接空缺的项目。想换自己的工作流，可选择 JSON 并保存对应一项。复杂画布请在 ComfyUI 选「导出（API）」。</p>';
    panel.querySelector('[data-field="saveConnection"]').after(block);
    const install=doc.createElement('button'),installStatus=doc.createElement('p');
    install.type='button';install.className='menu_button';
    installStatus.setAttribute('role','status');block.append(install,installStatus);
    install.onclick=()=>{
        try{
            const ctx=getContext(),s=readSettings(ctx);
            if(s.transport!=='comfy')throw new Error('请先保存 ComfyUI 连接。');
            writeSettings(ctx,builtinWorkflowSettings(s,s,workflows));onChange();reload();
            diagnosticEvent('preset','ok');installStatus.textContent='已补齐当前方案的内置工作流。';
        }catch(error){diagnosticError('preset',error);installStatus.textContent=error.message;}
    };
    const editors=[];
    for(const [slot,title] of [['speechWorkflow','朗读'],['designWorkflow','设计样音'],['roundWorkflow','整轮多人']]){
        const section=doc.createElement('fieldset'), legend=doc.createElement('legend');legend.textContent=title+'工作流';section.append(legend);block.append(section);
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
        const settings=readSettings(getContext());
        installStatus.textContent='';block.hidden=settings.transport!=='comfy';
        install.textContent=readerConfig(getContext()).engine==='fish'?'补齐 Fish FP8 逐句和整轮工作流':'补齐 VoxCPM2 三套工作流';
        editors.forEach(f=>f());
    }
    reload();return {reload};
}
