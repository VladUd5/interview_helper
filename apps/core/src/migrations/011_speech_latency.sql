create table speech_latency_samples (
  id bigserial primary key,
  metric text not null check (metric in ('firstWord', 'silenceToFinal')),
  at timestamptz not null,
  value_ms int not null check (value_ms between 0 and 180000)
);
create index speech_latency_samples_recent on speech_latency_samples (metric, at desc, id desc);
