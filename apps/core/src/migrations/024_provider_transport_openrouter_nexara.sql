alter table provider_transport_samples
  drop constraint if exists provider_transport_samples_provider_check;
alter table provider_transport_samples
  add constraint provider_transport_samples_provider_check
  check (provider in ('polza', 'getapi', 'getapi-ru', 'openrouter', 'nexara'));
