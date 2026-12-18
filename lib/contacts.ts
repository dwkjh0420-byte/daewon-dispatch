/** 12/18 정환: 고객사가 담당자를 직접 추가한다. 아이디는 만드는 사람 아이디의 끝 숫자를 하나씩 올려 자동으로 정한다(print01 → print02, print03…).
 * 끝에 숫자가 없으면(hanbit) hanbit02부터. taken은 이미 쓰는 아이디들(같은 업체 계정). skip번째 후보부터 돌려줘 다른 업체와 겹치면 다음 번호를 쓴다. */
export function nextContactId(base:string,taken:string[],skip=0):string{
  const m=/^(.*?)(\d+)$/.exec(base),prefix=m?m[1]:base,width=Math.max(2,m?m[2].length:2);
  const same=new RegExp('^'+prefix.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(\\d+)$');
  let top=m?Number(m[2]):1;for(const id of taken){const x=same.exec(id);if(x)top=Math.max(top,Number(x[1]));}
  return prefix+String(top+1+skip).padStart(width,'0');
}
export const contactName=(v:unknown)=>typeof v==='string'&&v.trim().length>0&&v.length<=100;
export const goodPassword=(v:unknown)=>typeof v==='string'&&v.length>=8&&v.length<=128;
