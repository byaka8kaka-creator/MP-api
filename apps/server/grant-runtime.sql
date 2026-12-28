BEGIN;
GRANT USAGE ON SCHEMA mp TO mp_runtime;
GRANT SELECT ON mp.users, mp.funnel_current TO mp_runtime;
GRANT SELECT, INSERT (id,login,name,address,digest), UPDATE (last_seen,address) ON mp.devices TO mp_runtime;
GRANT INSERT ON mp.access_log TO mp_runtime;
GRANT SELECT ON mp.network TO mp_runtime;
GRANT SELECT, INSERT, UPDATE ON mp.listener TO mp_runtime;
COMMIT;
