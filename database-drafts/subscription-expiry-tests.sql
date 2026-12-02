-- Standalone read-only tests for subscription date arithmetic.
-- Run before integrating subscription-foundation.sql.
with cases(label, approved_at, paid_until, extension_until, lifetime_free, as_of, expected) as (
 values
 ('trial active', '2026-12-02 00:00+00'::timestamptz,null::timestamptz,null::timestamptz,false,'2027-03-01 23:59+00'::timestamptz,true),
 ('exact expiry','2026-12-02 00:00+00',null,null,false,'2027-03-02 00:00+00',false),
 ('month end','2027-01-31 00:00+00',null,null,false,'2027-04-30 00:00+00',false),
 ('paid renewal','2026-12-02 00:00+00','2027-04-02 00:00+00',null,false,'2027-03-15 00:00+00',true),
 ('founder extension','2026-12-02 00:00+00',null,'2027-04-02 00:00+00',false,'2027-03-15 00:00+00',true),
 ('lifetime free','2026-12-02 00:00+00',null,null,true,'2030-01-01 00:00+00',true)
), results as (
 select label,expected,lifetime_free or greatest(approved_at + interval '3 months',paid_until,extension_until)>as_of as actual from cases
)
select *,actual=expected as passed from results;
-- These tests cover arithmetic only, not authorization or enforcement.
