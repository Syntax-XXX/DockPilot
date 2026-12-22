-- The row trigger does not fire for TRUNCATE, which would empty the audit log in one statement.
CREATE TRIGGER audit_logs_no_truncate_trg
	BEFORE TRUNCATE ON "audit_logs"
	FOR EACH STATEMENT
	EXECUTE FUNCTION dockpilot_audit_logs_append_only();
