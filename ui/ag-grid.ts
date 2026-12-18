import { AllCommunityModule, ModuleRegistry, createGrid, themeQuartz } from 'ag-grid-community';
import type { ColDef } from 'ag-grid-community';
import type { Order } from '../lib/types';
import { columns, editable, gridValue, gridMarkup, rowClass, type GridMount } from './grid-contract';
import { parseDriver } from '../lib/dispatch-rules';
ModuleRegistry.registerModules([AllCommunityModule]);
export const mountGrid:GridMount=(el,opts)=>{
 const defs:ColDef<Order>[]=columns(opts.admin,opts.showBill).map(({key,label,width})=>({
   colId:key,headerName:label,flex:width,minWidth:0,sortable:false,resizable:false,wrapText:true,autoHeight:true,cellRenderer:(p:{data:Order})=>p.data?gridMarkup(p.data,key,opts.admin,opts.owners,opts.showDate):'',
   editable:false,
   valueGetter:p=>p.data?(key in p.data?p.data[key as keyof Order]:gridValue(p.data,key)):'',
   valueFormatter:p=>p.data?gridValue(p.data,key):'',
   cellClass:key==='detail'?'open-cell':key==='origin'||key==='destination'?'location-cell':'',

 }));
 const api=createGrid<Order>(el,{domLayout:'autoHeight',theme:themeQuartz.withParams({accentColor:'#059669',fontFamily:'inherit',fontSize:13,headerBackgroundColor:'#f8f9fa',borderColor:'#e1e4e7',rowBorder:{color:'#e8ecf1'},wrapperBorder:false}),columnDefs:defs,rowData:opts.rows,getRowId:p=>p.data.id,getRowClass:p=>p.data?rowClass(p.data,opts.admin):'',enableCellTextSelection:true,readOnlyEdit:true,rowHeight:64,headerHeight:34,stopEditingWhenCellsLoseFocus:true,suppressMovableColumns:true,overlayNoRowsTemplate:'<span>조건에 맞는 운송내역이 없습니다.</span>',onCellDoubleClicked:p=>{if(p.data&&!(p.event?.target as HTMLElement)?.closest('input,select,button'))opts.open(p.data);},onCellEditRequest:p=>{if(p.data&&p.newValue!==p.oldValue)opts.save(p.data,p.column.getColId() as keyof Order,String(p.newValue??''))}});
 const paste=(ev:ClipboardEvent)=>{if((ev.target as HTMLElement).matches('.driver-paste'))return;const t=ev.clipboardData?.getData('text/plain');const f=api.getFocusedCell();if(!t||!f)return;
   const r=api.getDisplayedRowAtIndex(f.rowIndex)?.data;if(!r)return;
   const key=f.column.getColId();if(opts.admin&&['vehicle','driver','phone'].includes(key)&&parseDriver(t)){ev.preventDefault();ev.stopPropagation();api.stopEditing(true);opts.paste(r,key,t);return;}const multi=/[\t\n]/.test(t);
   if(!multi&&((ev.target as Element).closest('input,textarea')||!editable(r,key,opts.admin)))return;
   ev.preventDefault();ev.stopPropagation();api.stopEditing(true);
   if(multi)opts.paste(r,key,t);else opts.save(r,key as keyof Order,t);};
 el.addEventListener('paste',paste,true);return ()=>{el.removeEventListener('paste',paste,true);api.destroy()};
};
