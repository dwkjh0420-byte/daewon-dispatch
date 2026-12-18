'use client';
import { useEffect, useRef } from 'react';
import { mountPortal } from '../ui/portal';
import { mountGrid } from '../ui/ag-grid';
import { watchRealtime } from '../ui/realtime';
export default function Page(){ const root=useRef<HTMLDivElement>(null); useEffect(()=>{if(root.current)return mountPortal(root.current,mountGrid,watchRealtime)},[]);return <main ref={root} className="min-h-screen"><p className="boot">대원물류 배차운영센터를 여는 중…</p></main> }
