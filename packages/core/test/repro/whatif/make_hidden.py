import openpyxl,sys
b=openpyxl.Workbook(); s=b.active; s.title="Debt"
s.append(["Item","Include","EURm"])
for r in [("Term loan","Yes",120),("Revolver","Yes",30),("Leases","No",45),("Pension","No",25),("Overdraft","Yes",5)]: s.append(r)
s["E1"],s["F1"]="Visible rows (109)","=SUBTOTAL(109,C2:C6)"
s["E2"],s["F2"]="Filtered (9)","=SUBTOTAL(9,C2:C6)"
s["E3"],s["F3"]="AGG 5","=AGGREGATE(9,5,C2:C6)"
s["E4"],s["F4"]="AGG 6","=AGGREGATE(9,6,C2:C6)"
s["E5"],s["F5"]="Leverage","=F1/40"
s["E6"],s["F6"]="count 103","=SUBTOTAL(103,A2:A6)"
if sys.argv[2]=="filter":
    s.auto_filter.ref="A1:C6"; s.auto_filter.add_filter_column(1,["Yes"])
for r in (4,5): s.row_dimensions[r].hidden=True
b.save(sys.argv[1])
