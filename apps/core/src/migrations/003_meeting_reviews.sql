create table meeting_reviews (
  meeting_id uuid primary key references meetings(id) on delete cascade,
  closed_at timestamptz not null,
  state text not null check (state in ('pending', 'ready', 'failed')),
  result jsonb,
  lease_until timestamptz,
  check ((state = 'ready') = (result is not null))
);
create index meetings_review_candidates on meetings (ended_at, id) where state = 'closed';
