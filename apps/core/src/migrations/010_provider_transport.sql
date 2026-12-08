create table provider_transport_samples (
  provider text not null check (provider in ('polza', 'getapi', 'getapi-ru')),
  at timestamptz not null,
  rtt_ms int check (rtt_ms is null or rtt_ms between 0 and 10000),
  primary key (provider, at)
);
