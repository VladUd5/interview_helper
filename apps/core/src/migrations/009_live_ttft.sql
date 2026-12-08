alter table latency_samples drop constraint latency_samples_source_check;
alter table latency_samples add constraint latency_samples_source_check
  check (source in ('probe', 'answer', 'live-traffic'));
create index latency_samples_live_routes on latency_samples (model, at desc, id desc)
  where source = 'live-traffic';
