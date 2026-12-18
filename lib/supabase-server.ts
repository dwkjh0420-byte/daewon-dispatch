import 'server-only';
import 'server-only';
import {validateSettings, validateCompanies, validateDestinations, validateOriginNames} from './dispatch-rules';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import type { Actor, Command, Order, RowChange, State, CompanySettings } from './types';
import { shapeAlerts, type AlertFeed, type AlertOrder, type RawAlert } from './alerts';
import { validateCodes } from './report';
import { nextContactId, contactName, goodPassword } from './contacts';
import type { PartnerCode } from './types';

const loginPattern = /^[a-z0-9][a-z0-9._-]{2,39}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const customerFields = ['pickupAt', 'origin', 'destination', 'tonnage', 'cargo', 'notes', 'pickupMode', 'arrivalMode', 'arrivalTime', 'palletCount', 'arrivalDate', 'distanceKm', 'urgent', 'destinationNote', 'destinationName', 'originName'];
const operatorFields = [...customerFields, 'status', 'vehicle', 'driver', 'phone', 'bill', 'pay', 'billSource'];

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}

function config() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) fail(503, 'Supabase 서버 설정을 확인해 주세요.');
  return { url, key };
}

function client(token?: string, admin = false) {
  const { url, key } = config();
  const apiKey = admin ? process.env.SUPABASE_SERVICE_ROLE_KEY : key;
  if (!apiKey) fail(503, '관리자 계정 관리 설정을 확인해 주세요.');
  return createClient(url, apiKey, {
    auth: { persistSession: false, detectSessionInUrl: false, autoRefreshToken: false },
    global: {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      fetch: (input, options) => fetch(input, { ...options, cache: 'no-store' }),
    },
  });
}

function databaseError(error: { code?: string; message: string }, status: number): never {
  if (error.code && /^PT(400|401|403|404|409)$/.test(error.code)) {
    fail(Number(error.code.slice(2)), error.message);
  }
  if (status === 401 || error.code === 'PGRST301' || error.code === 'PGRST303') {
    fail(401, '로그인이 필요합니다.');
  }
  if (status === 403) fail(403, '권한이 없습니다.');
  fail(503, '데이터베이스 연결과 마이그레이션 적용 상태를 확인해 주세요.');
}

async function rpc<T>(token: string, name: string, args: Record<string, unknown> = {}) {
  if (!token) fail(401, '로그인이 필요합니다.');
  const response = await client(token).rpc(name, args);
  if (response.error) databaseError(response.error, response.status);
  return response.data as T;
}

function loginEmail(loginId: string) {
  return loginId + '@dispatch.internal.example';
}

export const productionActor = (token: string) => rpc<Actor>(token, 'dispatch_actor');
export async function productionRead(token:string):Promise<State>{
  const state=await rpc<State>(token,'dispatch_state');
  const settings=await rpc<CompanySettings[]>(token,'dispatch_settings');
  // 12/18: 고객사는 자기 회사 담당자 목록(아이디·이름·상태)을 받는다(migration 015).
  if(state.actor?.role!=='admin')return {...state,settings,accounts:await rpc<Actor[]>(token,'dispatch_company_contacts').catch(()=>[] as Actor[])};
  // 12/17: 관리자만 거래처 코드표와 오더별 매입처(migration 013)를 받는다.
  const report=await rpc<{codes:PartnerCode[];codesVersion:number;buyers:Record<string,string>;remarks?:Record<string,string>;orderNos?:Record<string,string>}>(token,'dispatch_report');
  return {...state,settings,codes:report.codes||[],codesVersion:report.codesVersion||0,orders:state.orders.map(o=>{const buyer=report.buyers?.[o.id],remark=report.remarks?.[o.id],orderNo=report.orderNos?.[o.id];return buyer||remark||orderNo?{...o,...(buyer?{buyer}:{}),...(remark?{remark}:{}),...(orderNo?{orderNo}:{})}:o;})};
}

export async function productionLogin(loginId: string, password: string) {
  if (!loginPattern.test(loginId) || typeof password !== 'string' || password.length > 128) {
    fail(401, '아이디 또는 비밀번호를 확인하세요.');
  }
  const result = await client().auth.signInWithPassword({ email: loginEmail(loginId), password });
  if (result.error?.status === 429) fail(429, '잠시 후 다시 로그인해 주세요.');
  if (result.error && (!result.error.status || result.error.status >= 500)) fail(503, '인증 서버 연결을 확인해 주세요.');
  const session = result.data.session;
  if (result.error || !session) fail(401, '아이디 또는 비밀번호를 확인하세요.');
  await productionActor(session.access_token);
  return { accessToken: session.access_token, refreshToken: session.refresh_token };
}

