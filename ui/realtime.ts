import {createClient} from '@supabase/supabase-js';
export function watchRealtime(onChange:()=>void){
  let disposed=false,cleanup=()=>{};
  async function connect(){try{
    const res=await fetch('/api/portal?action=realtime',{cache:'no-store'});if(!res.ok)return;
    const c=await res.json();if(!c||disposed)return;
    const sb=createClient(c.url,c.key,{auth:{persistSession:false,autoRefreshToken:false}});
    await sb.realtime.setAuth(c.token);if(disposed)return;
    cleanup();const channel=sb.channel('dispatch-live').on('postgres_changes',{event:'*',schema:'public',table:'dispatch_signals'},onChange).subscribe();
    cleanup=()=>{void sb.removeChannel(channel)};
  }catch{/* Short polling remains active during reconnect. */}}
  void connect();const timer=setInterval(connect,15*60*1000);return ()=>{disposed=true;clearInterval(timer);cleanup()};
}
