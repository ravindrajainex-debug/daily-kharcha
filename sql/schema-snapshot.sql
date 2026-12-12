-- Daily Kharcha — READ-ONLY schema snapshot
--
-- Purpose: give the implementer the real public schema (tables, columns,
-- constraints, RLS policies, grants, RPC definitions) without sharing any data
-- or credentials. Every statement here is SELECT-only. No DDL, no DML.
--
-- How to use: Supabase Dashboard -> SQL Editor -> paste one section at a time ->
-- Run -> copy the single JSON cell (or Download results) -> save/paste it back.
-- Sections are independent so large output can be pasted in chunks.

-- ---------------------------------------------------------------------------
-- SECTION 1 — tables, columns, constraints
-- ---------------------------------------------------------------------------
select jsonb_pretty(jsonb_build_object(
  'tables', (
    select jsonb_agg(jsonb_build_object(
      'table_name', c.relname,
      'rls_enabled', c.relrowsecurity,
      'rls_forced', c.relforcerowsecurity
    ) order by c.relname)
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
  ),
  'columns', (
    select jsonb_agg(jsonb_build_object(
      'table_name', table_name,
      'ordinal_position', ordinal_position,
      'column_name', column_name,
      'data_type', data_type,
      'udt_name', udt_name,
      'is_nullable', is_nullable,
      'column_default', column_default,
      'is_identity', is_identity,
      'generation_expression', generation_expression
    ) order by table_name, ordinal_position)
    from information_schema.columns
    where table_schema = 'public'
  ),
  'constraints', (
    select jsonb_agg(jsonb_build_object(
      'table_name', conrelid::regclass::text,
      'constraint_name', conname,
      'constraint_type', contype,
      'definition', pg_get_constraintdef(oid)
    ) order by conrelid::regclass::text, conname)
    from pg_constraint
    where connamespace = 'public'::regnamespace
  ),
  'indexes', (
    select jsonb_agg(jsonb_build_object(
      'table_name', tablename,
      'index_name', indexname,
      'definition', indexdef
    ) order by tablename, indexname)
    from pg_indexes
    where schemaname = 'public'
  )
)) as schema_snapshot_section_1;

-- ---------------------------------------------------------------------------
-- SECTION 2 — RLS policies and table grants
-- ---------------------------------------------------------------------------
select jsonb_pretty(jsonb_build_object(
  'policies', (
    select jsonb_agg(jsonb_build_object(
      'table_name', tablename,
      'policy_name', policyname,
      'permissive', permissive,
      'roles', roles,
      'command', cmd,
      'using', qual,
      'with_check', with_check
    ) order by tablename, policyname)
    from pg_policies
    where schemaname = 'public'
  ),
  'table_grants', (
    select jsonb_agg(jsonb_build_object(
      'table_name', table_name,
      'grantee', grantee,
      'privilege_type', privilege_type
    ) order by table_name, grantee, privilege_type)
    from information_schema.role_table_grants
    where table_schema = 'public'
      and grantee in ('anon', 'authenticated', 'service_role', 'public')
  ),
  'function_grants', (
    select jsonb_agg(jsonb_build_object(
      'function_name', routine_name,
      'grantee', grantee,
      'privilege_type', privilege_type
    ) order by routine_name, grantee, privilege_type)
    from information_schema.role_routine_grants
    where routine_schema = 'public'
      and grantee in ('anon', 'authenticated', 'service_role', 'public')
  )
)) as schema_snapshot_section_2;

-- ---------------------------------------------------------------------------
-- SECTION 3 — function signatures and definitions (public schema)
-- ---------------------------------------------------------------------------
select jsonb_pretty(jsonb_agg(jsonb_build_object(
  'signature', p.oid::regprocedure::text,
  'returns', pg_get_function_result(p.oid),
  'security_definer', p.prosecdef,
  'volatility', p.provolatile,
  'config', p.proconfig,
  'definition', pg_get_functiondef(p.oid)
) order by p.oid::regprocedure::text)) as schema_snapshot_section_3
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public';

-- ---------------------------------------------------------------------------
-- SECTION 4 — storage buckets and object policies (metadata only, no files)
-- ---------------------------------------------------------------------------
select jsonb_pretty(jsonb_build_object(
  'buckets', (
    select jsonb_agg(jsonb_build_object(
      'id', id, 'name', name, 'public', public,
      'file_size_limit', file_size_limit,
      'allowed_mime_types', allowed_mime_types
    ) order by id)
    from storage.buckets
  ),
  'object_policies', (
    select jsonb_agg(jsonb_build_object(
      'policy_name', policyname, 'roles', roles,
      'command', cmd, 'using', qual, 'with_check', with_check
    ) order by policyname)
    from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
  )
)) as schema_snapshot_section_4;