export async function productionRefresh(refreshToken: string) {
  if (!refreshToken) fail(401, '다시 로그인해 주세요.');
  const { data, error } = await client().auth.refreshSession({ refresh_token: refreshToken });
  if (error && (!error.status || error.status >= 500)) fail(503, '인증 서버 연결을 확인해 주세요.');
  if (error || !data.session) fail(401, '다시 로그인해 주세요.');
  await productionActor(data.session.access_token);
  return { accessToken: data.session.access_token, refreshToken: data.session.refresh_token };
}

export async function productionLogout(accessToken: string) {
  if (!accessToken) return;
  const { error } = await client().auth.admin.signOut(accessToken, 'local');
  if (error && error.status !== 401 && error.status !== 403 && error.status !== 404) {
    fail(503, '인증 서버에 로그아웃을 반영하지 못했습니다.');
  }
}

export async function productionRealtime(accessToken: string) {
  await productionActor(accessToken);
  return { ...config(), token: accessToken };
}

const validPassword = (value: unknown) => typeof value === 'string' && value.length >= 8 && value.length <= 128;
const validName = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 100;

async function saveOrders(token: string, actor: Actor, rows: RowChange[]) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 200) fail(400, '한 번에 1~200건을 저장할 수 있습니다.');
  const allowed = actor.role === 'admin' ? operatorFields : customerFields;
  for (const row of rows) {
    if (!row || !uuidPattern.test(row.id) || !Number.isSafeInteger(row.version) || row.version < 0 ||
        !row.changes || typeof row.changes !== 'object' || Array.isArray(row.changes)) {
      fail(400, '올바르지 않은 입력 행입니다.');
    }
    if (actor.role === 'customer' && row.companyId !== undefined && row.companyId !== actor.companyId) {
      fail(403, '해당 고객사의 접수를 수정할 수 없습니다.');
    }
    if (Object.keys(row.changes).some(key => !allowed.includes(key))) fail(403, '수정 권한이 없는 항목입니다.');
  }
  if (actor.role === 'customer') {
    const ids = rows.filter(row => row.version > 0).map(row => row.id);
    if (ids.length) {
      const existing = await rpc<Pick<Order, 'id' | 'companyId' | 'status'>[]>(token, 'dispatch_order_access', { ids });
      if (existing.length !== new Set(ids).size || existing.some(row => row.companyId !== actor.companyId)) {
        fail(404, '접수 내역을 찾을 수 없습니다.');
      }
      if (existing.some(row => row.status !== '배차전')) fail(403, '배차가 확정된 건은 담당자에게 문의해 주세요.');
    }
  }
  if (actor.role === 'customer') {
    // 12/19 정환: 고객사 수정은 '수정요청'으로(배차관리자 승인 후 반영, migration 021). 새 접수는 바로 저장.
    const fresh = rows.filter(row => row.version === 0), edits = rows.filter(row => row.version > 0);
    if (fresh.length) await rpc(token, 'dispatch_save_orders', { batch: fresh });
    for (const row of edits) await rpc(token, 'dispatch_order_change_request', { target: row.id, expected: row.version, patch: row.changes });
    return;
  }
  await rpc(token, 'dispatch_save_orders', { batch: rows });
}

function adminAuthError(error: { code?: string; status?: number }) {
  if (['email_exists', 'user_already_exists'].includes(error.code ?? '')) fail(409, '이미 사용 중인 아이디입니다.');
  if (error.status === 404) fail(404, '계정을 찾을 수 없습니다.');
  if (error.status === 429) fail(429, '잠시 후 다시 시도해 주세요.');
  if (error.status === 422 || error.status === 400) fail(400, '아이디·비밀번호와 계정 정보를 확인해 주세요.');
  fail(503, '계정 변경을 저장하지 못했습니다. 인증 서버 설정을 확인해 주세요.');
}

