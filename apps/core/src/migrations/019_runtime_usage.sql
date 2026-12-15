-- Provider-reported counts are optional; estimated spend remains conservative.
alter table usage_reservations add column provider_input_tokens bigint check (provider_input_tokens >= 0);
alter table usage_reservations add column provider_output_tokens bigint check (provider_output_tokens >= 0);
alter table usage_reservations add column audio_me_bytes int check (audio_me_bytes between 0 and 320000);
alter table usage_reservations add column audio_them_bytes int check (audio_them_bytes between 0 and 320000);
