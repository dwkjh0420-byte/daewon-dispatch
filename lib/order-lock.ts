/** 긴급 표시는 배차관리자도 바꿀 수 있다(배차 우선순위용). ui/grid-contract.ts에 같은 목록이 하나 더 있다(테스트가 그 파일만 따로 읽음).
 * 12/18 정환: 고객사가 접수한 오더의 접수 내용(상·하차·시간·톤수·화물 등)은 배차관리자가 못 고친다. 기사정보·운임·상태는 입력한다.
 * 총관리자는 모두 고칠 수 있다. 배차관리자가 직접 넣은 오더(전화 접수 등)는 배차관리자도 고친다. */
export const requestFields=['pickupAt','origin','destination','tonnage','cargo','notes','pickupMode','arrivalMode','arrivalTime','palletCount','arrivalDate','destinationNote','destinationName','originName'] as const;
export function requestLocked(actor:{role:string;master?:boolean}|null|undefined,order:{createdRole?:string}|null|undefined){
  return !!actor&&!!order&&actor.role==='admin'&&!actor.master&&order.createdRole==='customer';
}
export const lockMessage='고객사가 접수한 내용(상·하차·시간·톤수·화물)은 총관리자만 고칠 수 있습니다. 기사정보·운임·상태만 입력하세요.';
