export const esc=(v:unknown)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const paths:Record<string,string>={
  truck:'<path d="M2 5h12v11H2zM14 9h4l4 4v3h-8"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="18" r="2"/>',
  grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  box:'<path d="m3 7 9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7 5l10 5"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  done:'<circle cx="12" cy="12" r="9"/><path d="m7 12 3 3 7-7"/>',
  stats:'<path d="M3 3v18h18M7 16v-4m5 4V6m5 10v-7"/>',
  users:'<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m2-14a3 3 0 0 1 0 6m1 2a5 5 0 0 1 3 5"/>',
  history:'<path d="M3 6v5h5M4 10a8 8 0 1 1 1 7m7-10v5l3 2"/>',
  logout:'<path d="M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5"/>',
  pin:'<path d="M19 9c0 6-7 12-7 12S5 15 5 9a7 7 0 0 1 14 0Z"/><circle cx="12" cy="9" r="2"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',dl:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  paste:'<rect x="4" y="5" width="16" height="16" rx="2"/><rect x="8" y="3" width="8" height="4" rx="1"/>',
  search:'<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  refresh:'<path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/>',calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v5m10-5v5M3 11h18"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  menu:'<path d="M3 6h18M3 12h18M3 18h18"/>',close:'<path d="m5 5 14 14M19 5 5 19"/>',
  layers:'<path d="m2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  sheet:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
  chevron:'<path d="m9 5 7 7-7 7"/>',route:'<circle cx="5" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 6h7a3 3 0 0 1 0 6h-4a3 3 0 0 0 0 6h7"/>',
  eye:'<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="2"/>'
};
export const icon=(n:string)=>'<svg class="ic" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+(paths[n]||'')+'</svg>';
export const brand=()=>'<div class="brand"><svg viewBox="0 0 100 100" role="img" aria-label="대원물류 로고"><path fill="#0098cf" d="M8 29Q8 23 14 20L43 7Q50 4 50 12V43Q50 49 44 52L15 66Q8 70 8 62Z"/><path fill="#1c3d78" d="M55 12Q55 5 62 8L88 21Q94 24 94 31V62Q94 70 87 67L61 54Q55 51 55 44Z"/><path fill="#51ad2c" d="M14 72 46 57Q52 54 58 57L88 72Q95 76 87 80L58 92Q52 95 46 92L14 79Q7 76 14 72Z"/></svg><div>대원물류<small>DAEWON LOGISTICS</small></div></div>';
export const statuses=['배차전','배차완료','취소'] as const;
export const badge=(s:string)=>'<span class="badge b'+(statuses as readonly string[]).indexOf(s)+'"><i></i>'+esc(s)+'</span>';
export const money=(n:number)=>new Intl.NumberFormat('ko-KR').format(n);
export const kstToday=()=>new Date(Date.now()+9*3600000).toISOString().slice(0,10);
export const dayTime=(s:string)=>s.replace('T',' ');
export const rate=(b:number,p:number)=>b?((b-p)/b*100).toFixed(1)+'%':'—';
export const cols=[['pickupAt','상차일시'],['origin','상차지'],['destination','하차지'],['tonnage','톤수'],['cargo','화물정보'],['notes','특이사항']] as const;
export const deskCols=[['vehicle','차량번호'],['driver','기사명'],['phone','연락처'],['bill','청구운임'],['pay','지급운임']] as const;
export function field(k:string,label:string,value='',type='text',required=false){return '<label class="field">'+esc(label)+(required?' <em>*</em>':'')+'<input name="'+esc(k)+'" type="'+type+'" value="'+esc(value)+'" '+(required?'required ':'')+(type==='number'?'min="0" step="1" ':'')+'></label>'}
export const opt=(v:string,current:string)=>'<option value="'+esc(v)+'"'+(v===current?' selected':'')+'>'+esc(v)+'</option>';
export function loginView(demo:boolean){return `<div class="login"><section class="login-hero">${brand()}<div class="hero-body"><h1>운송 요청부터 <br>배차 확인까지.</h1><p>고객사와 배차팀이 같은 내역으로 업무를 이어갑니다.</p><ol class="login-process"><li><span>01</span><div><b>운송 요청</b><small>상·하차지 · 일정 · 화물 입력</small></div></li><li><span>02</span><div><b>배차 확인</b><small>차량번호 · 기사명 · 연락처 확인</small></div></li><li><span>03</span><div><b>내역 관리</b><small>운송 내역 조회 · 변경사항 확인</small></div></li></ol></div><div class="login-footer">대원물류 <span>고객사 접수 / 배차 운영</span></div></section><section class="login-pane"><div class="login-card"><div class="login-symbol">${icon('truck')}</div><h2>배차 포털 로그인</h2><p class="muted">발급받은 계정으로 로그인해 주세요.</p><form id="loginForm"><label class="field">아이디<div class="input-icon">${icon('user')}<input name="loginId" autocomplete="username" placeholder="아이디 입력" required></div></label><label class="field">비밀번호<div class="input-icon">${icon('lock')}<input name="password" type="password" autocomplete="current-password" placeholder="비밀번호 입력" required><button type="button" class="eye" data-act="eye" aria-label="비밀번호 표시">${icon('eye')}</button></div></label><p class="form-error" role="alert"></p><button class="primary wide">로그인</button></form>${demo?`<div class="demo-accounts"><h3>테스트 계정으로 로그인</h3><div><button data-demo="admin">총관리자</button><button data-demo="dispatch1">배차관리자</button><button data-demo="hanbit">한빛산업</button><button data-demo="mirae">미래정공</button></div><small>가상 운송 데이터로 운영되는 프로토타입입니다.</small></div>`:''}</div></section></div>`}
