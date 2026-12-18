import type { CompanySettings, Rate } from '../lib/types.ts';
import { validateSettings } from '../lib/dispatch-rules.ts';
import { esc, money } from './view.ts';

declare global {
  interface Window { readQuoteWorkbook: (file: File) => Promise<Map<string,string[][]>> }
}
const normalize=(s:string)=>s.replace(/\s/g,'').toLowerCase();
export async function selectQuote(current:CompanySettings):Promise<CompanySettings|null> {
  return new Promise(resolve=>{
    const d=document.createElement('dialog');d.setAttribute('aria-label','업체 견적표 업로드');
    d.innerHTML='<div class="dialog-head"><h2>견적표 업로드 · '+esc(current.companyId)+'</h2></div><div class="dialog-body"><p class="guide">.xlsx 또는 .xlsm 파일을 선택하고 시트와 열을 연결하세요. 세로형은 상차지·하차지·톤수·청구금액, 가로형은 하차지 옆에 1톤·5톤 등의 금액 열을 사용할 수 있습니다.</p><input id="quoteFile" aria-label="견적표 파일" type="file" accept=".xlsx,.xlsm"><div id="quoteMap"></div><p id="quoteError" class="modal-error" role="alert"></p><div id="quotePreview"></div></div><div class="dialog-foot"><button id="quoteCancel">취소</button><button id="quoteSave" class="primary" disabled>견적표 저장</button></div>';
    document.body.append(d);d.showModal();let rates:Rate[]=[],filename='';
    const one=<T extends HTMLElement=HTMLElement>(s:string)=>d.querySelector<T>(s)!;
    const close=(v:CompanySettings|null)=>{d.close();d.remove();resolve(v)};
    one('#quoteCancel').onclick=()=>close(null);d.oncancel=e=>{e.preventDefault();close(null)};
    one('#quoteSave').onclick=()=>{if(rates.length)close({...current,rates,quoteFile:filename})};
    one<HTMLInputElement>('#quoteFile').onchange=async()=>{
      one<HTMLButtonElement>('#quoteSave').disabled=true;one('#quoteMap').replaceChildren();one('#quotePreview').replaceChildren();rates=[];
      const f=one<HTMLInputElement>('#quoteFile').files?.[0];if(!f)return;
      try{filename=f.name;one('#quoteError').textContent='견적표를 읽는 중입니다.';
        const book=await window.readQuoteWorkbook(f);if(!d.isConnected||one<HTMLInputElement>('#quoteFile').files?.[0]!==f)return;
        const sheets=document.createElement('select');sheets.setAttribute('aria-label','견적 시트');for(const name of book.keys())sheets.add(new Option(name,name));
        const header=document.createElement('input');header.type='number';header.min='1';header.max='50';header.value='1';header.setAttribute('aria-label','견적 제목행');
        const format=document.createElement('select');format.setAttribute('aria-label','견적표 형식');format.add(new Option('세로형 (톤수·금액 열)','long'));format.add(new Option('가로형 (톤수별 금액 열)','wide'));
        const mapping=document.createElement('div');mapping.className='form-grid';one('#quoteMap').append(sheets,header,format,mapping);
        const picks=new Map<string,HTMLSelectElement>();
        function rebuild(){
          const rows=book.get(sheets.value)!;const headers=rows[Number(header.value)-1]||[];mapping.replaceChildren();picks.clear();
          const keys=format.value==='wide'?['origin','destination']:['origin','destination','tonnage','bill'];
          const labels:Record<string,string>={origin:'상차지 (선택)',destination:'하차지',tonnage:'톤수',bill:'청구금액'};
          const aliases:Record<string,string[]>={origin:['상차지','상차주소','출발지'],destination:['하차지','하차주소','도착지','착지','지역'],tonnage:['톤수','중량','차량톤수'],bill:['청구운임','청구금액','운임','금액','단가']};
          for(const key of keys){const label=document.createElement('label');label.className='field';label.textContent=labels[key];const pick=document.createElement('select');pick.dataset.quoteKey=key;pick.setAttribute('aria-label','견적 '+labels[key]);pick.add(new Option(key==='origin'?'전체 상차지 적용':'열 선택',''));headers.forEach((h,i)=>pick.add(new Option((i+1)+' · '+(h||'(빈 제목)'),String(i))));const idx=headers.findIndex(h=>aliases[key].includes(normalize(h)));if(idx>=0)pick.value=String(idx);pick.onchange=preview;label.append(pick);mapping.append(label);picks.set(key,pick);}
          preview();
        }
        function preview(){
          rates=[];one<HTMLButtonElement>('#quoteSave').disabled=true;one('#quotePreview').replaceChildren();
          try{const rows=book.get(sheets.value)!,at=Number(header.value)-1;if(!Number.isInteger(at)||at<0||at>49)throw Error('제목행은 1~50행입니다.');
            const headers=rows[at]||[];const index=(k:string)=>picks.get(k)?.value===''?-1:Number(picks.get(k)?.value??-1);
            if(index('destination')<0||(format.value==='long'&&(index('tonnage')<0||index('bill')<0)))throw Error('필수 열을 연결하세요.');
            const used=[...picks.values()].filter(p=>p.value!=='').map(p=>p.value);if(new Set(used).size!==used.length)throw Error('서로 다른 열을 선택하세요.');
            const tonnes=headers.flatMap((h,i)=>/^\s*\d+(?:\.\d+)?\s*(?:톤|t)\s*$/i.test(h)?[{i,t:h.trim()}]:[]);
            if(format.value==='wide'&&!tonnes.length)throw Error('1톤, 2.5톤, 5톤 형식의 금액 열이 필요합니다.');
            function add(row:string[],i:number,tonnage:string,raw:string){const cleaned=String(raw||'').trim().replaceAll(',','').replace(/원$/,'').trim();if(!/^\d+$/.test(cleaned))throw Error((i+1)+'행의 금액은 원 단위 정수여야 합니다.');rates.push({origin:(row[index('origin')]||'').trim(),destination:(row[index('destination')]||'').trim(),tonnage,bill:Number(cleaned)});}
            for(let i=at+1;i<rows.length;i++){const row=rows[i];if(!row.some(v=>String(v).trim()))continue;
              if(format.value==='long')add(row,i,(row[index('tonnage')]||'').trim(),row[index('bill')]||'');
              else for(const t of tonnes)if((row[t.i]||'').trim())add(row,i,t.t,row[t.i]);
            }
            if(!rates.length)throw Error('적용할 견적 행이 없습니다.');validateSettings({...current,rates,quoteFile:filename});
            one('#quoteError').textContent='';one('#quotePreview').innerHTML='<p class="guide">'+rates.length+'건을 적용합니다. 동일 업체의 기존 견적표를 교체합니다. 아래는 첫 8건입니다.</p><div class="table-scroll"><table class="data"><thead><tr><th>상차지</th><th>하차지</th><th>톤수</th><th>청구금액</th></tr></thead><tbody>'+rates.slice(0,8).map(r=>'<tr><td>'+esc(r.origin||'전체')+'</td><td>'+esc(r.destination)+'</td><td>'+esc(r.tonnage)+'</td><td>'+money(r.bill)+'</td></tr>').join('')+'</tbody></table></div>';
            one<HTMLButtonElement>('#quoteSave').disabled=false;
          }catch(e){rates=[];one('#quoteError').textContent=(e as Error).message;}
        }
        let best=-1;for(const [name,rows] of book)for(let i=0;i<Math.min(50,rows.length);i++){const score=rows[i].filter(h=>/^(상차지|하차지|착지|지역|톤수|청구금액|청구운임|운임|단가|\d+(\.\d+)?\s*(톤|t))$/i.test(normalize(h))).length;if(score>best){best=score;sheets.value=name;header.value=String(i+1);}}
        const h=book.get(sheets.value)![Number(header.value)-1]||[];if(h.some(v=>/^\d+(?:\.\d+)?\s*(톤|t)$/i.test(v.trim())))format.value='wide';
        sheets.onchange=rebuild;header.oninput=rebuild;format.onchange=rebuild;rebuild();
      }catch(e){one('#quoteError').textContent=(e as Error).message;}
    };
  });
}
