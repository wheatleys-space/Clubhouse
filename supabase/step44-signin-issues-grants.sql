-- Step 44 (safe to run again): make sure the sign-in function can write to the private sign-in problems log.
grant select, insert on public.signin_issues to service_role;
grant usage, select on sequence public.signin_issues_id_seq to service_role;
select 'ok' as grants_ready;
