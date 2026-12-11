// Move the original, live controls once. Keeping the same nodes retains pending
// file selections, unsaved drafts, event listeners and audio playback.
function mountSettingsNavigation(panel, ui, initial) {
    const doc=panel.ownerDocument, body=panel.querySelector('.aistudio-tts-body');
    const tabs=[
        ['read','朗读',[['preview','试听台词'],['story','正文跟读'],['meeting','多角色对话'],['limits','分段与并发'],['storage','录音存储']]],
        ['cast','角色',[['actor','角色档案与音色'],['design','设计与试音'],['transfer','导入与导出'],['people','档案来源与别名']]],
        ['service','连接',[['speech','语音服务'],['extraction','文本模型'],['workflow','ComfyUI 工作流'],['template','自定义 API']]],
        ['prompt','提示词',[['presets','提示词预设']]],
        ['debug','调试',[['raw','实时日志'],['diagnostics','诊断包']]]
    ];
    const header=doc.createElement('div'), nav=doc.createElement('nav'), route=doc.createElement('label');
    header.className='tas-manager-nav';nav.setAttribute('aria-label','配音管理分区');
    route.textContent='当前设置';const picker=doc.createElement('select');picker.className='text_pole';
    route.append(picker);header.append(nav,route);body.prepend(header);
    const raw=doc.createElement('section');raw.dataset.managerView='raw';body.append(raw);
    const logs=mountRawDebug(raw);
    const nodes=[...body.querySelectorAll('[data-manager-view]')];
    const sections=new Map(), buttons=new Map(), last=new Map();
    const castTools=doc.createElement('div');castTools.className='tas-manager-cast';
    castTools.append(ui.edit.closest('label'),ui.presets);
    const readerSave=body.querySelector('[data-manager-reader-save]');
    header.after(ui.status,castTools);
    if(readerSave)castTools.after(readerSave);
    const readerViews=new Set(['story','meeting','limits','storage','extraction','people','template']);
    for(const node of nodes){
        const view=node.dataset.managerView, area=doc.createElement('section');
        area.className='tas-manager-pane';area.dataset.managerPane=view;area.hidden=true;
        if(node.tagName==='DETAILS'){node.open=true;node.querySelector(':scope > summary').hidden=true;}
        if(node.tagName==='FIELDSET'){const legend=node.querySelector(':scope > legend');if(legend)legend.hidden=true;}
        area.append(node);body.append(area);sections.set(view,area);
        if(view==='workflow'){
            const hint=doc.createElement('p');hint.className='tas-workflow-hidden';
            hint.textContent='先在「连接 → 语音服务」选择 ComfyUI 工作流并保存连接。';area.append(hint);
        }
    }
    const oldGroup=body.querySelector('[data-manager-reader]');if(oldGroup)oldGroup.hidden=true;
    function returnToControls(){
        for(let host=body.parentElement;host;host=host.parentElement){
            if(host.scrollHeight<=host.clientHeight || !/(auto|scroll)/.test(doc.defaultView.getComputedStyle(host).overflowY))continue;
            const delta=body.getBoundingClientRect().top-host.getBoundingClientRect().top;
            if(delta<0)host.scrollTop+=delta;
            break;
        }
    }
    let currentTab,currentView;
    const syncLogs=()=>logs.setVisible(currentView==='raw' && panel.open);
    panel.addEventListener('toggle',syncLogs);
    function choose(tabKey,wanted){
        const item=tabs.find(([id])=>id===tabKey);if(!item)return;
        const options=item[2].filter(([view])=>sections.has(view));
        if(!options.length)return;
        const selected=options.some(([key])=>key===wanted)?wanted:options[0][0];
        currentTab=tabKey;currentView=selected;last.set(tabKey,selected);
        for(const [key,button] of buttons)button.setAttribute('aria-pressed',String(key===tabKey));
        picker.replaceChildren(...options.map(([key,title])=>{const o=doc.createElement('option');o.value=key;o.textContent=title;return o;}));
        picker.value=selected;route.hidden=options.length===1;
        for(const [key,node] of sections)node.hidden=key!==selected;
        castTools.hidden=tabKey!=='cast'||selected==='people';
        if(readerSave)readerSave.hidden=!readerViews.has(selected);
        syncLogs();
    }
    for(const [id,title,options] of tabs){
        if(!options.some(([key])=>sections.has(key)))continue;
        const b=doc.createElement('button');b.type='button';b.className='menu_button';b.textContent=title;
        b.onclick=()=>{choose(id,last.get(id));returnToControls();};buttons.set(id,b);nav.append(b);
    }
    picker.onchange=()=>{choose(currentTab,picker.value);returnToControls();};
    choose(initial?.model?'read':'service');
    return {close(){panel.removeEventListener('toggle',syncLogs);logs.close();},editActor:()=>choose('cast','actor')};
}
