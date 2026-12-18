import type { CompanySettings, DistanceRate, Order, Rate } from './types.ts';

export function parseDriver(text: string) {
  const match = text.trim().match(/^((?:[가-힣]{2,4}\s*)?\d{2,3}\s*[가-힣]\s*\d{4})\s+([가-힣A-Za-z·.]+(?:\s+[A-Za-z]+)*)\s+(01[016789])[- .]?(\d{3,4})[- .]?(\d{4})$/);
  return match ? { vehicle: match[1].replace(/\s/g, ''), driver: match[2].trim(), phone: [match[3], match[4], match[5]].join('-'), status: '배차완료' as const } : null;
}

export const routeKey = (s: string) => s.replace(/\s/g, '').toLowerCase();
/** 12/17: 상·하차지 칸은 Alt+Enter로 여러 줄(연락처 등)을 적을 수 있다. 거리·단가는 첫 줄(주소)만 쓴다. */
export const addressLine = (s: string) => String(s ?? '').split('\n')[0].trim();
export const tonKey = (s: string) => routeKey(s).replace(/(?:톤|t)$/, '').replace(/^([0-9]+)\.0+$/, '$1');
export const baseTonKey = (s: string) => tonKey(s.replace(/\([^)]*\)/g, ''));
export function quotedBill(order: Pick<Order, 'origin' | 'destination' | 'tonnage'>, rates: Rate[]) {
  if(order.tonnage==='차종 확인')return undefined;
  const matches = rates.filter(r => routeKey(r.destination) === routeKey(addressLine(order.destination)) && tonKey(r.tonnage) === tonKey(order.tonnage));
  return matches.find(r => r.origin && routeKey(r.origin) === routeKey(addressLine(order.origin)))?.bill
    ?? matches.find(r => !r.origin)?.bill;
}
export function distanceBill(order: Pick<Order, 'tonnage' | 'distanceKm'>, bands: DistanceRate[]) {
  const km = order.distanceKm;
  if (order.tonnage === '차종 확인' || km == null || !Number.isFinite(km)) return undefined;
  // 차종 이름이 정확히 같으면 그 열, 아니면 괄호 속 규격을 뺀 이름이 하나의 열과만 맞을 때 그 열을 쓴다 (예: "5축" → "5축 (7.5~8.5m)").
  let same = bands.filter(b => tonKey(b.tonnage) === tonKey(order.tonnage));
  if (!same.length) {
    const loose = bands.filter(b => baseTonKey(b.tonnage) === baseTonKey(order.tonnage));
    if (new Set(loose.map(b => tonKey(b.tonnage))).size === 1) same = loose;
  }
  return same.filter(b => km <= b.maxKm).sort((a, b) => a.maxKm - b.maxKm)[0]?.bill;
}
/** 지역별(구간) 단가가 우선이고, 없으면 거리 구간별 단가를 적용한다. */
export function pricedBill(order: Pick<Order, 'origin' | 'destination' | 'tonnage' | 'distanceKm'>, s?: Pick<CompanySettings, 'rates' | 'distanceRates'>) {
  const region = quotedBill(order, s?.rates || []);
  if (region !== undefined) return { bill: region, rule: 'region' as const };
  const distance = distanceBill(order, s?.distanceRates || []);
  return distance === undefined ? undefined : { bill: distance, rule: 'distance' as const };
}

export function validateSettings(s: CompanySettings) {
  if (!s || typeof s.companyId !== 'string' || !s.companyId.trim() || s.companyId.length > 100 ||
      !Number.isSafeInteger(s.version) || s.version < 0 || !Array.isArray(s.origins) || s.origins.length > 100 ||
      s.origins.some(v => typeof v !== 'string' || !v.trim() || v.length > 250) ||
      new Set(s.origins.map(routeKey)).size !== s.origins.length || typeof s.defaultOrigin !== 'string' ||
      (s.defaultOrigin !== '' && !s.origins.includes(s.defaultOrigin)) || typeof s.lockedOrigin !== 'boolean' ||
      (s.lockedOrigin && !s.defaultOrigin) || typeof s.quoteFile !== 'string' || s.quoteFile.length > 250 ||
      !Array.isArray(s.rates) || s.rates.length > 3000) throw Object.assign(Error('상차지 목록·기본값·견적표 정보를 확인하세요.'), {status:400});
  const keys = new Set<string>();
  for (const r of s.rates) {
    if (!r || typeof r.origin !== 'string' || r.origin.length > 250 || typeof r.destination !== 'string' ||
        !r.destination.trim() || r.destination.length > 250 || typeof r.tonnage !== 'string' || !r.tonnage.trim() ||
        r.tonnage.length > 80 || !Number.isSafeInteger(r.bill) || r.bill < 0 || r.bill > 99999999999)
      throw Object.assign(Error('견적표의 상차지·하차지·톤수·청구금액을 확인하세요.'), {status:400});
    const key = JSON.stringify([routeKey(r.origin),routeKey(r.destination),tonKey(r.tonnage)]);
    if (keys.has(key)) throw Object.assign(Error('같은 상차지·하차지·톤수의 견적이 중복됩니다.'), {status:400});
    keys.add(key);
  }
  const bands = s.distanceRates ?? [];
  if (!Array.isArray(bands) || bands.length > 500) throw Object.assign(Error('거리 구간별 단가는 500행까지 저장할 수 있습니다.'), {status:400});
  const bandKeys = new Set<string>();
  for (const b of bands) {
    if (!b || typeof b.tonnage !== 'string' || !b.tonnage.trim() || b.tonnage.length > 80 ||
        typeof b.maxKm !== 'number' || !Number.isFinite(b.maxKm) || b.maxKm <= 0 || b.maxKm > 3000 ||
        !Number.isSafeInteger(b.bill) || b.bill < 0 || b.bill > 99999999999)
      throw Object.assign(Error('거리 구간별 단가의 톤수·거리·청구금액을 확인하세요.'), {status:400});
    const key = tonKey(b.tonnage) + '|' + b.maxKm;
    if (bandKeys.has(key)) throw Object.assign(Error('같은 톤수·거리의 구간 단가가 중복됩니다.'), {status:400});
    bandKeys.add(key);
  }
  validateDestinations(s.destinations ?? []);
  validateOriginNames(s.originNames ?? [], s.origins);
}

