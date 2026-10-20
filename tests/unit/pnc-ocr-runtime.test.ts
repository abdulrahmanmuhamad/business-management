import {describe,it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {localPncImageAdapter} from '../../apps/worker/src/pnc-local-ocr.js';

describe('packaged local PNC OCR',()=>{
  it('rejects unavailable executables without exposing paths and releases each helper',async()=>{
    const adapter=localPncImageAdapter({pythonExecutable:resolve('.local/missing-private-python'),packagesDirectory:resolve('.local/missing-private-packages')});
    try{
      for(let count=0;count<2;count++)await expect(adapter.extract(new Uint8Array([0]),'image/jpeg',AbortSignal.timeout(20000))).rejects.toThrow(/^Local PNC OCR unavailable\.$/u);
    }finally{await adapter.close();}
  });
  it('settles an already aborted extraction and closes its warmed helper',async()=>{
    const adapter=localPncImageAdapter({pythonExecutable:resolve('.local/missing-private-python'),packagesDirectory:resolve('.local/missing-private-packages')});
    const controller=new AbortController();controller.abort();adapter.warm?.();
    try{await expect(adapter.extract(new Uint8Array([0]),'image/jpeg',controller.signal)).rejects.toThrow();}
    finally{await adapter.close();}
  });
  it('locks every Python package version to Linux wheel hashes and preserves package versions',()=>{
    const required=readFileSync('scripts/pnc-ocr-requirements.txt','utf8').split(/\r?\n/u).filter(line=>line&&!line.startsWith('#'));
    const lock=readFileSync('scripts/pnc-ocr-linux.lock','utf8').replace(/ \\\r?\n\s*/gu,' ');
    const locked=lock.split(/\r?\n/u).filter(line=>line&&!line.startsWith('#'));
    expect(locked).toHaveLength(required.length);
    for(const line of required)expect(locked.find(value=>value.startsWith(`${line} `))).toMatch(/ --hash=sha256:[a-f0-9]{64}(?: --hash=sha256:[a-f0-9]{64})*$/u);
  });
});
