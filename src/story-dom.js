const replySelector='#chat .mes[mesid]';

function storyPieces(message,raw) {
    const pieces=publishedStory(raw);
    const body=message.querySelector('.mes_text');
    const blocks=[...body?.querySelectorAll(':scope > :is(p, blockquote, ul, ol, h1, h2, h3, h4, h5, h6)') || []];
    if(body && !blocks.length)blocks.push(body);
    const compact=text=>text.normalize('NFKC').replace(/[\s*_~]/gu,'');
    const keys=blocks.map(block=>compact(block.textContent));
    let cursor=0;
    return pieces.map(piece=>{
        const key=compact(piece.text);
        const index=keys.findIndex((text,i)=>i>=cursor && text===key);
        if(index>=0)cursor=index+1;
        // A formatting mismatch still allows playback and the dedicated reader.
        const element=blocks[index] || message.ownerDocument.createElement('span');
        return {...piece,element};
    });
}
