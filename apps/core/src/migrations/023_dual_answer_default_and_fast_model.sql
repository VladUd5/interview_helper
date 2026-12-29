alter table user_settings alter column dual_answer set default true;
alter table user_settings add column if not exists fast_model text references catalog_models(key);
