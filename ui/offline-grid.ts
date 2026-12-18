import type { Order } from '../lib/types.ts';
import { columns, editable, gridValue, gridMarkup, rowClass, type GridMount } from './grid-contract.ts';
import { parseDriver } from '../lib/dispatch-rules.ts';
import { badge,esc } from './view.ts';
export const mountGrid:GridMount=(el,opts)=>{
 const defs=columns(opts.admin,opts.showBill);
 el.innerHTML='<table class="offline-grid"><thead><tr>'+defs.map(c=>'<th>'+c.label+'</th>').join('')+'</tr></thead><tbody>'+opts.rows.map((row,i)=>'<tr class="'+rowClass(row,opts.admin)+'">'+defs.map(c=>'<td data-label="'+esc(c.label)+'" tabindex="0" data-row="'+i+'" data-key="'+c.key+'">'+gridMarkup(row,c.key,opts.admin,opts.owners,opts.showDate)+'</td>').join('')+'</tr>').join('')+'</tbody></table>'+(!opts.rows.length?'<div class="empty">조건에 맞는 운송내역이 없습니다.</div>':'');
 function cell(e:Event){return (e.target as Element).closest<HTMLElement>('td[data-row]');}
 function edit(td:HTMLElement){const row=opts.rows[Number(td.dataset.row)],key=td.dataset.key as keyof Order;if(!editable(row,key,opts.admin)||(key==='origin'&&opts.locked(row))||td.querySelector('input,select'))return;
   const previous=gridValue(row,key),input=document.createElement(key==='origin'?'select':'input');if(input instanceof HTMLSelectElement)for(const value of new Set([row.origin,...opts.origins(row)]))input.add(new Option(value,value));input.className='cell-editor';input.value=String(row[key]??'');td.replaceChildren(input);input.focus();if(input instanceof HTMLInputElement)input.select();
   let cancel=false;input.onkeydown=e=>{if(e.key==='Enter'||e.key==='Escape'){e.preventDefault();cancel=e.key==='Escape';input.blur();td.focus()}};
   input.onchange=()=>{if(input instanceof HTMLSelectElement)input.blur()};
   input.onblur=()=>{const val=input.value;td.textContent=previous||'—';if(!cancel&&val!==String(row[key]??''))opts.save(row,key,val);};}
 el.onclick=e=>{const td=cell(e);if(td?.dataset.key==='detail')opts.open(opts.rows[Number(td.dataset.row)])};
 el.ondblclick=e=>{if((e.target as HTMLElement).closest('input,select,button'))return;const td=cell(e);if(td)opts.open(opts.rows[Number(td.dataset.row)])};
 el.onkeydown=e=>{const td=cell(e);if(td&&e.target===td&&e.key==='Enter'){e.preventDefault();if(td.dataset.key==='detail')opts.open(opts.rows[Number(td.dataset.row)]);else edit(td)}};
 el.onpaste=e=>{if((e.target as HTMLElement).matches('.driver-paste'))return;const td=cell(e),text=e.clipboardData?.getData('text/plain');if(td&&text&&(/[\n\t]/.test(text)||e.target===td||!!parseDriver(text))){e.preventDefault();if(/[\n\t]/.test(text)||!!parseDriver(text))opts.paste(opts.rows[Number(td.dataset.row)],td.dataset.key!,text);else if(editable(opts.rows[Number(td.dataset.row)],td.dataset.key!,opts.admin))opts.save(opts.rows[Number(td.dataset.row)],td.dataset.key as keyof Order,text);}};
 return ()=>{el.onclick=null;el.ondblclick=null;el.onpaste=null;el.onkeydown=null;};
};
