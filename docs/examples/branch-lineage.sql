-- For Procedure Workbench analysis only. The example tables are fictional.
CREATE OR REPLACE PROCEDURE load_settlements(p_repdt IN DATE) AS
BEGIN
  INSERT INTO settlements (report_date, branch_id, settled)
  SELECT p_repdt, p.branch_id, SUM(p.amount)
  FROM raw_payments p
  WHERE p.report_date = p_repdt
  GROUP BY p.branch_id;
END;
/

CREATE OR REPLACE PROCEDURE build_daily(p_repdt IN DATE) AS
BEGIN
  INSERT INTO daily_report (report_date, branch_name, settled, target, difference)
  SELECT s.report_date, b.branch_name, s.settled, b.target,
         s.settled - b.target AS difference
  FROM settlements s
  JOIN branches b ON b.branch_id = s.branch_id
  WHERE s.report_date = p_repdt;
END;
/
