SELECT a.pid, pg_terminate_backend(a.pid) AS terminated
FROM pg_catalog.pg_locks l
JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid AND a.datid = l.database
WHERE l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
  AND l.locktype = 'advisory' AND l.mode = 'ExclusiveLock' AND l.granted
  -- The worker uses a positive, single bigint key (high 32 bits = 0).
  AND l.classid = 0 AND l.objid = $1::oid AND l.objsubid = 1
  AND a.usename = current_user AND a.application_name = $2
  AND a.state = 'idle' AND a.state_change < now() - interval '120 seconds';
