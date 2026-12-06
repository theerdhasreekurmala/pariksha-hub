-- Run after the admissions API has migrated the demo database.
INSERT INTO centres (id, name, city, seats_per_shift, accessible_seats, created_at)
VALUES
  ('demo-centre-1', 'Demo Centre 1', 'Demo City 1', 10, 2, now()),
  ('demo-centre-2', 'Demo Centre 2', 'Demo City 2', 10, 2, now()),
  ('demo-centre-3', 'Demo Centre 3', 'Demo City 3', 10, 2, now())
ON CONFLICT (id) DO NOTHING;
