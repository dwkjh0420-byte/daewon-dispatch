import type { Order } from "./types";

type ExportMode = "customer" | "admin" | "ledger";
type Writer = (rows: Order[], mode: ExportMode, label?: string) => Promise<void>;

declare global {
  interface Window { exportOrders?: Writer }
}

/** label: 파일 이름 끝부분(예: 2026-12월). 없으면 오늘 날짜. */
export async function exportOrders(rows: Order[], mode: ExportMode, label?: string): Promise<void> {
  if (!window.exportOrders) throw new Error("엑셀 모듈을 불러오는 중입니다. 잠시 후 다시 시도하세요.");
  await window.exportOrders(rows, mode, label);
}
