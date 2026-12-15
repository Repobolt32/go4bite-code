-- Repair: 20261127000002_auth_hardening is recorded in the migration ledger,
-- but the live ACLs still show anon=r / authenticated=r on all three tables
-- (pg_class.relacl), i.e. the REVOKE did not take effect on this database.
-- Re-assert the intended posture as a forward migration so the DB matches the
-- code and the auth-hardening integration proof. Restaurant-neutral; no data
-- change, no seeds.

REVOKE ALL ON TABLE public.auth_throttle FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.owner_totp FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.owner_recovery_codes FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.auth_throttle TO service_role;
GRANT ALL ON TABLE public.owner_totp TO service_role;
GRANT ALL ON TABLE public.owner_recovery_codes TO service_role;