/** 상차 업체명: 등록 상차지(주소)마다 하나, 100자까지. */
export function validateOriginNames(items: unknown, origins: string[]) {
  const known = new Set(origins.map(routeKey)), seen = new Set<string>();
  if (!Array.isArray(items) || items.length > 100) throw Object.assign(Error('상차 업체명을 확인하세요.'), {status:400});
  for (const x of items) {
    if (!x || typeof x.origin !== 'string' || typeof x.name !== 'string' || !x.name.trim() || x.name.length > 100 ||
        !known.has(routeKey(x.origin)) || seen.has(routeKey(x.origin))) throw Object.assign(Error('상차 업체명을 확인하세요.'), {status:400});
    seen.add(routeKey(x.origin));
  }
}

/** 상차지별 등록 하차지: 최대 1000개, 같은 상차지·하차지 조합은 한 번만. */
export function validateDestinations(items: unknown) {
  if (!Array.isArray(items) || items.length > 1000) throw Object.assign(Error('등록 하차지는 1000개까지 저장할 수 있습니다.'), {status:400});
  const keys = new Set<string>();
  for (const d of items) {
    if (!d || (d.origin !== undefined && (typeof d.origin !== 'string' || d.origin.length > 250)) ||
        typeof d.destination !== 'string' || !d.destination.trim() || d.destination.length > 250 ||
        (d.note !== undefined && (typeof d.note !== 'string' || d.note.length > 500)) ||
        (d.name !== undefined && (typeof d.name !== 'string' || d.name.length > 100)))
      throw Object.assign(Error('등록 하차지의 업체명·주소·특이사항을 확인하세요.'), {status:400});
    const key = JSON.stringify([routeKey(d.origin || ''), routeKey(d.name || ''), routeKey(d.destination)]);
    if (keys.has(key)) throw Object.assign(Error('같은 하차지가 이미 등록돼 있습니다.'), {status:400});
    keys.add(key);
  }
}

export function validateSchedule(o:Pick<Order,'pickupAt'|'pickupMode'|'arrivalMode'|'arrivalTime'|'arrivalDate'>){
 const mode=o.arrivalMode??'instant',time=o.arrivalTime??'';
 if(o.pickupMode!==undefined&&!['now','time'].includes(o.pickupMode))throw Object.assign(Error('상차시간을 확인하세요.'),{status:400});
 if(!['instant','same','next','date'].includes(mode)||typeof time!=='string'||(mode==='instant'?time!=='':!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)))throw Object.assign(Error('하차시간을 확인하세요.'),{status:400});
 if(mode==='date'){
   const day=o.pickupAt.slice(0,10),date=o.arrivalDate||'',friday=new Date(day+'T00:00:00Z');
   if(!Number.isFinite(friday.getTime()))throw Object.assign(Error('상차일을 확인하세요.'),{status:400});
   const last=new Date(friday.getTime()+3*86400000).toISOString().slice(0,10);
   if(friday.getUTCDay()!==5||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||date<=day||date>last)throw Object.assign(Error('금요일 상차는 토요일부터 월요일까지 하차일을 선택하세요.'),{status:400});
 }
 if(mode==='next'&&time>='09:00')throw Object.assign(Error('내일 하차는 오전 9시 이전만 선택할 수 있습니다.'),{status:400});
 if(mode==='same'&&time<o.pickupAt.slice(11,16))throw Object.assign(Error('하차시간은 상차시간 이후로 선택하세요.'),{status:400});
}

export function validateLoad(order:Pick<Order,'tonnage'|'palletCount'>){
 const count=order.palletCount??0;
 if(!Number.isSafeInteger(count)||count<0||count>999||(order.tonnage==='차종 확인'&&count===0))throw Object.assign(Error('파레트 수는 1~999개의 정수로 입력하세요.'),{status:400});
}

/** 배차관리자 담당업체 목록: 고객사명 0~500개, 중복 없이. */
export function validateCompanies(list:unknown):asserts list is string[]{
 if(!Array.isArray(list)||list.length>500||list.some(v=>typeof v!=='string'||!v.trim()||v.length>100)||new Set(list).size!==list.length)
   throw Object.assign(Error('담당업체 목록을 확인하세요.'),{status:400});
}
