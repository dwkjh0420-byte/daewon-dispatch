import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
export const metadata: Metadata={title:'대원물류 | 배차운영센터',description:'대원물류 고객사 전용 배차 접수 및 운송관리'};
export default function Layout({children}:{children:ReactNode}){return <html lang="ko"><body className="antialiased">{children}</body></html>}
