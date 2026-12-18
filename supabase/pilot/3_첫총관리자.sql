-- Authentication > Users 에서 admin@dispatch.internal.example 사용자를 만든 뒤 실행하세요.
insert into dispatch_private.profiles (id,"loginId",name,"companyId",role,master)
select id,'admin','총관리자','대원물류','admin',true
from auth.users where email='admin@dispatch.internal.example'
returning id, "loginId", role, master;
