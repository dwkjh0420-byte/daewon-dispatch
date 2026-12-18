// Styled, keyboard-accessible origin choices; browser autofill is not used.
export function mountControls(root:HTMLElement){
 const abort=new AbortController(),options={signal:abort.signal};
 const combo=(target:EventTarget|null)=>(target as HTMLElement)?.closest<HTMLElement>('.origin-combo');
 function close(except?:HTMLElement|null){root.querySelectorAll<HTMLElement>('.origin-combo').forEach(box=>{if(box===except)return;box.querySelector<HTMLElement>('[role=listbox]')!.hidden=true;box.querySelector<HTMLElement>('.origin-menu')!.hidden=true;box.querySelector('input')!.setAttribute('aria-expanded','false');});}
 function show(box:HTMLElement,filter=false){
   close(box);const input=box.querySelector('input')!,list=box.querySelector<HTMLElement>('[role=listbox]')!,query=filter?input.value.trim().toLowerCase():'';
   const items=[...list.querySelectorAll<HTMLButtonElement>('[role=option]')];
   items.forEach(item=>{item.hidden=!!query&&!(item.dataset.search??item.dataset.originValue!).toLowerCase().includes(query);item.parentElement!.hidden=item.hidden;item.classList.remove('choice-active');item.setAttribute('aria-selected',String(item.dataset.originValue===input.value));});
   list.querySelector<HTMLElement>('.choice-empty')!.hidden=items.some(item=>!item.hidden);
   list.hidden=false;box.querySelector<HTMLElement>('.origin-menu')!.hidden=false;input.setAttribute('aria-expanded','true');input.removeAttribute('aria-activedescendant');
 }
 root.addEventListener('click',e=>{
   const target=e.target as HTMLElement,box=combo(target);if(!box)return;
   const choice=target.closest<HTMLButtonElement>('[data-origin-value]');
   if(choice){const input=box.querySelector('input')!;input.value=choice.dataset.originValue!;
     // 12/17: 고른 등록 업체를 기억해 두면 '수정 저장'이 그 항목을 고쳐 쓴다(새로 만들고 지울 필요 없음).
     if(choice.dataset.address!==undefined){box.dataset.pickName=choice.dataset.originValue||'';box.dataset.pickAddress=choice.dataset.address;}
     // 12/17: 등록 하차지를 고르면 저장해 둔 하차 특이사항도 같이 채운다.
     // 12/17: 업체명 목록에서 고르면 주소(상차지는 origin, 하차지는 destination)와 하차 특이사항도 채운다.
     if(choice.dataset.address!==undefined){const form=input.form,dest=box.dataset.kind==='destination',set=(n:string,v:string)=>{const el=form?.elements.namedItem(n) as HTMLInputElement|null;if(el){el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}};set(dest?'destination':'origin',choice.dataset.address);if(dest)set('destinationNote',choice.dataset.note||'');}
     close();input.focus();input.dispatchEvent(new Event('change',{bubbles:true}));return;}
   if(target.closest('[data-origin-toggle]')){const list=box.querySelector<HTMLElement>('[role=listbox]')!;if(list.hidden)show(box);else close();box.querySelector('input')!.focus();}
 },options);
 root.addEventListener('input',e=>{const target=e.target as HTMLInputElement;if(target.getAttribute('role')==='combobox'){const box=combo(target);if(box)show(box,true);}if(target.matches('[data-time]'))checkTime(target);},options);
 root.addEventListener('change',e=>{const target=e.target as HTMLInputElement;if(target.closest('#quickOrder'))root.querySelectorAll<HTMLInputElement>('[data-time]').forEach(checkTime);},options);
 // 12/17: 시간칸은 직접 입력 대신 선택 목록(select)이다. 선택 후에도 검증만 다시 한다.
 root.addEventListener('focusout',e=>{const target=e.target as HTMLInputElement;if(target.matches('[data-time]'))checkTime(target);const box=combo(target);if(box&&!box.contains((e as FocusEvent).relatedTarget as Node))close();},options);
 // 12/17: 상·하차지 칸(textarea[data-multiline])은 Alt+Enter(또는 Shift+Enter)로 줄바꿈, Enter만 누르면 지금처럼 저장.
 root.addEventListener('keydown',e=>{const t=e.target as HTMLTextAreaElement;if(e.key!=='Enter'||e.isComposing||!t.matches?.('textarea[data-multiline]'))return;e.preventDefault();
   if(e.altKey||e.shiftKey){const a=t.selectionStart,b=t.selectionEnd;t.setRangeText('\n',a,b,'end');t.dispatchEvent(new Event('input',{bubbles:true}));}else t.form?.requestSubmit();},options);
 root.addEventListener('keydown',e=>{
   const target=e.target as HTMLInputElement,box=combo(target);if(!box||target.tagName!=='INPUT')return;
   const list=box.querySelector<HTMLElement>('[role=listbox]')!;
   if(e.key==='Escape'){close();return;}
   if(e.key==='ArrowDown'||e.key==='ArrowUp'){
     e.preventDefault();if(list.hidden)show(box);
     const items=[...list.querySelectorAll<HTMLButtonElement>('[role=option]')].filter(item=>!item.hidden);if(!items.length)return;
     const old=items.findIndex(item=>item.id===target.getAttribute('aria-activedescendant')),next=old<0?0:(old+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;
     items.forEach((item,i)=>item.classList.toggle('choice-active',i===next));target.setAttribute('aria-activedescendant',items[next].id);items[next].scrollIntoView({block:'nearest'});
   }else if(e.key==='Enter'&&!list.hidden){const active=target.getAttribute('aria-activedescendant');if(active){e.preventDefault();box.querySelector<HTMLButtonElement>('[id="'+active+'"]')?.click();}else close();}
 },options);
 const outside=(e:Event)=>{if(!combo(e.target))close();};document.addEventListener('pointerdown',outside,options);
 return ()=>abort.abort();
}
function checkTime(input:HTMLInputElement|HTMLSelectElement){
 input.setCustomValidity('');if(input.disabled||!input.value)return;
 if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.value)){input.setCustomValidity('24시간제로 입력하세요. 예: 09:00');return;}
 const mode=(input.form?.elements.namedItem('arrivalMode') as HTMLSelectElement)?.value;
 if(input.name==='arrivalTime'&&mode==='next'&&input.value>='09:00')input.setCustomValidity('내일 하차는 08:59까지 가능합니다.');
}