export async function productionMutate(token: string, command: Command): Promise<{ loginId?: string } | void> {
  const actor = await productionActor(token);
  if (!command || typeof command !== 'object') fail(400, '올바르지 않은 요청입니다.');
  if (command.type === 'password.change') return changeOwnPassword(actor, command.current, command.password);
  if (command.type === 'order.change') {
    if (!uuidPattern.test(command.id) || !Number.isSafeInteger(command.version) || !['approve', 'reject', 'withdraw'].includes(command.act)) fail(400, '수정 요청 처리를 확인하세요.');
    await rpc(token, 'dispatch_order_change_decide', { target: command.id, expected: command.version, act: command.act });
    return;
  }
  if (command.type === 'order.cancel') {
    // 12/18 정환(B안): 고객사는 요청만, 배차관리자가 확정·반려(migration 018).
    if (!uuidPattern.test(command.id) || !Number.isSafeInteger(command.version) || !['request', 'confirm', 'reject'].includes(command.act)) fail(400, '취소 요청을 확인하세요.');
    await rpc(token, 'dispatch_order_cancel', { target: command.id, expected: command.version, act: command.act });
    return;
  }
  if (command.type === 'name.change') return changeOwnName(actor, command.name);
  if (command.type === 'contact.create') return createContact(token, actor, command.name, command.password);
  if (command.type === 'orders') return saveOrders(token, actor, command.rows);
  if(command.type==='origins.save'){
    if(actor.role!=='admin'&&command.companyId!==actor.companyId)fail(403,'자기 회사의 상차지만 관리할 수 있습니다.');
    validateSettings({companyId:command.companyId,version:command.version,origins:command.origins,defaultOrigin:'',lockedOrigin:false,rates:[],quoteFile:''});
    if(command.originNames!==undefined){validateOriginNames(command.originNames,command.origins);
      await rpc(token,'dispatch_origins_names_save',{tenant:command.companyId,expected:command.version,items:command.origins,names:command.originNames.map(x=>({origin:x.origin,name:x.name.trim()}))});return;}
    await rpc(token,'dispatch_origins_save',{tenant:command.companyId,expected:command.version,items:command.origins});return;
  }
  if(command.type==='destinations.save'){
    if(actor.role!=='admin'&&command.companyId!==actor.companyId)fail(403,'자기 회사의 하차지만 관리할 수 있습니다.');
    if(typeof command.companyId!=='string'||!command.companyId.trim()||command.companyId.length>100||!Number.isSafeInteger(command.version)||command.version<0)fail(400,'고객사를 확인하세요.');
    validateDestinations(command.destinations);
    await rpc(token,'dispatch_destinations_save',{tenant:command.companyId,expected:command.version,items:command.destinations.map(d=>({...(d.origin?.trim()?{origin:d.origin.trim()}:{}),name:(d.name||'').trim(),destination:d.destination.trim(),note:(d.note||'').trim()}))});return;
  }
  if (actor.role !== 'admin') fail(403, '관리자 권한이 필요합니다.');
  if(command.type==='codes.save'){
    if(!Number.isSafeInteger(command.version)||command.version<0)fail(400,'코드표 버전을 확인하세요.');
    validateCodes(command.codes);
    await rpc(token,'dispatch_codes_save',{expected:command.version,items:command.codes.map(c=>({name:c.name,code:c.code,...(c.main?{main:true}:{})}))});return;
  }
  if(command.type==='buyers.save'){
    if(!Array.isArray(command.rows)||!command.rows.length||command.rows.length>500||command.rows.some(r=>!r||!uuidPattern.test(r.id)||(r.buyer===undefined&&r.remark===undefined&&r.orderNo===undefined)||(r.orderNo!==undefined&&(typeof r.orderNo!=='string'||r.orderNo.length>50))||(r.buyer!==undefined&&(typeof r.buyer!=='string'||r.buyer.length>100))||(r.remark!==undefined&&(typeof r.remark!=='string'||r.remark.length>200))))fail(400,'매입처는 100자, 비고는 200자, 오더NO는 50자까지 입력할 수 있습니다.');
    await rpc(token,'dispatch_buyers_save',{items:command.rows.map(r=>({id:r.id,...(r.buyer!==undefined?{buyer:r.buyer.trim()}:{}),...(r.remark!==undefined?{remark:r.remark.trim()}:{}),...(r.orderNo!==undefined?{orderNo:r.orderNo.trim()}:{})}))});return;
  }
  if(command.type==='companies.save'){
    if(!uuidPattern.test(command.id))fail(400,'계정을 확인하세요.');
    validateCompanies(command.companies);
    await rpc(token,'dispatch_staff_companies',{target_id:command.id,items:command.companies.map(c=>c.trim())});return;
  }
  if(command.type==='settings.save'){
    validateSettings(command.settings);await rpc(token,'dispatch_settings_save',{payload:command.settings});return;
  }
  if(command.type==='billing.save'){
    if(typeof command.companyId!=='string'||!command.companyId.trim()||command.companyId.length>100||typeof command.showBill!=='boolean')fail(400,'청구금액 공개 설정을 확인하세요.');
    await rpc(token,'dispatch_billing_save',{tenant:command.companyId,visible:command.showBill});return;
  }
  if(command.type==='rates.apply'){
    if(typeof command.companyId!=='string'||!Number.isSafeInteger(command.version))fail(400,'업체 견적표를 확인하세요.');
    await rpc(token,'dispatch_rates_apply',{tenant:command.companyId,expected:command.version});return;
  }
  const manager = client(undefined, true).auth.admin;
  const stamp = { nonce: randomUUID(), by: actor.id };
  if (command.type === 'account.create') {
    const { loginId, password, name } = command;
    const role = command.role ?? 'customer';
    const companyId = role === 'admin' ? '대원물류' : command.companyId;
    if (!['customer', 'admin'].includes(role)) fail(400, '계정 종류를 확인하세요.');
    if (role === 'admin' && !actor.master) fail(403, '배차관리자 계정은 총관리자만 만들 수 있습니다.');
    if (typeof loginId !== 'string' || !loginPattern.test(loginId) || !validPassword(password) ||
        !validName(name) || !validName(companyId)) fail(400, '아이디·비밀번호와 고객사 정보를 확인하세요.');
    const { error } = await manager.createUser({
      email: loginEmail(loginId), password, email_confirm: true,
      app_metadata: { dispatch_command: { ...stamp, action: 'create', loginId, name, companyId, role } },
    });
    if (error) adminAuthError(error);
    return;
  }
  if (command.type === 'order.delete') {
    if (!uuidPattern.test(command.id)) fail(400, '오더를 확인하세요.');
    if (!actor.master) fail(403, '오더 삭제는 총관리자만 할 수 있습니다.');
    await rpc(token, 'dispatch_order_delete', { target: command.id });
    return;
  }
  if (command.type === 'account.delete') {
    // 12/18: 총관리자만. DB 함수가 권한 확인·프로필 삭제·이력을 남기고, 이어서 로그인 계정을 지운다.
    if (!uuidPattern.test(command.id)) fail(400, '계정을 확인하세요.');
    if (!actor.master) fail(403, '고객사 계정 삭제는 총관리자만 할 수 있습니다.');
    await rpc(token, 'dispatch_account_delete', { target_id: command.id });
    const { error } = await manager.deleteUser(command.id);
    if (error && error.status !== 404) adminAuthError(error);
    return;
  }
  if (command.type !== 'account.update') fail(400, '지원하지 않는 요청입니다.');
  const { id, password, active, name } = command;
  if (!uuidPattern.test(id) || (active === undefined && password === undefined && name === undefined) ||
      (active !== undefined && typeof active !== 'boolean') || (name !== undefined && !contactName(name)) ||
      (password !== undefined && !validPassword(password))) fail(400, '계정 변경 내용을 확인하세요.');
  const target = await rpc<Actor | null>(token, 'dispatch_managed_account', { target_id: id });
  if (!target) fail(404, '관리할 수 있는 계정을 찾을 수 없습니다.');
  const { error } = await manager.updateUserById(id, {
    ...(password !== undefined ? { password } : {}),
    app_metadata: { dispatch_command: { ...stamp, action: 'update', resetPassword: password !== undefined,
      ...(active !== undefined ? { active } : {}), ...(name !== undefined ? { name: name.trim() } : {}) } },
  });
  if (error) adminAuthError(error);
}

