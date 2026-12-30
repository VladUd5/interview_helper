alter table documents drop constraint if exists documents_format_check;
alter table documents add constraint documents_format_check check (format in ('txt', 'md', 'pdf', 'docx'));
alter table documents add column if not exists error_message text;
alter table documents add column if not exists size_bytes integer;
