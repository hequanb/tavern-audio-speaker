// Bind only to the council's request builder. The stored preset is never modified.
export function createMeetingSystemPrompt(rule) {
    if(typeof rule!=='string' || !rule.trim())throw new TypeError('缺少商议配音规则。');
    return function meetingSystemPrompt(original,processing='provided'){
        if(typeof original!=='string')throw new TypeError('请传入小队商议原有的系统提示词。');
        if(processing==='extract' || processing==='off')return original;
        if(processing!=='provided')throw new TypeError('未知的商议配音方式。');
        if(original.includes(rule))return original;
        return original ? original+'\n\n'+rule : rule;
    };
}