// 12/18 정환: 본인 이름(담당자 이름) 변경. 모든 계정. DB 트리거(migration 017)가 이름을 바꾸고 이력을 남긴다.
async function changeOwnName(actor: Actor, name: unknown) {
  if (!contactName(name)) fail(400, '이름은 1~100자로 입력하세요.');
  const { error } = await client(undefined, true).auth.admin.updateUserById(actor.id, {
    app_metadata: { dispatch_command: { nonce: randomUUID(), by: actor.id, action: 'update', name: (name as string).trim() } },
  });
  if (error) adminAuthError(error);
}

// 12/18: 본인 비밀번호 변경. 현재 비밀번호로 한 번 로그인해 확인한 뒤(그 세션은 바로 닫음) 바꾼다.
async function changeOwnPassword(actor: Actor, current: unknown, password: unknown) {
  if (!goodPassword(password)) fail(400, '새 비밀번호는 8~128자로 입력하세요.');
  if (typeof current !== 'string' || !current || current.length > 128) fail(400, '현재 비밀번호가 맞지 않습니다.');
  const check = await client().auth.signInWithPassword({ email: loginEmail(actor.loginId), password: current });
  if (check.error?.status === 429) fail(429, '잠시 후 다시 시도해 주세요.');
  if (check.error || !check.data.session) fail(400, '현재 비밀번호가 맞지 않습니다.');
  const manager = client(undefined, true).auth.admin;
  await manager.signOut(check.data.session.access_token, 'local').catch(() => {});
  const { error } = await manager.updateUserById(actor.id, {
    password: password as string,
    app_metadata: { dispatch_command: { nonce: randomUUID(), by: actor.id, action: 'update', resetPassword: true } },
  });
  if (error) adminAuthError(error);
}

