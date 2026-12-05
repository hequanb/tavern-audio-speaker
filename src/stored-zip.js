function zipCrc32(data) {
    let crc=-1;
    for(const byte of data){
        crc^=byte;
        for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
    }
    return (~crc)>>>0;
}

// ZIP STORE keeps browser exports independent of a compression library.
export function createStoredZip(files) {
    if(files.length>65535)throw new Error('文件数量超过 ZIP 上限。');
    const enc=new TextEncoder(), parts=[], directory=[];
    let offset=0, directorySize=0;
    function header(size) {
        const bytes=new Uint8Array(size), v=new DataView(bytes.buffer);
        return {bytes,u16:(i,n)=>v.setUint16(i,n,true),u32:(i,n)=>v.setUint32(i,n,true)};
    }
    for (const [filename,body] of files) {
        const name=enc.encode(filename), data=typeof body==='string'?enc.encode(body):body;
        const crc=zipCrc32(data);
        const local=header(30), central=header(46);
        local.u32(0,0x04034b50);local.u16(4,20);local.u16(6,0x800);local.u16(12,33);
        local.u32(14,crc);local.u32(18,data.length);local.u32(22,data.length);local.u16(26,name.length);
        central.u32(0,0x02014b50);central.u16(4,20);central.u16(6,20);central.u16(8,0x800);central.u16(14,33);
        central.u32(16,crc);central.u32(20,data.length);central.u32(24,data.length);central.u16(28,name.length);central.u32(42,offset);
        parts.push(local.bytes,name,data);directory.push(central.bytes,name);
        offset+=30+name.length+data.length;directorySize+=46+name.length;
    }
    const end=header(22);end.u32(0,0x06054b50);end.u16(8,files.length);end.u16(10,files.length);
    end.u32(12,directorySize);end.u32(16,offset);
    return new Blob([...parts,...directory,end.bytes],{type:'application/zip'});
}

// Read the ZIP STORE archives emitted above. Entries stay in memory.
export function readStoredZip(buffer) {
    const view=new DataView(buffer), end=buffer.byteLength-22;
    const fail=()=>{throw new Error('人物备份 ZIP 损坏，或经过了重新压缩。请选择插件直接下载的文件。');};
    if(end<0 || view.getUint32(end,true)!==0x06054b50 || view.getUint16(end+20,true)!==0)fail();
    const count=view.getUint16(end+10,true), start=view.getUint32(end+16,true);
    if(start+view.getUint32(end+12,true)!==end || view.getUint32(end+4,true)!==0 ||
        view.getUint16(end+8,true)!==count)fail();
    let offset=0, central=start;
    const entries=new Map(), decoder=new TextDecoder('utf-8',{fatal:true});
    for(let i=0;i<count;i++){
        if(offset+30>start || central+46>end || view.getUint32(offset,true)!==0x04034b50 ||
            view.getUint32(central,true)!==0x02014b50 || view.getUint32(central+42,true)!==offset)fail();
        const flags=view.getUint16(offset+6,true), size=view.getUint32(offset+22,true);
        const crc=view.getUint32(offset+14,true), length=view.getUint16(offset+26,true);
        if((flags&~0x800)!==0 || view.getUint16(offset+8,true)!==0 || view.getUint32(offset+18,true)!==size ||
            view.getUint16(offset+28,true)!==0 || view.getUint16(central+30,true)!==0 || view.getUint16(central+32,true)!==0 ||
            view.getUint16(central+28,true)!==length || view.getUint16(central+10,true)!==0 ||
            view.getUint32(central+16,true)!==crc || view.getUint32(central+20,true)!==size ||
            view.getUint32(central+24,true)!==size)fail();
        const dataStart=offset+30+length, next=dataStart+size, nextCentral=central+46+length;
        if(next>start || nextCentral>end)fail();
        const name=decoder.decode(new Uint8Array(buffer,offset+30,length));
        if(!name || entries.has(name) || name!==decoder.decode(new Uint8Array(buffer,central+46,length)))fail();
        const data=new Uint8Array(buffer,dataStart,size);
        if(zipCrc32(data)!==crc)fail();
        entries.set(name,data);
        offset=next;central=nextCentral;
    }
    if(offset!==start || central!==end)fail();
    return entries;
}
