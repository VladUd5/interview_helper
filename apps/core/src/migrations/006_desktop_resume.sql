-- Additive lifecycle capability; no schema/data rewrite of legacy meetings.
alter table desktop_session_operations drop constraint desktop_session_operations_kind_check;
alter table desktop_session_operations add constraint desktop_session_operations_kind_check
  check (kind in ('start', 'end', 'resume'));
