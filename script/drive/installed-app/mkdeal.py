import sys,openpyxl,os
d=sys.argv[1];os.makedirs(d+"/Contracts",exist_ok=True)
w=openpyxl.Workbook();s=w.active;s.title="Q&A"
for r in [["No.","Question","Answer","Status","Date raised"],[1,"Is the blue widget in the base kit?","Yes, it is included.","Closed","2026-01-05"],[2,"Who owns the widget patents?","","Open","2026-01-06"]]: s.append(r)
w.save(d+"/Widget Q&A log.xlsx")
open(d+"/notes.txt","w").write("Widget Ltd made-up notes. Revenue 2025: 10.0m.\n")
open(d+"/Contracts/supply.txt","w").write("1. Term\nThis made-up supply contract ends on 31 March 2027.\n")
