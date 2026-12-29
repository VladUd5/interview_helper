alter table user_settings add column if not exists fast_reasoning text check (fast_reasoning in ('off', 'low', 'medium'));
alter table user_settings add column if not exists text_reasoning text check (text_reasoning in ('off', 'low', 'medium'));
alter table user_settings add column if not exists vision_reasoning text check (vision_reasoning in ('off', 'low', 'medium'));