// 12/18: 고객사 담당자 추가. 아이디는 만드는 사람 아이디 끝 숫자 +1(print01 → print02). 다른 업체와 겹치면 다음 번호.
async function createContact(token: string, actor: Actor, name: unknown, password: unknown) {
  if (actor.role !== 'customer') fail(403, '고객사 계정에서 쓰는 기능입니다.');
  if (!contactName(name) || !goodPassword(password)) fail(400, '담당자 이름과 비밀번호(8~128자)를 확인하세요.');
  const mine = (await rpc<Actor[]>(token, 'dispatch_company_contacts')).map(a => a.loginId);
  const manager = client(undefined, true).auth.admin;
  for (let i = 0; i < 20; i++) {
    const loginId = nextContactId(actor.loginId, mine, i);
    if (!loginPattern.test(loginId)) break;
    const { error } = await manager.createUser({
      email: loginEmail(loginId), password: password as string, email_confirm: true,
      app_metadata: { dispatch_command: { nonce: randomUUID(), by: actor.id, action: 'create', loginId, name: (name as string).trim(), companyId: actor.companyId, role: 'customer' } },
    });
    if (!error) return { loginId };
    if (!['email_exists', 'user_already_exists'].includes(error.code ?? '')) adminAuthError(error);
  }
  fail(409, '새 아이디를 만들지 못했습니다. 대원물류에 문의하세요.');
}

// 12/17: 배차관리자 PC 알림 프로그램. cursor는 's:시각'(2분 겹쳐 읽기) 또는 'x:시각'(이어 읽기).
export async function productionAlerts(token: string, after: string | null): Promise<AlertFeed> {
  const who = await productionActor(token);
  let since: string | null = null, overlap = true;
  if (after) {
    const m = /^([sx]):(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))$/.exec(after);
    if (!m || Number.isNaN(Date.parse(m[2]))) fail(400, '알림 위치를 확인하세요.');
    since = m[2]; overlap = m[1] === 's';
  }
  type Row = { id: string; at: string; action: string; orderId: string; actor: string; actorId: string; byRole: string; detail: string; order: (AlertOrder & { companyId: string }) | null };
  const data = await rpc<{ cursor: string; more: boolean; events: Row[] }>(token, 'dispatch_alerts', { since, overlap });
  const raw: RawAlert[] = data.events.map(h => {
    let fields: string[] = [];
    try { const d = JSON.parse(h.detail); if (d && typeof d === 'object' && !Array.isArray(d)) { fields = Object.keys(d); const want = d.pendingChange?.['이후']; if (want && typeof want === 'object') fields.push(...Object.keys(want)); } } catch { /* 예전 형식 */ }
    return { id: h.id, at: h.at, kind: h.action === '배차 접수' ? 'new' : 'edit', orderId: h.orderId, companyId: h.order?.companyId || '', actor: h.actor, actorId: h.actorId, byRole: h.byRole, fields, order: h.order };
  });
  return { cursor: (data.more ? 'x:' : 's:') + new Date(data.cursor).toISOString(), more: data.more, events: shapeAlerts(who, raw) };
}
