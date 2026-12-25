import openpyxl, zipfile, re, datetime
from openpyxl.styles import Font
from openpyxl.worksheet.table import Table
wb=openpyxl.Workbook(); w=wb.active; w.title="Model"
rows=[["Item","FY24","FY25","Growth","Date"],["Revenue",1234.56,1500,"=C2/B2-1",datetime.date(2025,3,31)],["EBITDA",300.123456789,410,"=C3/B3-1",datetime.date(2026,12,21)],["Cost",-20,None,None,None],["Total","=SUM(B2:B4)","=SUM(C2:C4)",None,None]]
for r in rows: w.append(r)
for r in (2,3):
    w.cell(r,4).number_format="0.0%"; w.cell(r,2).number_format="#,##0.0"; w.cell(r,5).number_format="dd-mmm-yy"
w["A7"]="Merged note"; w.merge_cells("A7:C7"); w["A8"]=True; w["B8"]="=1/0"; w["C8"]="=IF(TRUE,\"yes\",\"no\")"
w.row_dimensions[4].hidden=True
h=wb.create_sheet("Assumptions"); h["A1"]="WACC"; h["B1"]=0.095; h["B2"]="=Model!B2*B1"; h.sheet_state="hidden"
wb.save("raw.xlsx")
