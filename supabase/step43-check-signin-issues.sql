-- Step 43 (read-only): what went wrong with recent sign-ins. Email addresses are blanked out, as this output is public.
select to_char(at at time zone 'Australia/Sydney','DD Mon HH24:MI') as at_sydney, stage,
       left(regexp_replace(coalesce(detail,''), '[^\s@<>"]+@[^\s@<>"]+', '<email>', 'g'), 300) as detail
  from public.signin_issues order by at desc limit 10;
