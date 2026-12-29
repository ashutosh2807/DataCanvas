SELECT s.report_date, b.branch_name, s.settled, b.target,
       s.settled - b.target AS difference
FROM settlements s
JOIN branches b ON b.branch_id = s.branch_id
