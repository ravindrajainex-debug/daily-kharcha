-- Daily Kharcha — profile photo + company logo (draft, not auto-run)
--
-- The front end stores two small, client-resized PNG data URLs (max 256 px):
--   * profiles.avatar_url  — profile photo, self-service for every employee
--   * companies.logo_url   — company logo, Company Owner / Company Admin only,
--                            shown to every employee of that company
--
-- No Storage bucket is required because the image is stored inline on the row.
-- Run once in the Supabase SQL editor after review. Before relying on it, confirm
-- the existing RLS policies already allow:
--   * a signed-in user updating their own public.profiles row;
--   * a Company Owner / Company Admin updating their public.companies row.
-- Verify with the existing policy tests before enabling in production.

alter table public.profiles add column if not exists avatar_url text;
alter table public.companies add column if not exists logo_url text;

comment on column public.profiles.avatar_url is 'Self-service profile photo, stored as a small PNG data URL.';
comment on column public.companies.logo_url is 'Company-wide logo, stored as a small PNG data URL; only owner/admin may change.';
